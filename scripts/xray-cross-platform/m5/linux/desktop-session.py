"""One private Xvfb/D-Bus/keyring session for the explicit M5 Linux product job."""
import argparse
import ast
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import subprocess
import sys
import time
import uuid

BASE = Path(__file__).resolve().parent
ROOT = BASE.parents[3]
M0 = ROOT / 'scripts/xray-cross-platform/m0/platform-acceptance'
RUNNER = ROOT / 'scripts/xray-cross-platform/m5/run-linux-ci.py'
TARGETS = {'linux-x64': 'x86_64', 'linux-arm64': 'aarch64'}
PROOF_SPEC = importlib.util.spec_from_file_location('m5_exact_helper_proofs', BASE / 'sandbox-helpers.py')
PROOFS = importlib.util.module_from_spec(PROOF_SPEC)
PROOF_SPEC.loader.exec_module(PROOFS)
BUDGET_SPEC = importlib.util.spec_from_file_location('m5_session_time_envelopes', BASE.parent / 'installation/budgets.py')
BUDGET = importlib.util.module_from_spec(BUDGET_SPEC); BUDGET_SPEC.loader.exec_module(BUDGET)
M6_SPEC = importlib.util.spec_from_file_location('m6_same_session_extension', ROOT / 'scripts/xray-cross-platform/m6/compatibility/linux/roundtrip-ci.py')
M6 = importlib.util.module_from_spec(M6_SPEC); M6_SPEC.loader.exec_module(M6)
D_SPEC = importlib.util.spec_from_file_location('m6_disabled_session_extension', ROOT / 'scripts/xray-cross-platform/m6/compatibility/disabled-linux/ci.py')
D = importlib.util.module_from_spec(D_SPEC); D_SPEC.loader.exec_module(D)


def need(value, code):
    if not value:
        raise RuntimeError(code)


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def session_budget(mode, environment=None):
    environment = os.environ if environment is None else environment
    if D.enabled(environment):
        need(environment.get('XRAY_M6_LINUX_ROUNDTRIP') == '1' and mode == 'dual-browser', 'M6_D_REQUIRES_ABAB_AND_DUAL_BROWSER')
    return D.session_budget(M6.session_budget(BUDGET.limits(mode), environment), environment)


def session_environment(parent, directory):
    allowed = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'XRAY_M5_APPIMAGE_MODE', 'XRAY_M6_LINUX_ROUNDTRIP', 'XRAY_M6_LINUX_DISABLED',
               'GITHUB_ACTIONS', 'GITHUB_WORKSPACE', 'GITHUB_SHA', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT',
               'GITHUB_SERVER_URL', 'GITHUB_JOB', 'GITHUB_REPOSITORY', 'RUNNER_TEMP', 'RUNNER_OS', 'RUNNER_ARCH', 'RUNNER_ENVIRONMENT', 'PRODUCT_PHASE', 'PRODUCT_PLATFORM', 'PRODUCT_MACHINE',
               'YARN_ENABLE_SCRIPTS', 'YARN_ENABLE_GLOBAL_CACHE', 'PYTHONDONTWRITEBYTECODE']
    environment = {name: parent[name] for name in allowed if name in parent}
    environment.update({'XDG_DATA_HOME': str(directory / 'data'), 'XDG_CONFIG_HOME': str(directory / 'config'),
                        'XDG_CACHE_HOME': str(directory / 'cache'), 'XDG_RUNTIME_DIR': str(directory / 'runtime'),
                        'XDG_CURRENT_DESKTOP': 'GNOME', 'DESKTOP_SESSION': 'gnome'})
    # HOME is preserved, never replaced with a task directory. Private keyring
    # storage follows the four XDG paths. No existing D-Bus address is inherited.
    return environment


def policy_snapshot():
    result = {}
    for name, path in [('unprivilegedUsernsClone', '/proc/sys/kernel/unprivileged_userns_clone'),
                       ('apparmorRestrictUserns', '/proc/sys/kernel/apparmor_restrict_unprivileged_userns'),
                       ('apparmorEnabled', '/sys/module/apparmor/parameters/enabled')]:
        try: result[name] = {'status': 'present', 'value': Path(path).read_text().strip()}
        except FileNotFoundError: result[name] = {'status': 'absent', 'value': None}
        except OSError: result[name] = {'status': 'unknown', 'value': None}
    return result


