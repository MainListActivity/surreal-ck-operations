#!/usr/bin/python3 -I
"""Forced command behind the ops broker's origin key (authorized_keys: command="…",restrict).

The broker sends one JSON request as the SSH command; sshd hands it over in SSH_ORIGINAL_COMMAND
and runs this file instead. Only fixed, read-only operations exist, every argument is validated,
nothing goes through a shell, and output is redacted and size-capped. The journal is read through the systemd-journal group; the backup receipt
projection alone can run as the existing receipt owner via an exact sudo rule.
"""
import datetime
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.request

# Services an employee may inspect. Proxies, monitoring and the subscription gateway stay out.
SERVICES = ("surreal-ck-hono", "surrealdb", "caddy")
HEALTH = {
    "surreal-ck-hono": "http://127.0.0.1:8080/health",
    "surrealdb": "http://127.0.0.1:8000/health",
    "status-face": "http://127.0.0.1:18778/healthz",
}
MAX_LINES = 500
MAX_HOURS = 72
MAX_BYTES = 40_000

SECRETS = [
    (re.compile(r"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"), "[jwt]"),
    (re.compile(r"(?i)(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}"), r"\1 [redacted]"),
    (re.compile(r"(?i)((?:pass(?:word)?|passwd|secret|token|api[_-]?key|key|auth(?:orization)?|cookie|session|code)\"?\s*[:=]\s*\"?)[^\s\"&,;}]+"), r"\1[redacted]"),
    (re.compile(r"[A-Fa-f0-9]{32,}"), "[hex]"),
    (re.compile(r"[A-Za-z0-9+/_-]{40,}={0,2}"), "[blob]"),
    (re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+"), "[email]"),
]


def redact(text: str) -> str:
    for pattern, repl in SECRETS:
        text = pattern.sub(repl, text)
    return text


def fail(code: str, message: str) -> None:
    print(json.dumps({"ok": False, "code": code, "error": message}))
    sys.exit(0)


def run(argv, timeout=20):
    return subprocess.run(argv, capture_output=True, text=True, timeout=timeout, env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "SYSTEMD_COLORS": "0", "TZ": "UTC"})


def service_state(name: str) -> dict:
    props = "ActiveState,SubState,ActiveEnterTimestamp,NRestarts,MemoryCurrent,MainPID"
    out = run(["systemctl", "show", name, "-p", props, "--no-pager"]).stdout
    fields = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
    memory = fields.get("MemoryCurrent", "")
    return {
        "active": fields.get("ActiveState"), "sub": fields.get("SubState"), "since": fields.get("ActiveEnterTimestamp") or None,
        "restarts": int(fields["NRestarts"]) if fields.get("NRestarts", "").isdigit() else None,
        "memoryMB": round(int(memory) / 1048576) if memory.isdigit() else None,
    }


