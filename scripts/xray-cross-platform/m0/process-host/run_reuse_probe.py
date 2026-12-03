"""Independent real-core SO_REUSEPORT observation. No production files changed."""
import argparse
import datetime
import hashlib
import json
import pathlib
import shutil
import subprocess
import uuid

HERE = pathlib.Path(__file__).resolve().parent


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--core", type=pathlib.Path, required=True)
    parser.add_argument("--expected-sha256", required=True)
    parser.add_argument("--output", type=pathlib.Path, required=True)
    parser.add_argument("--iterations", type=int, default=5)
    parser.add_argument("--wsl-distro")
    parser.add_argument("--compiler", default="cc")
    parser.add_argument("--compiler-cache")
    parser.add_argument("--custom-fragment", type=pathlib.Path, help="Audited inbound streamSettings fragment, for a negative observation only")
    args = parser.parse_args()
    if not 1 <= args.iterations <= 20:
        parser.error("iterations must be 1..20")
    output = args.output.resolve(); output.parent.mkdir(parents=True, exist_ok=True)
    runtime = HERE / ".runtime" / ("reuse-" + uuid.uuid4().hex); runtime.mkdir(parents=True)
    core = runtime / "xray"; shutil.copyfile(args.core.resolve(), core)
    if sha(core) != args.expected_sha256:
        raise RuntimeError("Core hash mismatch")

    def run(command, **kwargs):
        if args.wsl_distro:
            command = ["wsl", "-d", args.wsl_distro, "--exec", *command]
        return subprocess.run(command, text=True, encoding="utf-8", errors="replace", capture_output=True, **kwargs)

    def path(value):
        return run(["wslpath", "-a", str(value.resolve())], check=True).stdout.strip() if args.wsl_distro else str(value.resolve())

    source, shared, binary = HERE / "reuse_port_probe.c", HERE / "posix_probe.c", runtime / "reuse-port-probe"
    hashes = {"sourceSha256": sha(source), "sharedSourceSha256": sha(shared), "runnerSha256": sha(pathlib.Path(__file__))}
    compiler = [args.compiler]
    if pathlib.PurePosixPath(args.compiler).name == "zig":
        compiler = ["env", "ZIG_GLOBAL_CACHE_DIR=" + (args.compiler_cache or path(HERE / ".runtime/zig-global")),
                    "ZIG_LOCAL_CACHE_DIR=" + path(runtime / "zig-local"), args.compiler, "cc"]
    build = run([*compiler, "-std=c11", "-O2", "-Wall", "-Wextra", path(source), "-o", path(binary)], timeout=120)
    (runtime / "build.log").write_text(build.stdout + build.stderr, encoding="utf-8"); build.check_returncode()
    run(["chmod", "0755", path(core)], check=True)
    custom = json.loads(args.custom_fragment.read_text(encoding="utf-8-sig")) if args.custom_fragment else None
    if custom is not None and (not isinstance(custom, dict) or set(custom) != {"streamSettings"}):
        raise ValueError("Only the audited inbound streamSettings fragment is accepted")
    inbound = {"listen": "127.0.0.1", "port": 1, "protocol": "socks", "settings": {"auth": "noauth", "udp": False}}
    if custom:
        inbound.update(custom)
    validation_config = {"log": {"loglevel": "none", "access": "none", "error": "none"}, "inbounds": [inbound], "outbounds": [{"protocol": "blackhole"}]}
    validation = run([path(core), "run", "-test", "-format=json", "-c", "stdin:"], input=json.dumps(validation_config), timeout=10)
    validation.check_returncode()
    fragment_argument = "," + json.dumps(custom, separators=(",", ":"))[1:-1] if custom else None
    cases = []
    for i in range(args.iterations):
        result = run([path(binary), path(core), *([fragment_argument] if fragment_argument else [])], timeout=30)
        case = json.loads(result.stdout); case.update({"iteration": i + 1, "exitCode": result.returncode}); cases.append(case)
    complete = all(case["measurementComplete"] and case["exitCode"] == 0 for case in cases)
    report = {"schemaVersion": 1, "scope": "M0 independent reusable-listener collision observation",
              "measurementResult": "PASS" if complete else "FAIL", "coBindObserved": any(c["coBindObserved"] for c in cases),
              "checkedAtUtc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
              "environment": run(["uname", "-srm"], check=True).stdout.strip(), "coreSha256": sha(core),
              "customFragment": custom, "customFragmentSha256": sha(args.custom_fragment) if custom else None,
              "configurationTest": {"exitCode": validation.returncode, "output": validation.stdout.strip()},
              **hashes, "iterations": args.iterations, "cases": cases,
              "boundaries": ["Controlled fixture belongs to this probe; no existing user listener signalled",
                             "Fixture owner closes its own socket only after post-core-cleanup preservation assertions",
                             "Observation does not change lifecycle probe rebind policy or validate production ready",
                             "Mac distinct socket inode evidence is not implemented; Linux requires distinct socket inodes"]}
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"measurementResult": report["measurementResult"], "coBindObserved": report["coBindObserved"], "iterations": len(cases)}))
    return 0 if complete else 1


if __name__ == "__main__":
    raise SystemExit(main())
