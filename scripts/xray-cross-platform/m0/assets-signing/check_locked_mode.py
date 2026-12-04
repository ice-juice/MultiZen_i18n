"""Verify locked mode with real local assets, no network, and negative inputs."""
import argparse
import copy
import hashlib
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import urllib.error
from unittest.mock import patch

sys.dont_write_bytecode = True


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--lock", type=Path, required=True)
    args = parser.parse_args()
    base, root = Path(__file__).resolve().parent, Path(__file__).resolve().parents[4]
    spec = importlib.util.spec_from_file_location("asset_verifier", base / "verify_assets.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    lock = module.load_lock(args.lock)
    cache = root / ".xiaojiu/xray-cross-platform/assets"
    runtime = base / ".runtime"
    runtime.mkdir(exist_ok=True)
    run = Path(tempfile.mkdtemp(prefix="locked-mode-check-", dir=runtime))
    evidence = run / "evidence"
    evidence.mkdir()
    checks, network_attempts = [], []

    def forbid_network(url, phase="download"):
        network_attempts.append({"url": module.safe_url(url), "phase": phase})
        raise AssertionError("Verified cache path must perform no network access")

    with patch.object(module, "fetch", forbid_network):
        for key, asset in lock["assets"].items():
            result = module.collect(key, None, cache, evidence, lock)
            assert result["archiveCacheHit"] is True
            assert result["archiveSha256"] == asset["archiveSha256"]
            assert result["upstreamExecutableSha256"] == asset["upstreamExecutableSha256"]
            checks.append({"name": key + " exact locked archive/core/format from cache", "passed": True})
        for field, phase in (("archiveSha256", "archive-verification"), ("upstreamExecutableSha256", "core-verification")):
            changed = copy.deepcopy(lock)
            changed["assets"]["linux-x64"][field] = "0" * 64
            try:
                module.collect("linux-x64", None, cache, evidence, changed)
            except module.AssetFailure as error:
                assert error.phase == phase
                failure = json.loads((evidence / "linux-x64.json").read_text())
                assert failure["status"] == "FAIL" and failure["phase"] == phase
            else:
                raise AssertionError("Wrong locked hash accepted: " + field)
            checks.append({"name": field + " mismatch rejected before cache overwrite/network", "passed": True})
    assert not network_attempts

    # An optional online companion may disagree, but cannot replace the lock.
    before = json.dumps(lock, sort_keys=True)
    with patch.object(module, "fetch", lambda url, phase="download": b"SHA2-256= " + b"0" * 64 + b"\n"):
        try:
            module.collect("linux-x64", None, cache, evidence, lock, check_digest=True)
        except module.AssetFailure as error:
            assert error.phase == "digest-verification"
        else:
            raise AssertionError("Mismatched optional .dgst accepted")
    assert json.dumps(lock, sort_keys=True) == before
    checks.append({"name": "optional digest mismatch rejects without changing reviewed lock", "passed": True})

    # Verify structured failure preserves status while removing query data.
    private_url = "https://example.invalid/core.zip?test_secret=DO_NOT_RECORD"
    with patch.object(module.urllib.request, "urlopen", side_effect=urllib.error.HTTPError(private_url, 403, "Forbidden", {}, None)), patch.object(module.time, "sleep"):
        try:
            module.fetch(private_url, "archive-download")
        except module.AssetFailure as error:
            failure = module.failure_record(error, "locked", "linux-x64")
            assert failure["url"] == "https://example.invalid/core.zip"
            assert failure["statusCode"] == 403 and failure["errorType"] == "HTTPError"
            assert "DO_NOT_RECORD" not in json.dumps(failure)
        else:
            raise AssertionError("HTTP error accepted")
    checks.append({"name": "failure records phase/status/errorType without query", "passed": True})

    # Exercise the actual CLI so stale PASS output cannot survive a bad lock.
    malformed = run / "invalid-lock.json"
    malformed.write_text("{}\n", encoding="utf-8")
    cli = subprocess.run([sys.executable, str(base / "verify_assets.py"), "--locked", str(malformed),
                          "--platform", "linux-x64", "--evidence", str(evidence)],
                         cwd=root, capture_output=True, text=True, timeout=30)
    assert cli.returncode == 1
    failed = json.loads((evidence / "linux-x64.json").read_text())
    assert failed["status"] == "FAIL" and failed["phase"] == "lock-validation"
    assert json.loads((evidence / "asset-lock-candidate.json").read_text())["status"] == "NOT_RUN"
    checks.append({"name": "CLI invalid lock emits FAIL and invalidates stale candidate", "passed": True})

    output = root / "scripts/xray-cross-platform/evidence/m0/assets-signing/locked-mode-checks.json"
    report = {"status": "PASS_OFFLINE_LOCKED_CHECKS", "capturedAtUtc": module.utc(),
              "verifierSha256": hashlib.sha256((base / "verify_assets.py").read_bytes()).hexdigest(),
              "lockSha256": hashlib.sha256(args.lock.read_bytes()).hexdigest(),
              "platforms": sorted(lock["assets"]), "networkRequestsDuringCacheAndHashChecks": len(network_attempts),
              "checks": checks,
              "boundaries": ["No new asset downloads were performed", "HTTP failure is injected, not a claim about the unconfirmed Run3 asset failure"]}
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"status": report["status"], "checks": len(checks), "networkRequests": len(network_attempts)}))


if __name__ == "__main__":
    main()