def status(_req: dict) -> dict:
    disk = shutil.disk_usage("/")
    meminfo = {}
    with open("/proc/meminfo") as f:
        for line in f:
            key, value = line.split(":", 1)
            meminfo[key] = int(value.split()[0])
    with open("/proc/loadavg") as f:
        load = f.read().split()[:3]
    with open("/proc/uptime") as f:
        uptime = float(f.read().split()[0])
    return {
        "services": {name: service_state(name) for name in SERVICES},
        "disk": {"path": "/", "usedPct": round(100 * disk.used / disk.total, 1), "freeGB": round(disk.free / 1e9, 1)},
        "memory": {"totalMB": meminfo["MemTotal"] // 1024, "availableMB": meminfo["MemAvailable"] // 1024},
        "load": [float(x) for x in load],
        "uptimeHours": round(uptime / 3600, 1),
    }


def health(_req: dict) -> dict:
    results = {}
    for name, url in HEALTH.items():
        started = time.monotonic()
        try:
            with urllib.request.urlopen(url, timeout=3) as r:
                code, body = r.status, r.read(600).decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            code, body = e.code, e.read(600).decode("utf-8", "replace")
        except Exception as e:  # unreachable: report the kind, not the text
            results[name] = {"reachable": False, "error": type(e).__name__}
            continue
        results[name] = {"reachable": True, "status": code, "ms": round((time.monotonic() - started) * 1000), "body": redact(body[:500])}
    return {"checks": results}


def logs(req: dict) -> dict:
    service = req.get("service")
    if service not in SERVICES:
        fail("invalid", f"service must be one of {', '.join(SERVICES)}")
    since = str(req.get("since", "30m"))
    m = re.fullmatch(r"(\d{1,4})([mh])", since)
    if not m:
        fail("invalid", "since must look like 30m or 6h")
    minutes = int(m.group(1)) * (60 if m.group(2) == "h" else 1)
    if not 1 <= minutes <= MAX_HOURS * 60:
        fail("invalid", f"since must be at most {MAX_HOURS}h")
    lines = req.get("lines", 200)
    if type(lines) is not int or not 1 <= lines <= MAX_LINES:
        fail("invalid", f"lines must be an integer from 1 to {MAX_LINES}")
    grep = req.get("grep")
    if grep is not None and (not isinstance(grep, str) or not 1 <= len(grep) <= 100):
        fail("invalid", "grep must be 1-100 characters (plain text, case-insensitive)")
    priority = req.get("priority")
    if priority is not None and priority not in ("err", "warning", "info"):
        fail("invalid", "priority must be err, warning or info")
    argv = ["journalctl", "-u", service, "--since", f"-{minutes}min", "--no-pager", "-o", "short-iso", "-q"]
    if priority:
        argv += ["-p", priority]
    out = run(argv, timeout=30).stdout.splitlines()
    if grep:
        needle = grep.lower()
        out = [line for line in out if needle in line.lower()]
    matched = len(out)
    picked = [redact(line[:2000]) for line in out[-lines:]]
    size, kept = 0, []
    for line in reversed(picked):
        size += len(line.encode()) + 1
        if size > MAX_BYTES:
            break
        kept.append(line)
    kept.reverse()
    return {"service": service, "since": since, "matched": matched, "returned": len(kept), "truncated": len(kept) < matched, "lines": kept}


# Fixed metadata sources. None is selected by the caller.
BACKUPS = {
    "database": ("surrealdb-offsite-backup.service", "/var/lib/surrealdb-offsite-backup-receipts",
                 re.compile(r"surrealdb-[0-9]{8}T[0-9]{12}Z\.cms"), "surrealdb/"),
    "meeting": ("surreal-ck-meeting-evidence-backup.service", "/var/lib/surreal-ck-meeting-evidence-custody",
                re.compile(r"meeting-evidence-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{32}\.tar"), "meeting-evidence/"),
}
ORIGIN_AGENT = "/usr/local/bin/sck-origin-agent"
RELEASE_ROOT = "/home/ubuntu/surreal_ck"
HIST_FIELDS = "__REALTIME_TIMESTAMP,_PID,UNIT,_SYSTEMD_UNIT,INVOCATION_ID,_SYSTEMD_INVOCATION_ID,MESSAGE_ID,EXIT_CODE,EXIT_STATUS,RESULT,MESSAGE"
START = "7d4958e842da4a758f6c1cdc7b36dcc5"
STARTED = "39f53479d3a045ac8e11786248231fbf"
SUCCESS = "7ad2d189f7e94e70a38c781354912448"
FAILED = "be02cf6855d2428ba40df7e9d022f03d"
EXIT = "98e322203f7a4ed290d09fe03c09fe15"


def integer(value, ceiling=2**53 - 1):
    if isinstance(value, str) and re.fullmatch(r"[0-9]{1,16}", value):
        value = int(value)
    return value if type(value) is int and 0 <= value <= ceiling else None


def pattern(value, regex):
    return value if isinstance(value, str) and re.fullmatch(regex, value) else None


def unit_show(unit, fields):
    out = checked(["/usr/bin/systemctl", "show", "--no-pager", "--property=" + ",".join(fields), unit])
    return {key: value for key, _, value in (line.partition("=") for line in (out or "").splitlines())
            if key in fields}


def checked(argv):
    try:
        result = run(argv, timeout=4)
        return result.stdout if result.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired):
        return None


def iso_stamp(value):
    """Accept only exact timestamps; subprocess locale is UTC."""
    if isinstance(value, str):
        for fmt in ("%a %Y-%m-%d %H:%M:%S UTC", "%Y-%m-%dT%H:%M:%SZ"):
            try:
                return datetime.datetime.strptime(value, fmt).isoformat() + "Z"
            except ValueError:
                pass
    return None