def runner_targets():
    tree = ast.parse(RUNNER.read_text(encoding='utf-8'))
    for statement in tree.body:
        if isinstance(statement, ast.Assign) and any(isinstance(target, ast.Name) and target.id == 'TARGETS' for target in statement.targets):
            return set(ast.literal_eval(statement.value))
    return set()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--target', choices=sorted(TARGETS), required=True)
    parser.add_argument('--electron', type=Path, required=True)
    parser.add_argument('--sqlite-module', type=Path, required=True)
    parser.add_argument('--runtime-report', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--timeout', type=int)
    parser.add_argument('--appimage-mode', choices=('smoke', 'dual-browser'), default=BUDGET.mode(os.environ))
    parser.add_argument('--in-session', type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    budget = session_budget(args.appimage_mode)
    if args.timeout is None: args.timeout = budget['sessionSeconds']
    # A pipe carries the optional scoped GitHub engine token through desktop
    # launchers without exposing it in their environment, argv or keyring logs.
    if args.in_session is None:
        engine_token = os.environ.pop('XRAY_ENGINE_GITHUB_TOKEN', '')
    else:
        message = sys.stdin.buffer.readline(16385)
        need(len(message) <= 16384, 'ENGINE_AUTH_PIPE_MESSAGE_TOO_LARGE')
        engine_token = json.loads(message or b'{}').get('engineToken', '')
    output = args.output.resolve()
    need(output.is_relative_to(ROOT / 'scripts/xray-cross-platform'), 'TASK_REPORT_PATH_REQUIRED')
    report = {'schemaVersion': 1, 'status': 'BLOCKED', 'platformKey': args.target,
              'sandboxBypassed': False, 'globalPolicyChanged': False, 'userKeyringOpened': False, 'timeBudget': budget}
    child = keyring = None
    failed = False
    try:
        need(sys.platform == 'linux' and os.geteuid() != 0, 'ORDINARY_NATIVE_LINUX_USER_REQUIRED')
        PROOFS.M0_GUARDS.check_context(os.environ)
        need(os.uname().machine == TARGETS[args.target], 'NATIVE_ARCH_MISMATCH')
        release = dict(line.split('=', 1) for line in Path('/etc/os-release').read_text().splitlines() if '=' in line)
        need(release.get('ID', '').strip('"') == 'ubuntu'
             and release.get('VERSION_ID', '').strip('"') == ('22.04' if args.target == 'linux-x64' else '24.04'), 'DECLARED_UBUNTU_RUNNER_REQUIRED')
        need(os.environ.get('PRODUCT_PHASE') == 'm5' and args.target in runner_targets(), 'EXPLICIT_M5_LINUX_RUNNER_REQUIRED')
        prepared, _private_root, electron, helper = PROOFS.pinned_electron(args.runtime_report, args.target)
        need(args.electron.resolve() == electron and prepared['nativeSqlite'] == 'PREPARED_NOT_RUNTIME_VERIFIED', 'PINNED_PRIVATE_RUNTIME_REQUIRED')
        need(args.sqlite_module.resolve() == (M0 / '.runtime/ci-electron-33.4.11/node_modules/better-sqlite3'), 'PRIVATE_ELECTRON_SQLITE_REQUIRED')
        helper_stat = helper.stat()
        need(helper_stat.st_uid == helper_stat.st_gid == 0 and (helper_stat.st_mode & 0o7777) == 0o4755, 'VERIFIED_PRIVATE_SANDBOX_HELPER_REQUIRED')
        need(60 <= args.timeout <= budget['sessionMaxSeconds'], 'BOUNDED_SESSION_TIMEOUT_REQUIRED')
        missing = [name for name in ('xvfb-run', 'xauth', 'dbus-run-session', 'gdbus', 'gnome-keyring-daemon', 'unshare') if shutil.which(name) is None]
        need(not missing, 'DESKTOP_PREREQUISITES_MISSING')
        if args.in_session is None:
            runtime = BASE / '.runtime' / ('desktop-' + uuid.uuid4().hex)
            for name in ('data', 'config', 'cache', 'runtime', 'control'):
                (runtime / name).mkdir(parents=True, mode=0o700)
            environment = session_environment(os.environ, runtime)
            environment['XRAY_M5_APPIMAGE_MODE'] = args.appimage_mode
            command = ['xvfb-run', '-a', 'dbus-run-session', '--', sys.executable, str(Path(__file__).resolve()),
                       '--target', args.target, '--electron', str(args.electron.resolve()), '--sqlite-module', str(args.sqlite_module.resolve()),
                       '--runtime-report', str(args.runtime_report.resolve()), '--output', str(output), '--timeout', str(args.timeout),
                       '--appimage-mode', args.appimage_mode, '--in-session', str(runtime)]
            child = subprocess.Popen(command, env=environment, start_new_session=True, stdin=subprocess.PIPE)
            child.stdin.write((json.dumps({'engineToken': engine_token}) + '\n').encode()); child.stdin.close()
            try:
                code = child.wait(timeout=args.timeout + 45)
                if output.is_file():
                    final = json.loads(output.read_text(encoding='utf-8')); final['outerLauncherExitCode'] = code
                    output.write_text(json.dumps(final, indent=2) + '\n', encoding='utf-8')
                return code
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL); child.wait(timeout=10)
                raise RuntimeError('PRIVATE_DESKTOP_SESSION_TIMEOUT')
        runtime = args.in_session.absolute()
        need(runtime.is_relative_to(BASE / '.runtime') and runtime.resolve(strict=True) == runtime, 'OWNED_SESSION_DIRECTORY_REQUIRED')
        need(os.environ.get('XDG_RUNTIME_DIR') == str(runtime / 'runtime') and os.environ.get('DBUS_SESSION_BUS_ADDRESS')
             and os.environ.get('DISPLAY'), 'PRIVATE_DESKTOP_CONTEXT_MISSING')
        before = policy_snapshot(); report['policyBefore'] = before
        need(all(item['status'] != 'unknown' for item in before.values()), 'SANDBOX_POLICY_UNOBSERVABLE')
        preflight = json.loads((output.parent / 'sandbox-preflight.json').read_text(encoding='utf-8'))
        need(preflight['status'] == 'PASS_LINUX_SANDBOX_PREFLIGHT' and preflight['platformKey'] == args.target
             and preflight['sourceCommit'] == os.environ['GITHUB_SHA'] and preflight['runId'] == os.environ['GITHUB_RUN_ID'], 'SAME_RUN_REAL_SANDBOX_PREFLIGHT_REQUIRED')
        need(all(before[name]['value'] == preflight['policyBefore'][name].get('value') for name in before), 'SANDBOX_POLICY_CHANGED_AFTER_PREFLIGHT')
        need(before['unprivilegedUsernsClone']['value'] != '0', 'USERNS_CLONE_DISABLED')
        if before['apparmorRestrictUserns']['value'] == '1':
            need(preflight['engineStrategy'] == 'scoped-apparmor', 'REAL_SCOPED_CHECKPOINT_REQUIRED')
        else:
            need(preflight['engineStrategy'] == 'native-userns' and preflight['usernsProbe']['status'] == 'PASS_REAL_UNPRIVILEGED_USERNS', 'REAL_NAMESPACE_PROBE_REQUIRED')
        report.update(privateElectronSha256=prepared['electronSha256'], privateHelperSha256=prepared['linuxSandboxHelper']['sha256'],
                      runnerSourceSha256=digest(RUNNER), sandboxPreflightSha256=digest(output.parent / 'sandbox-preflight.json'))
        with (runtime / 'keyring-stdout.log').open('wb') as stdout, (runtime / 'keyring-stderr.log').open('wb') as stderr:
            keyring = subprocess.Popen(['gnome-keyring-daemon', '--foreground', '--unlock', '--components=secrets',
                                        '--control-directory=' + str(runtime / 'control')], stdin=subprocess.PIPE, stdout=stdout, stderr=stderr)
            keyring.stdin.write((secrets.token_urlsafe(32) + '\n').encode()); keyring.stdin.close()
            deadline = time.monotonic() + 10
            owner = False
            while time.monotonic() < deadline and keyring.poll() is None:
                reply = subprocess.run(['gdbus', 'call', '--session', '--dest', 'org.freedesktop.DBus', '--object-path', '/org/freedesktop/DBus',
                    '--method', 'org.freedesktop.DBus.NameHasOwner', 'org.freedesktop.secrets'], capture_output=True, text=True, timeout=2)
                if reply.returncode == 0 and reply.stdout.strip() == '(true,)': owner = True; break
                time.sleep(0.1)
            need(owner, 'PRIVATE_SECRET_SERVICE_NOT_READY')
            storage = runtime / 'storage.json'
            probe = subprocess.run([sys.executable, str(M0 / 'run-safe-storage.py'), '--electron', str(args.electron.resolve()),
                                   '--sqlite-module', str(args.sqlite_module.resolve()), '--output', str(storage)], timeout=50, check=False)
            result = json.loads(storage.read_text(encoding='utf-8'))
            need(probe.returncode == 0 and result['result'] == 'PASS' and result['safeStorage']['backend'] != 'basic_text'
                 and result['safeStorage']['roundTrip'] is True and result['nativeSqlite']['result'] == 'PASS', 'REAL_PRIVATE_SECRET_SERVICE_OR_SQLITE_FAILED')
            report['storage'] = result
            environment = dict(os.environ)
            environment.update(PRODUCT_PLATFORM=args.target, PRODUCT_MACHINE=TARGETS[args.target], PRODUCT_PHASE='m5', XRAY_M5_SESSION_ID=runtime.name)
            context = {'status': 'READY_PRIVATE_DESKTOP_SESSION', 'sessionId': runtime.name,
                       'preparedProofSha256': digest(output.parent / 'prepared-runtime.json'),
                       'dbusAddressSha256': hashlib.sha256(environment['DBUS_SESSION_BUS_ADDRESS'].encode()).hexdigest(),
                       'display': environment['DISPLAY'], 'storage': result, 'sourceSha256': digest(Path(__file__))}
            (output.parent / 'session-context.json').write_text(json.dumps(context, indent=2) + '\n', encoding='utf-8')
            report['sessionId'] = context['sessionId']
            report['sessionContextSha256'] = digest(output.parent / 'session-context.json')
            command = [sys.executable, str(RUNNER), 'validate', '--engine-auth-stdin']
            child = subprocess.Popen(command, cwd=ROOT, env=environment, stdin=subprocess.PIPE)
            child.stdin.write((json.dumps({'engineToken': engine_token}) + '\n').encode()); child.stdin.close()
            try: code = child.wait(timeout=args.timeout)
            except subprocess.TimeoutExpired:
                child.terminate()
                try: child.wait(timeout=5)
                except subprocess.TimeoutExpired: child.kill(); child.wait(timeout=5)
                raise RuntimeError('OWNED_PRODUCT_RUNNER_TIMEOUT')
            gate = json.loads((output.parent / 'gate.json').read_text(encoding='utf-8'))
            need(code == 0 and gate['status'] == 'PASS_LINUX_UNPACKED_PRODUCT', 'PRODUCT_LINUX_BRANCH_NOT_PASSED')
            need(policy_snapshot() == before, 'GLOBAL_POLICY_CHANGED_DURING_SESSION')
            report.update(status='PASS_PRIVATE_DESKTOP_WRAPPER', privateDbusSession=True, privateXdgKeyring=True,
                          secretServiceOwnerConfirmed=True, forcedPasswordStore=False, policyAfter=policy_snapshot())
    except (RuntimeError, OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        failed = True
        report.update(errorType=type(error).__name__, reasonCode=str(error) if isinstance(error, RuntimeError) else 'PRIVATE_DESKTOP_PREPARATION_FAILED')
    finally:
        keyring_forced = False
        if keyring is not None and keyring.poll() is None:
            keyring.terminate()
            try: keyring.wait(timeout=5)
            except subprocess.TimeoutExpired: keyring_forced = True; keyring.kill(); keyring.wait(timeout=5)
        if keyring is not None:
            report['cleanup'] = {'keyringPid': keyring.pid, 'keyringStopped': keyring.poll() is not None, 'forced': keyring_forced}
            if keyring_forced or keyring.poll() is None: report['status'] = 'FAIL_PRIVATE_DESKTOP_CLEANUP'
            for name in ('keyring-stdout.log', 'keyring-stderr.log'):
                path = runtime / name
                if path.is_file():
                    with path.open('rb') as stream:
                        stream.seek(0, os.SEEK_END); size = stream.tell(); stream.seek(max(0, size - 32768))
                        (output.parent / name).write_bytes(stream.read(32768))
        # The outer invocation delegates the report to its still-owned inner
        # session and must not overwrite that final report with its initial state.
        if args.in_session is not None or child is None or not output.exists() or failed:
            report['sourceSha256'] = {'wrapper': digest(Path(__file__)), 'storageProbe': digest(M0 / 'safe-storage.cjs'),
                                      'storageRunner': digest(M0 / 'run-safe-storage.py')}
            report['scope'] = 'One private M5 desktop session for complete unpacked validation and the requested mounted AppImage mode; matrix acceptance requires its separate raw evidence; no minimum-OS or UI-renderer-sandbox acceptance'
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8'); print(json.dumps(report))
    return 0 if report['status'] == 'PASS_PRIVATE_DESKTOP_WRAPPER' else 2


if __name__ == '__main__':
    raise SystemExit(main())
