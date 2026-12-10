import importlib.util
import json
import os
import pathlib
import tempfile
import unittest
from unittest.mock import patch
from datetime import datetime, timezone

spec = importlib.util.spec_from_file_location("origin", pathlib.Path(__file__).with_name("sck-origin-agent.py"))
origin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(origin)

DB = "surrealdb-20261210T194514123456Z.cms"
MEETING = "meeting-evidence-20261210T041500Z-" + "c" * 32 + ".tar"
SHA = "a" * 64
BAD = "Bearer xxxxxxxxxxxxxxxxxxxx LEAK_probe_password ghp_123456789abcdefgh http://10.99.8.77"
WHEN = int(datetime(2026, 12, 10, 19, 45, tzinfo=timezone.utc).timestamp() * 1_000_000)
INV = "d" * 32


def events(kind, obj, sha=SHA, result=origin.SUCCESS, size=123, invocation=INV):
    unit = origin.BACKUPS[kind][0]
    meta = {"UNIT": unit, "_PID": "1", "INVOCATION_ID": invocation, "Authorization": BAD}
    stdout = {"_SYSTEMD_UNIT": unit, "_SYSTEMD_INVOCATION_ID": invocation, "_PID": "88"}
    report = {"status": "ok", "mode": "backup", "object": obj, "sha256": sha,
              "readback_sha256": sha, "readback_bytes": size, "remote": BAD, "private": BAD}
    return "\n".join(json.dumps(row) for row in [
        {**meta, "__REALTIME_TIMESTAMP": str(WHEN), "MESSAGE_ID": origin.START},
        {**stdout, "__REALTIME_TIMESTAMP": str(WHEN + 1000000), "MESSAGE": BAD},
        {**stdout, "__REALTIME_TIMESTAMP": str(WHEN + 2000000), "MESSAGE": json.dumps(report)},
        {**meta, "__REALTIME_TIMESTAMP": str(WHEN + 3000000), "MESSAGE_ID": result, "MESSAGE": BAD},
    ])


