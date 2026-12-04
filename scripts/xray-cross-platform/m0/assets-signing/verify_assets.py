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
import urllib.parse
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


def safe_url(url: str | None) -> str | None:
    if not url:
        return None
    value = urllib.parse.urlsplit(url)
    return urllib.parse.urlunsplit((value.scheme, value.hostname or "", value.path, "", ""))


class AssetFailure(RuntimeError):
    def __init__(self, phase: str, url: str | None, message: str, cause: Exception | None = None):
        super().__init__(message)
        self.phase, self.url = phase, safe_url(url)
        self.error_type = type(cause).__name__ if cause else type(self).__name__
        self.status_code = cause.code if isinstance(cause, urllib.error.HTTPError) else None


def failure_record(error: Exception, mode: str, platform: str | None = None) -> dict:
    return {"status": "FAIL", "verifiedAtUtc": utc(), "platformKey": platform,
            "verificationMode": mode, "phase": getattr(error, "phase", "unexpected"),
            "url": getattr(error, "url", None), "errorType": getattr(error, "error_type", type(error).__name__),
            "statusCode": getattr(error, "status_code", None),
            "message": str(error) if isinstance(error, AssetFailure) else "Asset verification failed; see phase/errorType"}


def fetch(url: str, phase: str = "download") -> bytes:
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
    raise AssetFailure(phase, url, "Public HTTPS request failed", last)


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


def load_lock(path: Path) -> dict:
    try:
        lock = json.loads(path.read_text(encoding="utf-8-sig"))
        if lock["schemaVersion"] != 2 or lock["version"] != VERSION:
            raise ValueError("Unexpected schema/version")
        source = re.fullmatch(r"https://github\.com/XTLS/Xray-core/tree/([0-9a-f]{40})", lock["source"])
        if not source:
            raise ValueError("Source must identify a complete reviewed commit")
        for platform, asset in lock["assets"].items():
            filename, member = ASSETS[platform]
            if asset["url"] != f"https://github.com/XTLS/Xray-core/releases/download/v{VERSION}/{filename}" or asset["executable"] != member:
                raise ValueError("Locked asset URL or member does not match the target")
            if any(not re.fullmatch(r"[0-9a-f]{64}", asset[field]) for field in ("archiveSha256", "upstreamExecutableSha256")):
                raise ValueError("Invalid locked SHA-256")
        if not lock["assets"]:
            raise ValueError("No locked assets")
        return lock
    except Exception as error:
        raise AssetFailure("lock-validation", None, "Reviewed asset lock is missing or invalid", error) from error


