#!/usr/bin/env python3
"""Offline index of operator-retained, pre-redacted originals. Does not attest truth."""
import hashlib
import json
import re
import sys
from pathlib import Path

CASES = {
    "off": ("default", "eligible", "tick", "before", "after"),
    "isolation": ("dot_own", "devin_own", "dot_list", "devin_list", "dot_denied", "devin_denied"),
    "preaccept": ("offered", "before", "denial", "after"),
    "stale": ("round_a", "round_b", "denial", "unchanged"),
    "retry": ("first", "retry", "closeout", "after_tick"),
}
def inspect(folder):
    root = Path(folder)
    if not root.is_dir() or root.is_symlink():
        raise ValueError
    docs = {}
    for case, parts in CASES.items():
        docs[case] = {}
        for part in parts:
            path = root / (case + "-" + part + ".json")
            if path.is_symlink() or not path.is_file() or not 0 < path.stat().st_size <= 32768:
                raise ValueError
            raw = path.read_bytes()
            value = json.loads(raw)
            if not isinstance(value, dict) or not value:
                raise ValueError
            # Fail on sensitive keys even for empty/masked values. Never echo input.
            def walk(v):
                if isinstance(v, dict):
                    for k, item in v.items():
                        if re.search(r"token|cookie|authorization|password|secret|roundHandle|offer$|leaseId|credential", k, re.I):
                            raise ValueError
                        walk(item)
                elif isinstance(v, list):
                    for item in v:
                        walk(item)
                elif isinstance(v, str) and re.search(r"Bearer |-----BEGIN |eyJ[\w-]+\.eyJ", v, re.I):
                    raise ValueError
            walk(value)
            docs[case][part] = hashlib.sha256(raw).hexdigest()
    return {"status":"indexed_not_verified", "sha256": docs}
if __name__ == "__main__":
    try:
        if len(sys.argv) != 2:
            raise ValueError
        print(json.dumps(inspect(sys.argv[1]), sort_keys=True))
    except (ValueError, OSError, RecursionError):
        sys.exit("D64: invalid or incomplete pre-redacted bundle; no input echoed")