class BackupSummaryTest(unittest.TestCase):
    def test_exact_fields_both_streams_no_secret(self):
        with tempfile.TemporaryDirectory() as temp:
            for kind, obj in (("database", DB), ("meeting", MEETING)):
                suffix = obj + ".receipt.json"
                pathlib.Path(temp, suffix).write_text(json.dumps({
                    "version": 1, "object": obj, "bytes": 123, "sha256": SHA,
                    "remote": BAD, "roots": {"private_room": BAD}, "password": BAD}))
                rec = origin.collect_receipts(temp, origin.BACKUPS[kind][2])
                data = origin.backup_history(kind, events(kind, obj), rec, 3)
                self.assertEqual(data, {
                    "journalStatus": "ok", "receiptStatus": "ok", "latestReceipt": suffix,
                    "runs": [{"startedAt": "2026-12-10T19:45:00Z", "endedAt": "2026-12-10T19:45:03Z",
                              "exitCode": 0, "objectKey": origin.BACKUPS[kind][3] + obj, "bytes": 123,
                              "sha256MatchesReceipt": True, "receiptStatus": "ok"}],
                })
                wire = json.dumps(data)
                for hidden in (SHA, INV, "LEAK", "ghp_", "10.99", "Authorization", "private_room", "remote"):
                    self.assertNotIn(hidden, wire)

    def test_missing_newest_corrupt_no_silent_fallback_symlink_fifo(self):
        with tempfile.TemporaryDirectory() as temp:
            pat = origin.BACKUPS["database"][2]
            self.assertEqual(origin.collect_receipts(temp, pat)["status"], "missing")
            self.assertEqual(origin.collect_receipts(temp + "/missing", pat)["status"], "missing")
            newest = DB + ".receipt.json"
            old = DB.replace("194514", "184514")
            pathlib.Path(temp, old + ".receipt.json").write_text(json.dumps({
                "version": 1, "object": old, "bytes": 1, "sha256": SHA}))
            pathlib.Path(temp, newest).write_text("bad " + BAD)
            for transform in (None, "symlink", "fifo"):
                if transform:
                    os.unlink(pathlib.Path(temp, newest))
                    if transform == "symlink":
                        pathlib.Path(temp, newest).symlink_to(pathlib.Path(temp, old + ".receipt.json"))
                    else:
                        os.mkfifo(pathlib.Path(temp, newest))
                rec = origin.collect_receipts(temp, pat)
                self.assertEqual(rec["status"], "corrupt")
                self.assertEqual(rec["latest"], newest)
                result = origin.backup_history("database", events("database", DB), rec, 3)
                self.assertIsNone(result["runs"][0]["sha256MatchesReceipt"])
                self.assertEqual(result["runs"][0]["receiptStatus"], "corrupt")
                self.assertNotIn("LEAK", json.dumps(result))

    def test_mismatch_cross_invocation_and_status_unknown(self):
        rec = {"status": "ok", "items": {DB: {"bytes": 123, "sha": SHA}}}
        result = origin.backup_history("database", events("database", DB, "b"*64), rec, 1)
        self.assertIs(result["runs"][0]["sha256MatchesReceipt"], False)
        other = json.dumps({"_PID": "1", "UNIT": origin.BACKUPS["database"][0], "MESSAGE_ID": origin.EXIT,
                            "INVOCATION_ID": "1"*32, "MESSAGE": "Main process exited,", "EXIT_CODE": "exited",
                            "EXIT_STATUS": "9", "__REALTIME_TIMESTAMP": str(WHEN + 5000000)})
        result = origin.backup_history("database", events("database", DB) + "\n" + other, rec, 2)
        self.assertEqual([x["exitCode"] for x in result["runs"]], [9, 0])
        self.assertIsNone(result["runs"][0]["objectKey"])
        self.assertEqual(origin.backup_history("database", None, {}, 3)["journalStatus"], "unavailable")

    def test_whole_endpoint_uses_only_fixed_commands_and_fields(self):
        raw = json.dumps({"hono": {"releaseSha": "e"*40, "mainPid": 112, "restarts": 3,
                                   "mainStartedAt": "2026-12-10T19:45:00Z", "secret": BAD},
                          "receipts": {"database": {"status": BAD, "latest": BAD, "items": {BAD: {"sha": SHA}}}}})
        with patch.object(origin, "checked", return_value=raw) as run, patch.object(origin, "journal", return_value=""), patch.object(origin, "unit_show", return_value={}):
            data = origin.backup_summary({})
        run.assert_called_once_with(["/usr/bin/sudo", "-n", "-u", "ubuntu", "/usr/bin/python3", "-I",
                                     origin.ORIGIN_AGENT, "--backup-metadata"])
        self.assertEqual(list(data), ["schemaVersion", "limit", "backups", "hono", "monitor"])
        self.assertEqual(data["limit"], 3)
        self.assertEqual(data["hono"]["releaseSha"], "e"*40)
        self.assertEqual(data["backups"]["database"]["receiptStatus"], "unavailable")
        self.assertNotIn("LEAK", json.dumps(data))
        with patch.object(origin, "checked") as run, patch("builtins.print"):
            for args in ({"limit": True}, {"limit": 11}, {"limit": 0}, {"unit": "arbitrary"}):
                with self.assertRaises(SystemExit):
                    origin.backup_summary(args)
            run.assert_not_called()

    def test_service_snapshot_refuses_pid_race_and_timer_does_not_infer_last_pass(self):
        fields = {"MainPID": "42", "ExecMainStartTimestamp": "Thu 2026-12-10 19:45:00 UTC",
                  "NRestarts": "2", "InvocationID": "1"*32, "ActiveState": "active"}
        with patch.object(origin, "unit_show", side_effect=[fields, {**fields, "InvocationID": "2"*32}]), \
             patch.object(origin, "host_release", return_value="a"*40), patch.object(origin, "collect_receipts", return_value={}):
            self.assertIsNone(origin.local_backup_metadata()["hono"]["releaseSha"])
        with patch.object(origin, "unit_show", side_effect=[
            {"UnitFileState": "enabled", "LoadState": "loaded", "LastTriggerUSec": "Thu 2026-12-10 19:45:00 UTC"},
            {"LoadState": "loaded", "Result": "success", "ExecMainStatus": "0"},
        ]):
            self.assertEqual(origin.monitor_timer("freshness"), {"enabled": True, "lastTriggeredAt": "2026-12-10T19:45:00Z",
                                                                 "lastFinishedAt": None, "lastResult": None, "lastExitCode": None})
