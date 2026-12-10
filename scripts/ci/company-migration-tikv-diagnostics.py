"""Emit only fixed failure classes, known TiKV source basenames, and line numbers."""
import re
import sys

# Fixed categories from the pinned TiKV binary's source, including start-up errors
# that exit 1 even though the cgroup does NOT report an OOM kill.
CATEGORIES = {
    "memory_budget": ("greater than memory-usage-limit", "greater than system memory capacity"),
    "fd_limit": ("maximum number of open file descriptors is too", "check_max_open_fds failed"),
    "disk_capacity": ("no space left", "disk full", "not enough disk space"),
    "filesystem": ("permission denied", "read-only file system", "failed to create engine log dir"),
    "config": ("failed to validate config", "invalid auto generated configuration", "unknown configuration options"),
    "advertise_address": ("invalid advertise-addr", "invalid advertise-status-addr"),
    "cpu_pool": ("thread-count should", "thread-count must", "thread count should", "pool size should"),
    "raft_engine": ("failed to create raft storage", "failed to create kv engine", "failed to create tablet registry"),
    "raft_start": ("failed to bootstrap raft_server", "failed to start raft_server", "failed to start node"),
    "placement_driver": ("failed to create rpc client", "failed to get cluster id"),
    "filesystem_lock": ("failed to create lock", "already in use, maybe another instance"),
    "kernel": ("operation not permitted", "function not implemented", "invalid argument"),
    "network": ("connection refused", "failed to create server", "failed to start server"),
    "background_worker": ("failed to start process monitor", "failed to start thread monitor"),
    "unsupported_cpu": ("illegal instruction", "does not support required cpu"),
}
SOURCE = re.compile(r"(?<![a-zA-Z0-9_])((?:main|setup|common|server2?|mod|config|engine|lib|pd_client|node)\.rs):([1-9][0-9]{0,5})(?![0-9])")
classes, locations = set(), set()
for raw in sys.stdin:
    line = raw[:32768].lower()
    # Only parse diagnostic lines, never a startup dump of the config.
    matches = {kind for kind, terms in CATEGORIES.items() if any(term in line for term in terms)}
    classes.update(matches)
    if matches or any(s in line for s in ("[fatal]", "[critical]", "[crit]", "panicked at", "[error]")):
        locations.update((f, int(n)) for f, n in SOURCE.findall(line))
print("classified_failure=" + (",".join(sorted(classes)) or "unclassified")
      + " public_source_lines=" + (",".join(f"{f}:{n}" for f, n in sorted(locations)[:8]) or "none"))