def journal_stamp(value):
    n = integer(value)
    if n is None:
        return None
    try:
        return datetime.datetime.fromtimestamp(n / 1_000_000, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (ValueError, OverflowError, OSError):
        return None


def open_regular(fd, name, limit):
    leaf = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    with os.fdopen(leaf, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_mode & 0o022
                or info.st_uid not in (0, os.geteuid()) or info.st_size > limit):
            raise ValueError
        raw = stream.read(limit + 1)
        if len(raw) > limit:
            raise ValueError
        return raw


def collect_receipts(directory, name_pattern):
    """Run only as ubuntu via the fixed sudo command; never output remote or raw receipt."""
    suffix = ".receipt.json"
    try:
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return {"status": "missing", "latest": None, "items": {}}
    except OSError:
        return {"status": "unavailable", "latest": None, "items": {}}
    try:
        info = os.fstat(fd)
        if info.st_uid not in (0, os.geteuid()) or info.st_mode & 0o022:
            return {"status": "unavailable", "latest": None, "items": {}}
        names = sorted((name for name in os.listdir(fd) if name.endswith(suffix)
                        and name_pattern.fullmatch(name[:-len(suffix)])), reverse=True)[:20]
        items = {}
        for name in names:
            key = name[:-len(suffix)]
            try:
                obj = json.loads(open_regular(fd, name, 1024 * 1024))
                if not isinstance(obj, dict) or type(obj.get("version")) is not int or obj["version"] != 1 or obj.get("object") != key:
                    raise ValueError
                size = integer(obj.get("bytes"))
                sha = pattern(obj.get("sha256"), r"[0-9a-f]{64}")
                if not size or not sha:
                    raise ValueError
                items[key] = {"bytes": size, "sha": sha}
            except (ValueError, RecursionError, OSError):
                # A corrupt newest receipt must not fall back silently to an old healthy one.
                items[key] = None
        return {"status": ("missing" if not names else "ok" if items[names[0][:-len(suffix)]] else "corrupt"),
                "latest": names[0] if names else None, "items": items}
    except OSError:
        return {"status": "unavailable", "latest": None, "items": {}}
    finally:
        os.close(fd)


def host_release(pid):
    """Read only running-process cwd and existing deployment metadata, never environ."""
    if not pid:
        return None
    try:
        cwd = os.readlink("/proc/" + str(pid) + "/cwd")
        rel = pattern(cwd.removeprefix(RELEASE_ROOT + "/releases/").split("/", 1)[0], r"[0-9a-f]{7}-ci[0-9]{1,20}")
        if not cwd.startswith(RELEASE_ROOT + "/releases/") or rel is None:
            return None
        fd = os.open(RELEASE_ROOT + "/deploy-state", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            state = open_regular(fd, rel + ".state", 32768).decode("utf-8")
        finally:
            os.close(fd)
        release_ids = re.findall(r"^release_id=([0-9a-f]{7}-ci[0-9]{1,20})$", state, re.M)
        shas = re.findall(r"^sha=([0-9a-f]{40})$", state, re.M)
        return shas[0] if release_ids == [rel] and len(shas) == 1 and shas[0].startswith(rel[:7]) else None
    except (OSError, ValueError):
        return None


def local_backup_metadata():
    fields = ("MainPID", "ExecMainStartTimestamp", "NRestarts", "InvocationID", "ActiveState")
    before = unit_show("surreal-ck-hono.service", fields)
    pid = integer(before.get("MainPID"), 2**31 - 1)
    sha = host_release(pid) if before.get("ActiveState") == "active" else None
    after = unit_show("surreal-ck-hono.service", fields)
    stable = bool(pid and before.get("InvocationID") and before == after)
    return {
        "receipts": {kind: collect_receipts(directory, names) for kind, (_, directory, names, _) in BACKUPS.items()},
        "hono": {"releaseSha": sha if stable else None, "mainPid": pid if stable else None,
                 "mainStartedAt": iso_stamp(before.get("ExecMainStartTimestamp")) if stable else None,
                 "restarts": integer(before.get("NRestarts")) if stable else None},
    }


def parse_journal(raw):
    for line in raw.splitlines():
        try:
            row = json.loads(line)
        except (ValueError, RecursionError):
            continue
        if isinstance(row, dict):
            yield row


def journal(unit):
    return checked(["/usr/bin/journalctl", "--unit", unit, "--since=-21days", "--lines=400",
                    "--no-pager", "--quiet", "--output=json", "--output-fields=" + HIST_FIELDS])


def parse_backup_report(message, kind, name_pattern):
    if not isinstance(message, str) or len(message) > 16384 or not message.startswith("{"):
        return None
    try:
        obj = json.loads(message)
    except (ValueError, RecursionError):
        return None
    if not isinstance(obj, dict):
        return None
    if kind == "database" and (obj.get("status") != "ok" or obj.get("mode") != "backup"):
        return None
    name = pattern(obj.get("object"), name_pattern)
    sha = pattern(obj.get("readback_sha256" if kind == "meeting" else "sha256"), r"[0-9a-f]{64}")
    if not name or not sha:
        return None
    return name, sha, integer(obj.get("readback_bytes" if kind == "meeting" else "bytes"))


def backup_history(kind, raw, receipt_data, limit, current=None):
    unit, _, name_pattern, prefix = BACKUPS[kind]
    by_id = {}
    for row in parse_journal(raw or ""):
        manager = row.get("_PID") == "1" and row.get("UNIT") == unit
        if not manager and row.get("_SYSTEMD_UNIT") != unit:
            continue
        ident = pattern(row.get("INVOCATION_ID" if manager else "_SYSTEMD_INVOCATION_ID"), r"[0-9a-f]{32}")
        at = journal_stamp(row.get("__REALTIME_TIMESTAMP"))
        if not ident or not at:
            continue
        item = by_id.setdefault(ident, {})
        if manager:
            msg = row.get("MESSAGE_ID")
            if msg == START:
                item["startedAt"] = at
            elif msg in (SUCCESS, FAILED, STARTED):
                if msg != STARTED or "endedAt" not in item:
                    item["endedAt"] = at
                if msg == SUCCESS:
                    item.setdefault("exitCode", 0)
                if msg == FAILED:
                    item["failed"] = True
            elif msg == EXIT and isinstance(row.get("MESSAGE"), str) and row["MESSAGE"].startswith(("Main process exited,",)):
                item["endedAt"] = at
                if row.get("EXIT_CODE") == "exited":
                    item["exitCode"] = integer(row.get("EXIT_STATUS"), 255)
        else:
            report = parse_backup_report(row.get("MESSAGE"), kind, name_pattern)
            if report:
                item["report"] = report
                item["reportedAt"] = at
    if current:
        ident = pattern(current.get("InvocationID"), r"[0-9a-f]{32}")
        if ident and ident != "0" * 32:
            item = by_id.setdefault(ident, {})
            item.setdefault("startedAt", iso_stamp(current.get("ExecMainStartTimestamp")))
            if (ended := iso_stamp(current.get("ExecMainExitTimestamp"))) and current.get("ExecMainCode") == "1":
                item["endedAt"] = ended
                item["exitCode"] = integer(current.get("ExecMainStatus"), 255)
    receipts = receipt_data.get("items", {})
    runs = []
    for v in sorted(by_id.values(), key=lambda x: x.get("startedAt") or x.get("endedAt") or x.get("reportedAt") or "", reverse=True)[:limit]:
        name, sha, reported_size = v.get("report", (None, None, None))
        proof = receipts.get(name) if name else None
        if proof:
            match = sha == proof["sha"] and (reported_size is None or reported_size == proof["bytes"])
        else:
            match = None
        rc = v.get("exitCode")
        if v.get("failed") and rc == 0:
            rc = None
        runs.append({"startedAt": v.get("startedAt"), "endedAt": v.get("endedAt"), "exitCode": rc,
                     "objectKey": prefix + name if name else None,
                     "bytes": proof["bytes"] if proof else reported_size,
                     "sha256MatchesReceipt": match,
                     "receiptStatus": "ok" if proof else "corrupt" if name in receipts else "missing" if name else "unavailable"})
    return {"journalStatus": "unavailable" if raw is None else "ok" if runs else "missing",
            "receiptStatus": receipt_data.get("status", "unavailable"),
            "latestReceipt": receipt_data.get("latest"), "runs": runs}


def monitor_timer(kind):
    timer = unit_show("sck-backup-monitor-" + kind + ".timer", ("UnitFileState", "LastTriggerUSec", "LoadState"))
    service = unit_show("sck-backup-monitor@" + kind + ".service",
                        ("Result", "ExecMainCode", "ExecMainStatus", "ExecMainExitTimestamp", "LoadState"))
    unit_state = timer.get("UnitFileState")
    last_finished = iso_stamp(service.get("ExecMainExitTimestamp"))
    result = service.get("Result")
    return {"enabled": unit_state in ("enabled", "enabled-runtime") if timer.get("LoadState") == "loaded" and unit_state else None,
            "lastTriggeredAt": iso_stamp(timer.get("LastTriggerUSec")), "lastFinishedAt": last_finished,
            "lastResult": result if last_finished and result in ("success", "exit-code", "signal", "timeout", "resources", "core-dump", "start-limit-hit", "oom-kill", "watchdog", "protocol") else None,
            "lastExitCode": integer(service.get("ExecMainStatus"), 255) if last_finished and service.get("ExecMainCode") == "1" else None}


def object_or_empty(value):
    return value if isinstance(value, dict) else {}


def project_metadata(metadata):
    """Apply output limits even if the local metadata reader is unavailable/malformed."""
    metadata = object_or_empty(metadata)
    release = object_or_empty(metadata.get("hono"))
    hono = {"releaseSha": pattern(release.get("releaseSha"), r"[0-9a-f]{40}"),
            "mainPid": integer(release.get("mainPid"), 2**31 - 1),
            "mainStartedAt": iso_stamp(release.get("mainStartedAt")),
            "restarts": integer(release.get("restarts"))}
    receipts = {}
    inputs = object_or_empty(metadata.get("receipts"))
    for kind, (_, _, names, _) in BACKUPS.items():
        src = object_or_empty(inputs.get(kind))
        status = src.get("status")
        latest = src.get("latest")
        suffix = ".receipt.json"
        if not isinstance(latest, str) or not latest.endswith(suffix) or not names.fullmatch(latest[:-len(suffix)]):
            latest = None
        items = {}
        for name, data in list(object_or_empty(src.get("items")).items())[:20]:
            if not names.fullmatch(name):
                continue
            data = object_or_empty(data)
            size, sha = integer(data.get("bytes")), pattern(data.get("sha"), r"[0-9a-f]{64}")
            items[name] = {"bytes": size, "sha": sha} if size and sha else None
        receipts[kind] = {"status": status if status in ("missing", "ok", "corrupt", "unavailable") else "unavailable",
                          "latest": latest, "items": items}
    return receipts, hono


def backup_summary(req):
    n = req.get("limit", 3)
    if set(req) - {"op", "limit"} or type(n) is not int or not 1 <= n <= 10:
        fail("invalid", "limit must be an integer from 1 to 10; no other arguments are accepted")
    raw = checked(["/usr/bin/sudo", "-n", "-u", "ubuntu", "/usr/bin/python3", "-I", ORIGIN_AGENT, "--backup-metadata"])
    # The subprocess is the same signed-off root-installed source. Its raw stdout is never forwarded.
    try:
        metadata = json.loads(raw) if raw is not None else {}
    except (ValueError, RecursionError):
        metadata = {}
    receipts, hono = project_metadata(metadata)
    props = ("InvocationID", "ExecMainStartTimestamp", "ExecMainExitTimestamp", "ExecMainCode", "ExecMainStatus")
    return {"schemaVersion": 1, "limit": n,
            "backups": {kind: backup_history(kind, journal(unit), receipts[kind], n, unit_show(unit, props))
                        for kind, (unit, *_) in BACKUPS.items()},
            "hono": hono,
            "monitor": {kind: monitor_timer(kind) for kind in ("freshness", "integrity")}}


OPS = {"status": status, "health": health, "logs": logs, "backup_summary": backup_summary}


def main() -> None:
    raw = os.environ.get("SSH_ORIGINAL_COMMAND", "")
    if len(raw) > 2000:
        fail("invalid", "request too large")
    try:
        req = json.loads(raw)
    except ValueError:
        fail("invalid", "request must be one JSON object")
    if not isinstance(req, dict) or req.get("op") not in OPS:
        fail("invalid", f"op must be one of {', '.join(OPS)}")
    try:
        result = OPS[req["op"]](req)
    except subprocess.TimeoutExpired:
        fail("timeout", "the host did not answer in time")
    print(json.dumps({"ok": True, **result}, ensure_ascii=False))


if __name__ == "__main__":
    if sys.argv[1:] == ["--backup-metadata"]:
        print(json.dumps(local_backup_metadata()))
    elif len(sys.argv) == 1:
        main()
    else:
        fail("invalid", "arguments not accepted")
