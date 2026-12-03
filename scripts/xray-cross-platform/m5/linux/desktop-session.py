"""One owned Xvfb/D-Bus/keyring session around a future Linux product validation.

Preparatory helper: current M4 runner still rejects Linux. This wrapper neither
installs prerequisites nor configures SUID helpers or global sandbox policy.
"""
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
RUNNER = ROOT / 'scripts/xray-cross-platform/m4/run-product-ci.py'
TARGETS = {'linux-x64': 'x86_64', 'linux-arm64': 'aarch64'}
PROOF_SPEC = importlib.util.spec_from_file_location('m5_exact_helper_proofs', BASE / 'sandbox-helpers.py')
PROOFS = importlib.util.module_from_spec(PROOF_SPEC)
PROOF_SPEC.loader.exec_module(PROOFS)


def need(value, code):
    if not value:
        raise RuntimeError(code)


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def session_environment(parent, directory):
    allowed = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR',
               'GITHUB_ACTIONS', 'GITHUB_WORKSPACE', 'GITHUB_SHA', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT',
               'RUNNER_OS', 'RUNNER_ENVIRONMENT', 'PRODUCT_PLATFORM', 'PRODUCT_MACHINE',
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
    parser.add_argument('--timeout', type=int, default=2400)
    parser.add_argument('--in-session', type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    output = args.output.resolve()
    need(output.is_relative_to(ROOT / 'scripts/xray-cross-platform'), 'TASK_REPORT_PATH_REQUIRED')
    report = {'schemaVersion': 1, 'status': 'BLOCKED', 'platformKey': args.target,
              'sandboxBypassed': False, 'globalPolicyChanged': False, 'userKeyringOpened': False}
    child = keyring = None
    failed = False
    try:
        need(sys.platform == 'linux' and os.geteuid() != 0, 'ORDINARY_NATIVE_LINUX_USER_REQUIRED')
        PROOFS.M0_GUARDS.check_context(os.environ)
        need(os.uname().machine == TARGETS[args.target], 'NATIVE_ARCH_MISMATCH')
        release = dict(line.split('=', 1) for line in Path('/etc/os-release').read_text().splitlines() if '=' in line)
        need(release.get('ID', '').strip('"') == 'ubuntu'
             and release.get('VERSION_ID', '').strip('"') == ('22.04' if args.target == 'linux-x64' else '24.04'), 'DECLARED_UBUNTU_RUNNER_REQUIRED')
        need(args.target in runner_targets(), 'M4_LINUX_RUNNER_NOT_INTEGRATED')
        prepared, _private_root, electron, helper = PROOFS.pinned_electron(args.runtime_report, args.target)
        need(args.electron.resolve() == electron and prepared['nativeSqlite'] == 'PREPARED_NOT_RUNTIME_VERIFIED', 'PINNED_PRIVATE_RUNTIME_REQUIRED')
        need(args.sqlite_module.resolve() == (M0 / '.runtime/ci-electron-33.4.11/node_modules/better-sqlite3'), 'PRIVATE_ELECTRON_SQLITE_REQUIRED')
        helper_stat = helper.stat()
        need(helper_stat.st_uid == helper_stat.st_gid == 0 and (helper_stat.st_mode & 0o7777) == 0o4755, 'VERIFIED_PRIVATE_SANDBOX_HELPER_REQUIRED')
        need(60 <= args.timeout <= 2700, 'BOUNDED_SESSION_TIMEOUT_REQUIRED')
        missing = [name for name in ('xvfb-run', 'xauth', 'dbus-run-session', 'gdbus', 'gnome-keyring-daemon', 'unshare') if shutil.which(name) is None]
        need(not missing, 'DESKTOP_PREREQUISITES_MISSING')
        if args.in_session is None:
            runtime = BASE / '.runtime' / ('desktop-' + uuid.uuid4().hex)
            for name in ('data', 'config', 'cache', 'runtime', 'control'):
                (runtime / name).mkdir(parents=True, mode=0o700)
            environment = session_environment(os.environ, runtime)
            command = ['xvfb-run', '-a', 'dbus-run-session', '--', sys.executable, str(Path(__file__).resolve()),
                       '--target', args.target, '--electron', str(args.electron.resolve()), '--sqlite-module', str(args.sqlite_module.resolve()),
                       '--runtime-report', str(args.runtime_report.resolve()), '--output', str(output), '--timeout', str(args.timeout), '--in-session', str(runtime)]
            child = subprocess.Popen(command, env=environment, start_new_session=True)
            try:
                return child.wait(timeout=args.timeout + 45)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL); child.wait(timeout=10)
                raise RuntimeError('PRIVATE_DESKTOP_SESSION_TIMEOUT')
        runtime = args.in_session.absolute()
        need(runtime.is_relative_to(BASE / '.runtime') and runtime.resolve(strict=True) == runtime, 'OWNED_SESSION_DIRECTORY_REQUIRED')
        need(os.environ.get('XDG_RUNTIME_DIR') == str(runtime / 'runtime') and os.environ.get('DBUS_SESSION_BUS_ADDRESS')
             and os.environ.get('DISPLAY'), 'PRIVATE_DESKTOP_CONTEXT_MISSING')
        before = policy_snapshot(); report['policyBefore'] = before
        # Current production code explicitly falls back to --no-sandbox for these
        # states. Do not start the product or install a broad profile to evade it.
        need(all(item['status'] != 'unknown' for item in before.values()), 'SANDBOX_POLICY_UNOBSERVABLE')
        need(before['unprivilegedUsernsClone']['value'] != '0' and before['apparmorRestrictUserns']['value'] != '1', 'PRODUCTION_SANDBOX_DECISION_REQUIRES_INTEGRATION')
        namespace = subprocess.run(['unshare', '--user', '--map-root-user', '/usr/bin/true'], capture_output=True, timeout=5)
        need(namespace.returncode == 0, 'UNPRIVILEGED_NAMESPACE_UNAVAILABLE')
        report.update(privateElectronSha256=prepared['electronSha256'], privateHelperSha256=prepared['linuxSandboxHelper']['sha256'],
                      runnerSourceSha256=digest(RUNNER), namespaceProbeExitCode=namespace.returncode)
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
            environment.update(PRODUCT_PLATFORM=args.target, PRODUCT_MACHINE=TARGETS[args.target])
            command = [sys.executable, str(RUNNER), 'validate']
            child = subprocess.Popen(command, cwd=ROOT, env=environment)
            try: code = child.wait(timeout=args.timeout)
            except subprocess.TimeoutExpired:
                child.terminate()
                try: child.wait(timeout=5)
                except subprocess.TimeoutExpired: child.kill(); child.wait(timeout=5)
                raise RuntimeError('OWNED_PRODUCT_RUNNER_TIMEOUT')
            need(code == 0, 'PRODUCT_LINUX_BRANCH_NOT_PASSED')
            need(policy_snapshot() == before, 'GLOBAL_POLICY_CHANGED_DURING_SESSION')
            report.update(status='PASS_PRIVATE_DESKTOP_WRAPPER', privateDbusSession=True, privateXdgKeyring=True,
                          secretServiceOwnerConfirmed=True, forcedPasswordStore=False, policyAfter=policy_snapshot())
    except (RuntimeError, OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        failed = True
        report.update(errorType=type(error).__name__, reasonCode=str(error) if isinstance(error, RuntimeError) else 'PRIVATE_DESKTOP_PREPARATION_FAILED')
    finally:
        if keyring is not None and keyring.poll() is None:
            keyring.terminate()
            try: keyring.wait(timeout=5)
            except subprocess.TimeoutExpired: keyring.kill(); keyring.wait(timeout=5)
        # The outer invocation delegates the report to its still-owned inner
        # session and must not overwrite that final report with its initial state.
        if args.in_session is not None or child is None or not output.exists() or failed:
            report['sourceSha256'] = {'wrapper': digest(Path(__file__)), 'storageProbe': digest(M0 / 'safe-storage.cjs'),
                                      'storageRunner': digest(M0 / 'run-safe-storage.py')}
            report['scope'] = 'Preparatory M5 private session wrapper; not AppImage or minimum-OS acceptance'
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8'); print(json.dumps(report))
    return 0 if report['status'] == 'PASS_PRIVATE_DESKTOP_WRAPPER' else 2


if __name__ == '__main__':
    raise SystemExit(main())
