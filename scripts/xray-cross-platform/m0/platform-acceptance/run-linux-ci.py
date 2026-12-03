"""Real libsecret probe in a private D-Bus/Xvfb/keyring session. No basic_text fallback."""
import argparse
import datetime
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

parser = argparse.ArgumentParser()
parser.add_argument('--electron', type=Path, required=True)
parser.add_argument('--sqlite-module', type=Path)
parser.add_argument('--output', type=Path, required=True)
parser.add_argument('--in-session', type=Path, help=argparse.SUPPRESS)
args = parser.parse_args()
base = Path(__file__).resolve().parent
args.output = args.output.resolve()

def blocked(reason, **extra):
    report = {'schemaVersion': 1, 'result': 'BLOCKED', 'reasonCode': reason, 'observedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(), **extra}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    print(json.dumps(report))
    return 2

if sys.platform != 'linux':
    raise SystemExit(blocked('LINUX_RUNNER_REQUIRED'))
if os.geteuid() == 0:
    raise SystemExit(blocked('NONROOT_DESKTOP_SESSION_REQUIRED', sandboxBypassed=False))
needed = ['xvfb-run', 'xauth', 'dbus-run-session', 'gdbus', 'gnome-keyring-daemon']
missing = [name for name in needed if shutil.which(name) is None]
if missing:
    raise SystemExit(blocked('LINUX_SESSION_TOOLS_MISSING', missing=missing))
if args.in_session is None:
    runtime = base / '.runtime' / ('linux-ci-' + uuid.uuid4().hex)
    for name in ['data', 'config', 'runtime', 'control']:
        (runtime / name).mkdir(parents=True, mode=0o700)
    # Preserve normal HOME; all keyring data lives below this task-owned XDG directory.
    allowed = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR']
    env = {key: os.environ[key] for key in allowed if key in os.environ}
    env.update({'XDG_DATA_HOME': str(runtime / 'data'), 'XDG_CONFIG_HOME': str(runtime / 'config'), 'XDG_RUNTIME_DIR': str(runtime / 'runtime'), 'XDG_CURRENT_DESKTOP': 'GNOME', 'DESKTOP_SESSION': 'gnome'})
    command = ['xvfb-run', '-a', 'dbus-run-session', '--', sys.executable, str(Path(__file__).resolve()), '--electron', str(args.electron.resolve()), '--output', str(args.output), '--in-session', str(runtime)]
    if args.sqlite_module:
        command += ['--sqlite-module', str(args.sqlite_module.resolve())]
    child = subprocess.Popen(command, env=env, start_new_session=True)
    try:
        code = child.wait(timeout=90)
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGKILL)
        child.wait(timeout=10)
        code = blocked('PRIVATE_DESKTOP_SESSION_TIMEOUT')
    raise SystemExit(code)

runtime = args.in_session.resolve()
if not runtime.is_relative_to((base / '.runtime').resolve()):
    raise SystemExit('Private session directory outside task runtime')
keyring = None
code = 2
with (runtime / 'keyring-stdout.log').open('wb') as stdout, (runtime / 'keyring-stderr.log').open('wb') as stderr:
    try:
        keyring = subprocess.Popen(['gnome-keyring-daemon', '--foreground', '--unlock', '--components=secrets', '--control-directory=' + str(runtime / 'control')], stdin=subprocess.PIPE, stdout=stdout, stderr=stderr)
        keyring.stdin.write((secrets.token_urlsafe(32) + '\n').encode())
        keyring.stdin.close()
        owner = False
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if keyring.poll() is not None:
                break
            reply = subprocess.run(['gdbus', 'call', '--session', '--dest', 'org.freedesktop.DBus', '--object-path', '/org/freedesktop/DBus', '--method', 'org.freedesktop.DBus.NameHasOwner', 'org.freedesktop.secrets'], capture_output=True, text=True, timeout=2)
            if reply.returncode == 0 and reply.stdout.strip() == '(true,)':
                owner = True
                break
            time.sleep(0.1)
        if not owner:
            code = blocked('PRIVATE_SECRET_SERVICE_NOT_READY', privateSession=True)
        else:
            command = [sys.executable, str(base / 'run-safe-storage.py'), '--electron', str(args.electron.resolve()), '--output', str(args.output)]
            if args.sqlite_module:
                command += ['--sqlite-module', str(args.sqlite_module.resolve())]
            code = subprocess.run(command, check=False, timeout=45).returncode
            if args.output.exists():
                report = json.loads(args.output.read_text(encoding='utf-8'))
                report['linuxHarness'] = {'privateDbusSession': True, 'privateXdgKeyring': True, 'secretServiceOwnerConfirmed': owner, 'desktopSelection': 'GNOME', 'forcedPasswordStore': False, 'sandboxBypassed': False, 'userKeyringOpened': False}
                args.output.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    except (OSError, subprocess.TimeoutExpired) as error:
        code = blocked('PRIVATE_SECRET_SERVICE_PROBE_ERROR', errorType=type(error).__name__)
    finally:
        if keyring is not None and keyring.poll() is None:
            keyring.terminate()
            try:
                keyring.wait(timeout=5)
            except subprocess.TimeoutExpired:
                keyring.kill()
                keyring.wait(timeout=5)
raise SystemExit(code)
