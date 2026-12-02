"""M0 evidence collection only. Does not change the production manifest.

Fetch public GitHub release metadata and official digest companions without
credentials, verify archives, and extract only the exact core member.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import struct
import time
import urllib.error
import urllib.request
import zipfile

VERSION = "26.11.9"
API = f"https://api.github.com/repos/XTLS/Xray-core/releases/tags/v{VERSION}"
ASSETS = {
    "linux-x64": ("Xray-linux-64.zip", "xray"),
    "win32-x64": ("Xray-windows-64.zip", "xray.exe"),
    "darwin-arm64": ("Xray-macos-arm64-v8a.zip", "xray"),
    "darwin-x64": ("Xray-macos-64.zip", "xray"),
    "linux-arm64": ("Xray-linux-arm64-v8a.zip", "xray"),
}
EXPECTED_MACHINE = {
    "linux-x64": 62, "linux-arm64": 183,
    "darwin-arm64": 0x100000C, "darwin-x64": 0x1000007,
    "win32-x64": 0x8664,
}


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def utc() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat()


def fetch(url: str) -> bytes:
    # Deliberately no auth headers, token lookup, or credential helper.
    request = urllib.request.Request(url, headers={
        "User-Agent": "MultiZen-Xray-M0-Asset-Verification",
        "Accept": "application/vnd.github+json" if "api.github.com" in url else "*/*",
    })
    last = None
    for attempt in range(2):
        try:
            with urllib.request.urlopen(request, timeout=90) as response:
                return response.read()
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            last = error
            if attempt == 0:
                time.sleep(1)
    raise RuntimeError(f"Download failed for {url}: {last}")


def version_word(value: int) -> str:
    return f"{value >> 16}.{(value >> 8) & 255}.{value & 255}"


def go_version(data: bytes) -> str | None:
    start = data.find(b"\xff Go buildinf:")
    if start < 0 or start + 32 > len(data) or not data[start + 15] & 2:
        return None
    position, length, shift = start + 32, 0, 0
    for _ in range(10):
        value = data[position]
        position += 1
        length |= (value & 127) << shift
        if value < 128:
            break
        shift += 7
    if length > 128 or position + length > len(data):
        return None
    return data[position:position + length].decode("ascii", "strict")


def inspect(data: bytes, platform: str) -> dict:
    expected = EXPECTED_MACHINE[platform]
    result = {"goVersion": go_version(data)}
    if platform.startswith("darwin-"):
        if data[:4] != b"\xcf\xfa\xed\xfe" or len(data) < 32:
            raise ValueError("Expected thin little-endian Mach-O 64")
        machine, _, filetype, commands, command_bytes = struct.unpack_from("<IIIII", data, 4)
        if machine != expected or filetype != 2 or 32 + command_bytes > len(data):
            raise ValueError("Invalid Mach-O architecture/type/command bounds")
        result.update(format="Mach-O", machine=hex(machine), bits=64,
                      endian="little", minimumOsLoadCommands=[])
        position = 32
        for _ in range(commands):
            command, size = struct.unpack_from("<II", data, position)
            if size < 8 or position + size > 32 + command_bytes:
                raise ValueError("Invalid Mach-O load command bounds")
            if command == 0x24 and size >= 16:
                minimum, sdk = struct.unpack_from("<II", data, position + 8)
                result["minimumOsLoadCommands"].append({"kind": "LC_VERSION_MIN_MACOSX", "minimum": version_word(minimum), "sdk": version_word(sdk)})
            elif command == 0x32 and size >= 24:
                target, minimum, sdk, _ = struct.unpack_from("<IIII", data, position + 8)
                result["minimumOsLoadCommands"].append({"kind": "LC_BUILD_VERSION", "platform": target, "minimum": version_word(minimum), "sdk": version_word(sdk)})
            position += size
    elif platform.startswith("linux-"):
        if len(data) < 64 or data[:6] != b"\x7fELF\x02\x01":
            raise ValueError("Expected little-endian ELF64")
        filetype, machine = struct.unpack_from("<HH", data, 16)
        if machine != expected or filetype not in (2, 3):
            raise ValueError("Invalid ELF architecture/type")
        phoff = struct.unpack_from("<Q", data, 32)[0]
        phentsize, phnum = struct.unpack_from("<HH", data, 54)
        if phentsize < 56 or phoff + phentsize * phnum > len(data):
            raise ValueError("Invalid ELF program header bounds")
        interpreter, dynamic = None, False
        for index in range(phnum):
            pos = phoff + index * phentsize
            kind = struct.unpack_from("<I", data, pos)[0]
            offset, filesz = struct.unpack_from("<Q", data, pos + 8)[0], struct.unpack_from("<Q", data, pos + 32)[0]
            if kind == 2:
                dynamic = True
            if kind == 3:
                if offset + filesz > len(data):
                    raise ValueError("Invalid ELF interpreter bounds")
                interpreter = data[offset:offset + filesz].rstrip(b"\0").decode("ascii")
        result.update(format="ELF", machine=machine, bits=64, endian="little",
                      type=filetype, interpreter=interpreter, dynamicSegment=dynamic,
                      minimumKernel="NOT_ESTABLISHED_BY_HEADER", minimumGlibc="NOT_APPLICABLE_TO_STATIC_CORE" if not interpreter and not dynamic else "REQUIRES_NATIVE_VERIFICATION")
    else:
        if len(data) < 64 or data[:2] != b"MZ":
            raise ValueError("Expected PE DOS header")
        offset = struct.unpack_from("<I", data, 0x3c)[0]
        if offset + 24 + 70 > len(data) or data[offset:offset + 4] != b"PE\0\0":
            raise ValueError("Invalid PE offset/signature")
        machine = struct.unpack_from("<H", data, offset + 4)[0]
        optional = offset + 24
        if machine != expected or struct.unpack_from("<H", data, optional)[0] != 0x20B:
            raise ValueError("Expected PE32+ x64")
        os_major, os_minor = struct.unpack_from("<HH", data, optional + 40)
        sub_major, sub_minor = struct.unpack_from("<HH", data, optional + 48)
        result.update(format="PE", machine=hex(machine), bits=64,
                      headerOsVersion=f"{os_major}.{os_minor}", headerSubsystemVersion=f"{sub_major}.{sub_minor}")
    return result


def collect(platform: str, release: dict, cache: Path, evidence: Path) -> dict:
    filename, member = ASSETS[platform]
    assets = {item["name"]: item for item in release["assets"]}
    zip_asset, digest_asset = assets[filename], assets[filename + ".dgst"]
    digest_bytes = fetch(digest_asset["browser_download_url"])
    digest_text = digest_bytes.decode("utf-8-sig")
    values = re.findall(r"^SHA2-256\s*=\s*([0-9a-fA-F]{64})\s*$", digest_text, re.M)
    if len(values) != 1:
        raise ValueError("Expected one SHA2-256 digest")
    expected = values[0].lower()
    destination = cache / platform
    destination.mkdir(parents=True, exist_ok=True)
    archive = destination / filename
    if not archive.exists() or sha(archive.read_bytes()) != expected:
        data = fetch(zip_asset["browser_download_url"])
        if sha(data) != expected:
            raise ValueError("Archive digest mismatch")
        temporary = archive.with_suffix(".part")
        temporary.write_bytes(data)
        temporary.replace(archive)
    data = archive.read_bytes()
    api_digest = zip_asset.get("digest")
    if api_digest and api_digest != "sha256:" + expected:
        raise ValueError("Release API and digest companion disagree")
    with zipfile.ZipFile(archive) as zf:
        matches = [item for item in zf.infolist() if item.filename == member]
        if len(matches) != 1:
            raise ValueError("Expected one exact core archive member")
        info = matches[0]
        mode = info.external_attr >> 16
        if stat.S_ISLNK(mode) or info.file_size > 256 * 1024 * 1024:
            raise ValueError("Invalid core member")
        binary = zf.read(info)
    metadata = inspect(binary, platform)
    core = destination / member
    core.write_bytes(binary)
    if os.name == "posix":
        core.chmod(0o755)
    (evidence / (filename + ".dgst")).write_bytes(digest_bytes)
    result = {
        "status": "PASS_STATIC", "verifiedAtUtc": utc(), "platformKey": platform,
        "version": VERSION, "url": zip_asset["browser_download_url"],
        "digestUrl": digest_asset["browser_download_url"], "assetId": zip_asset["id"],
        "assetUpdatedAt": zip_asset["updated_at"], "archiveBytes": len(data),
        "archiveSha256": expected, "githubApiDigest": api_digest,
        "executable": member, "executableBytes": len(binary),
        "upstreamExecutableSha256": sha(binary), "archiveMemberMode": oct(mode),
        "format": metadata,
        "coreRelativePath": f".xiaojiu/xray-cross-platform/assets/{platform}/{member}",
        "nativeExecution": "NOT_RUN_BY_ASSET_VERIFIER",
    }
    (evidence / f"{platform}.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"verified": platform, "core": str(core), "sha256": sha(binary)}), flush=True)
    return result


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[4])
    parser.add_argument("--platform", choices=ASSETS, action="append")
    args = parser.parse_args()
    root = args.root.resolve()
    cache = root / ".xiaojiu/xray-cross-platform/assets"
    evidence = root / "scripts/xray-cross-platform/evidence/m0/assets-signing"
    evidence.mkdir(parents=True, exist_ok=True)
    release = json.loads(fetch(API))
    if release["tag_name"] != "v" + VERSION or release["draft"]:
        raise ValueError("Unexpected release")
    metadata = {key: release.get(key) for key in ("id", "tag_name", "html_url", "published_at", "created_at", "immutable", "target_commitish")}
    metadata.update(retrievedAtUtc=utc(), api=API)
    tag_ref_url = f"https://api.github.com/repos/XTLS/Xray-core/git/ref/tags/v{VERSION}"
    tag_ref = json.loads(fetch(tag_ref_url))
    source_object = tag_ref["object"]
    for _ in range(3):
        if source_object["type"] == "commit":
            break
        if source_object["type"] != "tag":
            raise ValueError("Unexpected tag object type")
        source_object = json.loads(fetch(source_object["url"]))["object"]
    if source_object["type"] != "commit":
        raise ValueError("Unable to resolve release source commit")
    metadata.update(tagRefUrl=tag_ref_url, resolvedSourceCommit=source_object["sha"])
    (evidence / "release-metadata.json").write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
    results = {}
    selected = args.platform or list(ASSETS)
    # Linux first makes the verified real core available to the process probe.
    if "linux-x64" in selected:
        results["linux-x64"] = collect("linux-x64", release, cache, evidence)
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        pending = {pool.submit(collect, key, release, cache, evidence): key for key in selected if key != "linux-x64"}
        for future in concurrent.futures.as_completed(pending):
            results[pending[future]] = future.result()
    candidate = {"schemaVersion": 2, "status": "M0_ASSET_LOCK_CANDIDATE", "version": VERSION,
                 "source": f"https://github.com/XTLS/Xray-core/tree/{source_object['sha']}", "sourceTag": "v" + VERSION, "license": "MPL-2.0",
                 "assets": {key: {name: record[name] for name in ("url", "archiveSha256", "upstreamExecutableSha256", "executable")} for key, record in sorted(results.items())},
                 "limitations": ["Static asset checks do not establish native OS or product compatibility", "macOS signing changes final executable bytes; runtime digest must be generated after final nested signing"]}
    (evidence / "asset-lock-candidate.json").write_text(json.dumps(candidate, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"result": "PASS_STATIC", "platforms": sorted(results)}), flush=True)


if __name__ == "__main__":
    main()
