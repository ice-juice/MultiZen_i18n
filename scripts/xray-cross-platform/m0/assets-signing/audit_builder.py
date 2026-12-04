"""Record exact locally installed builder hook behavior without running a build."""
import argparse
import datetime as dt
import hashlib
import json
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--desktop-node-modules", required=True, type=Path)
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[4]
    dependencies = args.desktop_node_modules.resolve()
    targets = {
        "app-builder-lib/out/macPackager.js": [(176, 213), (227, 274), (344, 355)],
        "app-builder-lib/out/platformPackager.js": [(239, 275)],
        "app-builder-lib/out/options/macOptions.d.ts": [(144, 151)],
    }
    files = {}
    for relative, ranges in targets.items():
        path = dependencies / relative
        raw = path.read_bytes()
        lines = raw.decode("utf-8").splitlines()
        files[relative] = {
            "sha256": hashlib.sha256(raw).hexdigest(),
            "excerpts": [{"start": start, "end": end,
                          "text": "\n".join(f"{i + 1}: {lines[i]}" for i in range(start - 1, min(end, len(lines))))}
                         for start, end in ranges],
        }
    versions = {name: json.loads((dependencies / name / "package.json").read_text(encoding="utf-8"))["version"]
                for name in ("app-builder-lib", "electron-builder", "electron")}
    text = (dependencies / "app-builder-lib/out/macPackager.js").read_text(encoding="utf-8")
    assertions = {
        "customSignSkipsMissingIdentityRejection": "if (!options.sign && identity == null)" in text,
        "customSignFunctionReceivesOptsAndPackager": "customSign(opts, this)" in text,
        "identityNullReturnsBeforeCustomSign": text.index("if (qualifier === null)") < text.index("await this.doSign(signOptions, customSignOptions)"),
        "customSignOptionsIncludeAdditionalBinaries": "binaries," in text,
    }
    if versions["electron-builder"] != "25.1.8" or not all(assertions.values()):
        raise RuntimeError("Builder source no longer matches audited behavior; review excerpts")
    report = {
        "status": "PASS_STATIC_AUDIT", "capturedAtUtc": dt.datetime.now(dt.timezone.utc).isoformat(),
        "versions": versions, "files": files, "assertions": assertions,
        "recommendedIntegration": {
            "prepare": "beforePack/isolated preparation chooses explicit target assets",
            "sign": "mac.sign custom callback owns final inner signatures, runtime manifest, then outer app seal",
            "afterSign": "read-only final validation only; do not write runtime manifest here",
            "identity": "Do not set identity=null when relying on custom sign; custom callback must choose explicit ad-hoc or Developer ID identity",
            "alternative": "afterPack can sign core/host and write manifest only if later signing demonstrably leaves those bytes unchanged; not selected until native proof",
        },
        "limitations": ["Source audit does not execute codesign or prove native macOS packaging", "Custom signer must correctly preserve Electron helper/framework signing and entitlements; the M0 mini-app probe is not an Electron app test"],
    }
    output = root / "scripts/xray-cross-platform/evidence/m0/assets-signing/builder-signing-audit.json"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"status": report["status"], "versions": versions, "assertions": assertions}))


if __name__ == "__main__":
    main()