def collect(platform: str, release: dict | None, cache: Path, evidence: Path,
            locked: dict | None = None, check_digest: bool = False) -> dict:
    filename, member = ASSETS[platform]
    verification_mode = "locked" if locked is not None else "audit"
    phase, url = "asset-selection", None
    try:
        if locked is not None:
            asset = locked["assets"][platform]
            url, expected = asset["url"], asset["archiveSha256"]
            expected_core = asset["upstreamExecutableSha256"]
            zip_asset, digest_url = {}, url + ".dgst"
        else:
            assets = {item["name"]: item for item in release["assets"]}
            zip_asset = assets[filename]
            url, digest_url = zip_asset["browser_download_url"], assets[filename + ".dgst"]["browser_download_url"]
            expected, expected_core = None, None
        digest_bytes = None
        if locked is None or check_digest:
            phase = "digest-download"
            digest_bytes = fetch(digest_url, phase)
            phase = "digest-verification"
            values = re.findall(r"^SHA2-256\s*=\s*([0-9a-fA-F]{64})\s*$", digest_bytes.decode("utf-8-sig"), re.M)
            if len(values) != 1:
                raise AssetFailure(phase, digest_url, "Expected one SHA2-256 digest")
            online_digest = values[0].lower()
            if expected is not None and expected != online_digest:
                raise AssetFailure(phase, digest_url, "Online digest differs from reviewed lock; lock was not changed")
            if locked is None:
                expected = online_digest
        destination = cache / platform
        destination.mkdir(parents=True, exist_ok=True)
        archive = destination / filename
        phase = "archive-verification"
        cache_hit = archive.exists()
        data = archive.read_bytes() if cache_hit else None
        if data is not None and sha(data) != expected:
            if locked is not None:
                raise AssetFailure(phase, url, "Cached archive differs from reviewed lock; cache was not overwritten")
            data = None
        if data is None:
            phase = "archive-download"
            data = fetch(url, phase)
            phase = "archive-verification"
            if sha(data) != expected:
                raise AssetFailure(phase, url, "Downloaded archive digest mismatch")
            temporary = archive.with_suffix(".part")
            temporary.write_bytes(data)
            temporary.replace(archive)
        api_digest = zip_asset.get("digest")
        if api_digest and api_digest != "sha256:" + expected:
            raise AssetFailure(phase, url, "Release API and digest companion disagree")
        phase = "archive-extraction"
        with zipfile.ZipFile(archive) as zf:
            matches = [item for item in zf.infolist() if item.filename == member]
            if len(matches) != 1:
                raise ValueError("Expected one exact core archive member")
            info = matches[0]
            mode = info.external_attr >> 16
            if stat.S_ISLNK(mode) or info.file_size > 256 * 1024 * 1024:
                raise ValueError("Invalid core member")
            binary = zf.read(info)
        phase = "core-verification"
        actual_core = sha(binary)
        if expected_core is not None and actual_core != expected_core:
            raise AssetFailure(phase, url, "Extracted core digest differs from reviewed lock")
        phase = "format-verification"
        metadata = inspect(binary, platform)
        phase = "core-materialization"
        core = destination / member
        if not core.exists() or sha(core.read_bytes()) != actual_core:
            core.write_bytes(binary)
        if os.name == "posix":
            core.chmod(0o755)
        if digest_bytes is not None:
            (evidence / (filename + ".dgst")).write_bytes(digest_bytes)
        result = {
            "status": "PASS_STATIC", "verifiedAtUtc": utc(), "platformKey": platform,
            "verificationMode": verification_mode, "version": VERSION, "url": url,
            "digestUrl": digest_url, "digestCompanionCompared": digest_bytes is not None,
            "assetId": zip_asset.get("id"), "assetUpdatedAt": zip_asset.get("updated_at"),
            "archiveBytes": len(data), "archiveSha256": expected, "githubApiDigest": api_digest,
            "executable": member, "executableBytes": len(binary),
            "upstreamExecutableSha256": actual_core, "archiveMemberMode": oct(mode),
            "format": metadata, "archiveCacheHit": cache_hit,
            "coreRelativePath": f".xiaojiu/xray-cross-platform/assets/{platform}/{member}",
            "nativeExecution": "NOT_RUN_BY_ASSET_VERIFIER",
        }
        if locked is not None:
            result["resolvedSourceCommit"] = locked["source"].rsplit("/", 1)[1]
        (evidence / f"{platform}.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        print(json.dumps({"verified": platform, "mode": verification_mode, "core": str(core), "sha256": actual_core}), flush=True)
        return result
    except Exception as error:
        failure = error if isinstance(error, AssetFailure) else AssetFailure(phase, url, "Asset verification failed", error)
        (evidence / f"{platform}.json").write_text(json.dumps(failure_record(failure, verification_mode, platform), indent=2) + "\n", encoding="utf-8")
        raise failure


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[4])
    parser.add_argument("--platform", choices=ASSETS, action="append")
    parser.add_argument("--locked", type=Path, help="Use reviewed fixed URL/archive/core hashes without release/tag REST")
    parser.add_argument("--check-digest", action="store_true", help="In locked mode, compare the official .dgst without changing the lock")
    parser.add_argument("--evidence", type=Path, help="Override the scoped output directory (useful for negative-case evidence)")
    args = parser.parse_args()
    root = args.root.resolve()
    cache = root / ".xiaojiu/xray-cross-platform/assets"
    evidence = args.evidence or root / "scripts/xray-cross-platform/evidence/m0/assets-signing"
    evidence.mkdir(parents=True, exist_ok=True)
    selected = list(dict.fromkeys(args.platform or list(ASSETS)))
    verification_mode = "locked" if args.locked else "audit"
    phase, request_url = "lock-validation" if args.locked else "release-metadata", None if args.locked else API
    # Never let a checked-in or previous-run PASS stand in for this invocation.
    pending_record = {"status": "NOT_RUN", "verifiedAtUtc": utc(), "verificationMode": verification_mode, "phase": phase}
    for key in selected:
        (evidence / f"{key}.json").write_text(json.dumps({**pending_record, "platformKey": key}, indent=2) + "\n", encoding="utf-8")
    (evidence / "asset-lock-candidate.json").write_text(json.dumps(pending_record, indent=2) + "\n", encoding="utf-8")
    completed = set()
    try:
        release, lock = None, None
        if args.locked:
            lock = load_lock(args.locked)
            if any(key not in lock["assets"] for key in selected):
                raise AssetFailure("lock-validation", None, "Requested platform absent from reviewed lock")
            source_commit = lock["source"].rsplit("/", 1)[1]
            metadata = {"verificationMode": "locked", "verifiedAtUtc": utc(), "api": None,
                        "metadataSource": "reviewed-lock", "lockSha256": sha(args.locked.read_bytes()),
                        "resolvedSourceCommit": source_commit, "tag_name": "v" + VERSION}
        else:
            release = json.loads(fetch(API, phase))
            if release["tag_name"] != "v" + VERSION or release["draft"]:
                raise ValueError("Unexpected release")
            metadata = {key: release.get(key) for key in ("id", "tag_name", "html_url", "published_at", "created_at", "immutable", "target_commitish")}
            metadata.update(retrievedAtUtc=utc(), api=API, verificationMode="audit")
            phase = "source-tag"
            request_url = f"https://api.github.com/repos/XTLS/Xray-core/git/ref/tags/v{VERSION}"
            tag_ref = json.loads(fetch(request_url, phase))
            source_object = tag_ref["object"]
            for _ in range(3):
                if source_object["type"] == "commit":
                    break
                if source_object["type"] != "tag":
                    raise ValueError("Unexpected tag object type")
                request_url = source_object["url"]
                source_object = json.loads(fetch(request_url, phase))["object"]
            if source_object["type"] != "commit":
                raise ValueError("Unable to resolve release source commit")
            source_commit = source_object["sha"]
            metadata.update(tagRefUrl=tag_ref["url"], resolvedSourceCommit=source_commit)
        (evidence / "release-metadata.json").write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
        phase, request_url = "asset-collection", None
        results = {}
        # Linux first makes the verified real core available to the process probe.
        if "linux-x64" in selected:
            results["linux-x64"] = collect("linux-x64", release, cache, evidence, lock, args.check_digest)
            completed.add("linux-x64")
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            pending = {pool.submit(collect, key, release, cache, evidence, lock, args.check_digest): key for key in selected if key != "linux-x64"}
            for future in concurrent.futures.as_completed(pending):
                results[pending[future]] = future.result()
                completed.add(pending[future])
        candidate = {"schemaVersion": 2, "status": "M0_ASSET_LOCK_CANDIDATE", "version": VERSION,
                     "source": f"https://github.com/XTLS/Xray-core/tree/{source_commit}", "sourceTag": "v" + VERSION, "license": "MPL-2.0",
                     "verificationMode": verification_mode,
                     "assets": {key: {name: record[name] for name in ("url", "archiveSha256", "upstreamExecutableSha256", "executable")} for key, record in sorted(results.items())},
                     "limitations": ["Static asset checks do not establish native OS or product compatibility", "macOS signing changes final executable bytes; runtime digest must be generated after final nested signing"]}
        (evidence / "asset-lock-candidate.json").write_text(json.dumps(candidate, indent=2) + "\n", encoding="utf-8")
        print(json.dumps({"result": "PASS_STATIC", "mode": verification_mode, "platforms": sorted(results)}), flush=True)
        return 0
    except Exception as error:
        failure = error if isinstance(error, AssetFailure) else AssetFailure(phase, request_url, "Asset verification failed", error)
        report = failure_record(failure, verification_mode)
        (evidence / "asset-failure.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        # Metadata/lock failure must still leave per-platform evidence for CI upload.
        for key in selected:
            current_file = evidence / f"{key}.json"
            current = json.loads(current_file.read_text(encoding="utf-8")) if current_file.exists() else {}
            if key not in completed and current.get("status") in (None, "NOT_RUN"):
                (evidence / f"{key}.json").write_text(json.dumps({**report, "platformKey": key}, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(report), flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
