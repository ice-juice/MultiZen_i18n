"""Run unchanged upstream contracts with a deliberately inert daemon import adapter."""
import argparse
import json
import os
import socket
import sys
import types
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--source", required=True)
parser.add_argument("--output", required=True)
parser.add_argument("--python-deps")
args = parser.parse_args()
source = Path(args.source).resolve()
output = Path(args.output).resolve()
output.mkdir(parents=True, exist_ok=True)
sys.path.insert(0, str(source))
if args.python_deps:
    sys.path.insert(0, str(Path(args.python_deps).resolve()))


def denied(*_args, **_kwargs):
    raise AssertionError("Offline validation cannot start Browser Harness or make CDP calls")


harness = types.ModuleType("browser_harness")
admin = types.ModuleType("browser_harness.admin")
helpers = types.ModuleType("browser_harness.helpers")
admin.ensure_daemon = denied
helpers.cdp = denied
sys.modules.update({"browser_harness": harness, "browser_harness.admin": admin,
                    "browser_harness.helpers": helpers})
socket.create_connection = denied
socket.socket.connect = denied
socket.socket.connect_ex = denied
os.environ.pop("TYPESAFE_API_KEY", None)
os.environ.pop("TEXT_MODEL_API_KEY", None)

import pytest


class Record:
    def __init__(self):
        self.cases = []

    def pytest_runtest_logreport(self, report):
        if report.when == "call" or report.failed:
            self.cases.append({"test": report.nodeid, "phase": report.when,
                               "outcome": report.outcome, "duration_seconds": report.duration,
                               "failure": str(report.longrepr) if report.failed else None})


record = Record()
code = pytest.main([str(source / "tests/test_agent.py"), "-q", "-p", "no:cacheprovider"],
                   plugins=[record])
(output / "offline.json").write_text(json.dumps({
    "upstream": "browser-use/jev-ultrafast",
    "commit": "86e0096bf086cc327dccfc365e6cf06af38ac7e6",
    "python": sys.version.split()[0], "declared_python_requirement": ">=3.12",
    "exit_code": code, "cases": record.cases,
    "boundary": "Original test/source contents; Browser Harness imports are inert stubs. Runtime version above is recorded; this is not complete browser-harness package installation. Socket access denied.",
}, ensure_ascii=False, indent=2), encoding="utf-8")
raise SystemExit(code)
