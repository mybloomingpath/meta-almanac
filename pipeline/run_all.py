"""Nightly run: collect -> classify -> build -> train. Each step logs and continues on failure.

Run only some steps by naming them, e.g. `python run_all.py discover` (the hourly job).
"""
from __future__ import annotations

import sys
import traceback

import build
import classify
import collect
import dxmetas
import train
from common import D1, Http, log, write_json, WEB_DATA, now


def main(steps: list[str]) -> int:
    db, http = D1(), Http()
    db.migrate()
    plan = [
        ("discover", lambda: collect.discover(db, http, pages=10)),  # GeckoTerminal allows up to 10 pages
        ("dxmetas", lambda: dxmetas.run(db, http)),
        ("refresh", lambda: collect.refresh(db, http)),
        ("describe", lambda: collect.describe(db, http)),
        ("history", lambda: collect.history(db, http)),
        ("classify", lambda: classify.run(db)),
        ("build", lambda: build.run(db)),
        ("train", lambda: train.run(db)),
    ]
    report, failed = {}, 0
    for name, fn in plan:
        if steps and name not in steps:
            continue
        try:
            report[name] = fn()
        except Exception as e:  # keep going: a broken provider should not stop the rest
            failed += 1
            report[name] = {"error": str(e)}
            log.error("step %s failed:\n%s", name, traceback.format_exc())
    report["provider_calls"] = http.calls
    if not steps:  # partial runs (e.g. the hourly discovery) don't replace the nightly report
        write_json(WEB_DATA / "status.json", {"updated_at": now(), "report": report})
    log.info("done: %s", report)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
