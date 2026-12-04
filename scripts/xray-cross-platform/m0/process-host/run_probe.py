"""Run the real-core M0 POSIX lifecycle probe on this OS or an explicit WSL distro.

macOS/Linux: python3 run_probe.py --core /path/xray --output report.json --iterations 20
Windows: python run_probe.py --wsl-distro kiri --compiler /linux/path/zig ...
"""
import argparse
import collections
import datetime
import hashlib
import json
import os
import pathlib
import platform
import shutil
import statistics
import subprocess
import sys
import threading
import uuid

HERE = pathlib.Path(__file__).resolve().parent
FAILURE_OUTPUT = None
FAILURE_CONTEXT = {}
SANITIZE_PATHS = [str(HERE)]


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    global FAILURE_OUTPUT, FAILURE_CONTEXT
    runner_digest = sha(pathlib.Path(__file__).resolve())
    parser = argparse.ArgumentParser()
    parser.add_argument("--core", type=pathlib.Path, required=True)
    parser.add_argument("--output", type=pathlib.Path, required=True)
    parser.add_argument("--iterations", type=int, default=20)
    parser.add_argument("--expected-sha256")
    parser.add_argument("--wsl-distro")
    parser.add_argument("--compiler", default="cc")
    parser.add_argument("--compiler-cache", help="Private Zig global-cache path inside the execution OS")
    parser.add_argument("--timeout-seconds", type=float, help="Explicit fault-injection override; timeout still produces FAIL")
    args = parser.parse_args()
    FAILURE_OUTPUT = args.output.resolve()
    FAILURE_OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    FAILURE_CONTEXT = {"phase": "prepare", "iterationsPerScenario": args.iterations, "runnerSha256": runner_digest}
    if not 1 <= args.iterations <= 100:
        parser.error("iterations must be between 1 and 100")
    if os.name == "nt" and not args.wsl_distro:
        parser.error("Windows requires an explicitly named WSL distro")
    if not args.wsl_distro and sys.platform not in ("linux", "darwin"):
        parser.error("Probe requires Linux or macOS")
    source = HERE / "posix_probe.c"
    source_digest = sha(source)
    runtime = HERE / ".runtime" / ("run-" + uuid.uuid4().hex)
    runtime.mkdir(parents=True)
    core = runtime / "xray"
    shutil.copyfile(args.core.resolve(), core)
    digest = sha(core)
    if args.expected_sha256 and digest != args.expected_sha256:
        raise RuntimeError("Core does not match expected SHA-256")
    binary = runtime / "posix-probe"
    output = args.output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    started = datetime.datetime.now(datetime.timezone.utc).isoformat()

    def run(argv, **kwargs):
        if args.wsl_distro:
            argv = ["wsl", "-d", args.wsl_distro, "--exec", *argv]
        return subprocess.run(argv, capture_output=True, text=True, encoding="utf-8", errors="replace", **kwargs)

    def executable_path(path):
        if args.wsl_distro:
            result = run(["wslpath", "-a", str(path.resolve())], check=True)
            return result.stdout.strip()
        return str(path.resolve())

    core_path, source_path, binary_path = map(executable_path, (core, source, binary))
    SANITIZE_PATHS.append(executable_path(HERE))
    run(["chmod", "0755", core_path], check=True)
    compiler = [args.compiler]
    if pathlib.PurePosixPath(args.compiler).name == "zig":
        compiler = ["env", "ZIG_GLOBAL_CACHE_DIR=" + (args.compiler_cache or executable_path(HERE / ".runtime/zig-global")),
                    "ZIG_LOCAL_CACHE_DIR=" + executable_path(runtime / "zig-local"), args.compiler, "cc"]
    FAILURE_CONTEXT.update({"phase": "compile", "coreSha256": digest, "probeSourceSha256": source_digest})
    build = run([*compiler, "-std=c11", "-O2", "-Wall", "-Wextra", source_path, "-o", binary_path], timeout=120)
    (runtime / "build.log").write_text(build.stdout + build.stderr, encoding="utf-8")
    build.check_returncode()
    os_result = run(["uname", "-srm"], check=True)
    compiler_result = run([*compiler, "--version"], check=True)
    core_version = run([core_path, "version"], check=True, timeout=10)
    FAILURE_CONTEXT["phase"] = "execute"
    command = [binary_path, "suite", core_path, str(args.iterations)]
    if args.wsl_distro:
        command = ["wsl", "-d", args.wsl_distro, "--exec", *command]
    process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               text=True, encoding="utf-8", errors="replace")
    stdout_lines, stderr_lines, controller_seen = [], [], {}

    def read_stream(stream, destination, inspect_controller=False):
        for line in iter(stream.readline, ""):
            destination.append(line)
            if inspect_controller:
                try:
                    record = json.loads(line)
                    if isinstance(record.get("controller"), dict):
                        controller_seen.update(record["controller"])
                except (ValueError, AttributeError):
                    pass

    readers = [threading.Thread(target=read_stream, args=(process.stdout, stdout_lines, True), daemon=True),
               threading.Thread(target=read_stream, args=(process.stderr, stderr_lines), daemon=True)]
    for reader in readers:
        reader.start()
    timed_out = False
    cleanup = {"needed": False}
    try:
        process.wait(timeout=args.timeout_seconds or max(180, args.iterations * 30))
    except subprocess.TimeoutExpired:
        timed_out = True
        # Windows communicate() may withhold partial stdout until EOF; the live
        # reader records identity before waiting so WSL is never guessed from a PID.
        controller = dict(controller_seen) or None
        cleanup = {"needed": True, "controller": controller, "verified": False}
        if controller:
            stopped = run([binary_path, "terminate", str(controller["pid"]), str(controller["startTicks"])], timeout=10)
            cleanup["signalDelivered"] = stopped.returncode == 0
        try:
            process.wait(timeout=12)
            cleanup["controllerExited"] = True
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=10)
            cleanup["controllerExited"] = False
            cleanup["warning"] = "Wrapper stopped; native ownership cleanup not verified"
    for reader in readers:
        reader.join(timeout=10)
    stdout, stderr = "".join(stdout_lines), "".join(stderr_lines)
    streams_complete = all(not reader.is_alive() for reader in readers)
    if timed_out:
        cleanup["controllerCleanupCompleted"] = bool(controller_seen) and streams_complete and '"summary":true' in stdout
    if streams_complete:
        process.stdout.close()
        process.stderr.close()
    execution = subprocess.CompletedProcess(command, process.returncode, stdout, stderr)
    (runtime / "raw.ndjson").write_text(execution.stdout, encoding="utf-8")
    (runtime / "stderr.log").write_text(execution.stderr, encoding="utf-8")
    records = [json.loads(line) for line in execution.stdout.splitlines() if line.strip()]
    summary = next((r for r in records if r.get("summary")), None)
    cases = [r for r in records if "pass" in r]
    guardians = [r for r in records if r.get("guardianIdentity")]
    cleanups = [r for r in records if r.get("caseCleanup")]
    calibrations = [r for r in records if r.get("portReuseCalibration")]
    if timed_out:
        cleanup["verified"] = bool(cleanup.get("controllerExited") and cleanup.get("controllerCleanupCompleted") and cleanups and all(r.get("confirmed") for r in cleanups))
    durations = sorted(r["cleanupMs"] for r in cases if r["cleanupMs"] >= 0)
    native_platform = "darwin" if os_result.stdout.startswith("Darwin") else "linux"
    scenarios = [(mode, phase) for phase in ("parent_watch", "before_pdeath", "gate_waiting", "config_waiting", "ready") for mode in ("app-kill", "host-kill")]
    scenarios += [("stdin-eof", "ready"), ("host-term", "ready"), ("foreign-port", "ready")]
    if native_platform == "darwin":
        scenarios += [("app-kill", "guardian_waiting"), ("host-kill", "guardian_waiting")]
        scenarios += [("guardian-kill", phase) for phase in ("guardian_waiting", "gate_waiting", "config_waiting", "ready")]
    expected = {(mode, phase, iteration) for mode, phase in scenarios for iteration in range(1, args.iterations + 1)}
    observed = collections.Counter((r.get("scenario"), r.get("phase"), r.get("iteration")) for r in cases)
    matrix_exact = set(observed) == expected and all(count == 1 for count in observed.values())
    expected_cases = len(expected)
    summary_exact = summary is not None and summary.get("passed") == sum(r["pass"] is True for r in cases) and summary.get("failed") == sum(r["pass"] is not True for r in cases)
    guardian_rows = {(r["scenario"], r["phase"], r["iteration"]): r for r in guardians}
    guardian_exact = native_platform != "darwin" or all(key in guardian_rows and guardian_rows[key]["stopped"] and guardian_rows[key]["pid"] > 1 and guardian_rows[key]["startTicks"] > 0 for key in expected if key[0] == "guardian-kill")
    passed = not timed_out and streams_complete and execution.returncode == 0 and matrix_exact and summary_exact and guardian_exact and all(r["pass"] for r in cases) and sha(source) == source_digest
    report = {
        "schemaVersion": 1, "scope": "M0 process lifecycle mechanism with real official Xray; not packaged application acceptance",
        "result": "PASS" if passed else "FAIL", "startedAtUtc": started,
        "finishedAtUtc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "platform": native_platform, "environment": os_result.stdout.strip(),
        "executionEnvironment": "WSL distro " + args.wsl_distro if args.wsl_distro else "native OS",
        "compiler": compiler_result.stdout.splitlines()[0], "compilerDiagnostics": build.stderr.replace(source_path, "<probe-directory>/posix_probe.c"),
        "probeSourceSha256": source_digest, "probeSourceUnchangedDuringRun": sha(source) == source_digest, "probeExecutableSha256": sha(binary),
        "runnerSha256": runner_digest, "runnerUnchangedDuringRun": sha(pathlib.Path(__file__).resolve()) == runner_digest,
        "coreSha256": digest, "coreVersion": core_version.stdout.strip(),
        "iterationsPerScenario": args.iterations, "expectedCases": expected_cases,
        "exactScenarioMatrix": matrix_exact, "summaryCountsMatchCases": summary_exact,
        "guardianIdentitiesVerified": guardian_exact, "timedOut": timed_out, "timeoutCleanup": cleanup,
        "streamReadersCompleted": streams_complete,
        "summary": summary, "exitCode": execution.returncode,
        "cleanupLatencyMs": {"median": statistics.median(durations) if durations else None,
                             "p95": durations[max(0, (len(durations) * 95 + 99) // 100 - 1)] if durations else None,
                             "maximum": max(durations) if durations else None},
        "cases": cases, "guardianIdentities": guardians, "caseCleanups": cleanups,
        "portReuseCalibration": calibrations,
        "portReleaseMethod": "Owned identities stopped and bind+listen with SO_REUSEADDR (never SO_REUSEPORT); active foreign listener remains protected",
        "boundaries": ["Controlled loopback SOCKS inbound and blackhole outbound; no VLESS/public-node/browser route exercised",
                       "Application parent is the native probe process, not packaged Electron",
                       "No credential store, installer, signing, AppImage, or minimum-OS acceptance",
                       "No combined kill of all supervisors; no guarantee for arbitrary grandchildren",
                       "Process identity uses Linux start ticks or macOS start microseconds; zombies are not executing listeners",
                       "Identity checks reduce stale-PID mistakes; adversarial PID reuse/TOCTOU is not exercised"],
    }
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"result": report["result"], "platform": native_platform, "cases": len(cases),
                      "summary": summary, "cleanupLatencyMs": report["cleanupLatencyMs"]}))
    return 0 if passed else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        if FAILURE_OUTPUT:
            reason = str(error)
            for private_path in SANITIZE_PATHS:
                reason = reason.replace(private_path, "<probe-directory>")
            failure = {"schemaVersion": 1, "result": "FAIL", "scope": "M0 process lifecycle mechanism",
                       **FAILURE_CONTEXT, "errorType": type(error).__name__, "error": reason,
                       "finishedAtUtc": datetime.datetime.now(datetime.timezone.utc).isoformat()}
            FAILURE_OUTPUT.write_text(json.dumps(failure, indent=2) + "\n", encoding="utf-8")
        print(f"FAIL {type(error).__name__}: {error}", file=sys.stderr)
        raise SystemExit(1)
