"""Offline checks against already downloaded official M0 assets."""
import ast
import datetime as dt
import hashlib
import importlib.util
import json
from pathlib import Path
import struct
import sys

sys.dont_write_bytecode = True


def main():
    base = Path(__file__).resolve().parent
    root = base.parents[3]
    names = ("verify_assets.py", "audit_builder.py", "macos_signing_probe.py")
    sources = {}
    for filename in names:
        source = (base / filename).read_bytes()
        ast.parse(source.decode("utf-8"), filename=filename)
        sources[filename] = hashlib.sha256(source).hexdigest()
    spec = importlib.util.spec_from_file_location("asset_verifier", base / "verify_assets.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    checks = []
    for key, (_, name) in module.ASSETS.items():
        path = root / ".xiaojiu/xray-cross-platform/assets" / key / name
        if not path.is_file():
            continue
        data = path.read_bytes()
        module.inspect(data, key)
        checks.append({"name": key + " correct format accepted", "passed": True})
        for description, candidate, expected in (
            ("truncated header rejected", data[:16], (ValueError, struct.error)),
            ("corrupt magic rejected", bytes([data[0] ^ 1]) + data[1:], (ValueError,)),
        ):
            try:
                module.inspect(candidate, key)
            except expected:
                checks.append({"name": key + " " + description, "passed": True})
            else:
                raise AssertionError(key + " " + description)
        if key in ("linux-x64", "darwin-x64"):
            try:
                module.inspect(data, key.replace("x64", "arm64"))
            except ValueError:
                checks.append({"name": key + " wrong architecture rejected", "passed": True})
            else:
                raise AssertionError(key + " wrong architecture accepted")
    if not checks:
        raise RuntimeError("No verified M0 assets found; run verify_assets.py first")
    report = {"status": "PASS_LOCAL_SCRIPT_CHECKS", "capturedAtUtc": dt.datetime.now(dt.timezone.utc).isoformat(),
              "syntaxFileSha256": sources, "checks": checks,
              "macosSigningExecution": "NOT_COVERED_BY_THESE_OFFLINE_CHECKS"}
    output = root / "scripts/xray-cross-platform/evidence/m0/assets-signing/script-checks.json"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"status": report["status"], "syntaxFiles": len(sources), "checks": len(checks)}))


if __name__ == "__main__":
    main()
