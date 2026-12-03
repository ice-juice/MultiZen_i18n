"""Native macOS ad-hoc signing-order experiment, isolated from any installed app.

This is a minimal fixture, not an Electron package/notarization acceptance test.
Exit 2 / NOT_RUN off macOS. Only copies of the provided verified core are signed.
"""
import argparse
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import platform
import plistlib
import shutil
import subprocess
import sys
import tempfile


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--core", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[4]
    output = args.output or root / "scripts/xray-cross-platform/evidence/m0/assets-signing/macos-signing-probe.json"
    output.parent.mkdir(parents=True, exist_ok=True)
    report = {"capturedAtUtc": dt.datetime.now(dt.timezone.utc).isoformat(),
              "system": platform.system(), "architecture": platform.machine(),
              "status": "NOT_RUN", "checks": [],
              "limitations": ["Minimal app signing-order fixture only", "No Developer ID, notarization, Gatekeeper acceptance, or Electron runtime verification"]}
    if sys.platform != "darwin":
        report["reason"] = "Requires native macOS codesign and compiler; cross-platform source checks are not execution evidence"
        output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(json.dumps({"status": "NOT_RUN", "reason": report["reason"]}))
        return 2
    if not args.core or not args.core.is_file():
        raise RuntimeError("Supply an already verified native-architecture Xray core using --core")
    asset_cache = root / ".xiaojiu/xray-cross-platform/assets"
    asset_cache.mkdir(parents=True, exist_ok=True)
    run = Path(tempfile.mkdtemp(prefix="macos-signing-probe-", dir=asset_cache))
    env = {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "TMPDIR": str(run)}
    commands = []

    def invoke(argv, expect=0):
        result = subprocess.run(argv, env=env, cwd=run, capture_output=True, text=True, timeout=60)
        # Keep only command semantics; replace task paths with portable names.
        safe_args = [str(a).replace(str(run), "<probe>").replace(str(args.core), "<source-core>") for a in argv]
        commands.append({"argv": safe_args, "exitCode": result.returncode})
        if expect is not None and result.returncode != expect:
            raise RuntimeError(f"Command failed: {safe_args}, exit={result.returncode}, diagnostic={result.stderr[-1200:].replace(str(run), '<probe>')}")
        return result

    def check(name, condition):
        report["checks"].append({"name": name, "passed": bool(condition)})
        if not condition:
            raise RuntimeError(name)

    try:
        app = run / "SigningProbe.app"
        macos = app / "Contents/MacOS"
        resources = app / "Contents/Resources/xray"
        macos.mkdir(parents=True)
        resources.mkdir(parents=True)
        plist = {"CFBundleExecutable": "SigningProbe", "CFBundleIdentifier": "com.multizen.xray.m0.signing-probe",
                 "CFBundleName": "SigningProbe", "CFBundlePackageType": "APPL", "CFBundleVersion": "1"}
        (app / "Contents/Info.plist").write_bytes(plistlib.dumps(plist))
        (run / "probe.c").write_text('int main(void) { return 0; }\n', encoding="utf-8")
        # Resolve both tools from the same active Xcode/macOS SDK selection.
        # A raw clang path with our minimal environment does not inherit SDKROOT;
        # without -isysroot its linker can fail to find libSystem on CI runners.
        compiler = invoke(["/usr/bin/xcrun", "--sdk", "macosx", "--find", "clang"]).stdout.strip()
        sdk = invoke(["/usr/bin/xcrun", "--sdk", "macosx", "--show-sdk-path"]).stdout.strip()
        if not Path(compiler).is_file() or not Path(sdk).is_dir():
            raise RuntimeError("xcrun did not resolve an existing macOS compiler and SDK")
        report["toolchain"] = {"compiler": compiler, "sdk": sdk, "environmentKeys": sorted(env)}
        invoke([compiler, "-isysroot", sdk, "-std=c11", "-Wall", "-Wextra", "-Werror", str(run / "probe.c"), "-o", str(macos / "SigningProbe")])
        shutil.copy2(macos / "SigningProbe", resources / "xray-host")
        shutil.copy2(args.core, resources / "xray")
        for file in (resources / "xray", resources / "xray-host"):
            file.chmod(0o755)
        original = sha(resources / "xray")
        for file in (resources / "xray", resources / "xray-host"):
            invoke(["/usr/bin/codesign", "--force", "--sign", "-", "--identifier", "com.multizen.xray.m0." + file.name, str(file)])
            invoke(["/usr/bin/codesign", "--verify", "--strict", str(file)])
        after_inner = sha(resources / "xray")
        check("explicit inner signing changes official core bytes", original != after_inner)
        manifest = resources / "manifest.runtime.json"

        def manifest_bytes():
            return (json.dumps({"coreSha256": sha(resources / "xray"), "hostSha256": sha(resources / "xray-host")}, indent=2) + "\n").encode()

        manifest.write_bytes(manifest_bytes())
        invoke(["/usr/bin/codesign", "--force", "--sign", "-", str(app)])
        invoke(["/usr/bin/codesign", "--verify", "--strict", str(app)])
        check("outer app signing leaves inner core bytes matching runtime manifest", sha(resources / "xray") == json.loads(manifest.read_text())["coreSha256"])
        invoke([str(resources / "xray"), "version"])
        saved = manifest.read_bytes()
        manifest.write_bytes(saved + b" ")
        invalid_manifest = invoke(["/usr/bin/codesign", "--verify", "--strict", str(app)], expect=None)
        check("editing runtime manifest after outer signing invalidates app seal", invalid_manifest.returncode != 0)
        manifest.write_bytes(saved)
        invoke(["/usr/bin/codesign", "--verify", "--strict", str(app)])
        invoke(["/usr/bin/codesign", "--force", "--sign", "-", "--identifier", "com.multizen.xray.m0.changed", str(resources / "xray")])
        check("re-signing core after manifest produces stale runtime digest", sha(resources / "xray") != json.loads(manifest.read_text())["coreSha256"])
        invalid_core = invoke(["/usr/bin/codesign", "--verify", "--strict", str(app)], expect=None)
        check("re-signing inner core after outer seal invalidates app", invalid_core.returncode != 0)
        manifest.write_bytes(manifest_bytes())
        invoke(["/usr/bin/codesign", "--force", "--sign", "-", str(app)])
        invoke(["/usr/bin/codesign", "--verify", "--strict", str(app)])
        check("recomputed manifest followed by outer signing closes integrity chain", sha(resources / "xray") == json.loads(manifest.read_text())["coreSha256"])
        report.update(status="PASS_NATIVE_FIXTURE", coreOriginalSha256=original, firstSignedCoreSha256=after_inner,
                      finalCoreSha256=sha(resources / "xray"), commands=commands,
                      artifactRelativePath=run.relative_to(root).as_posix())
    except Exception as error:
        report.update(status="FAIL", error=str(error), commands=commands)
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"status": report["status"], "checks": report["checks"]}))
    return 0 if report["status"] == "PASS_NATIVE_FIXTURE" else 1


if __name__ == "__main__":
    raise SystemExit(main())
