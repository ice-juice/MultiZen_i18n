"""Launch an explicitly supplied Electron, with isolated storage and bounded lifetime."""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import subprocess
import uuid

parser = argparse.ArgumentParser()
parser.add_argument('--electron', type=Path, required=True)
parser.add_argument('--sqlite-module', type=Path)
parser.add_argument('--output', type=Path, required=True)
args = parser.parse_args()
base = Path(__file__).resolve().parent
runtime = base / '.runtime' / ('storage-' + uuid.uuid4().hex)
runtime.mkdir(parents=True)
probe_output = runtime / 'report.json'
command = [str(args.electron.resolve()), str(base / 'safe-storage.cjs'), '--probe-directory', str(runtime), '--probe-output', str(probe_output)]
if args.sqlite_module:
    command += ['--sqlite-module', str(args.sqlite_module.resolve())]
# Preserve desktop/session inputs needed by Electron but never inherit model secrets.
allowed = ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CURRENT_DESKTOP', 'DESKTOP_SESSION', 'DBUS_SESSION_BUS_ADDRESS', 'XAUTHORITY']
env = {key: os.environ[key] for key in allowed if key in os.environ}
env.pop('ELECTRON_RUN_AS_NODE', None)
flags = subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP if os.name == 'nt' else 0
started = datetime.datetime.now(datetime.timezone.utc).isoformat()
with (runtime / 'stdout.log').open('wb') as stdout, (runtime / 'stderr.log').open('wb') as stderr:
    proc = subprocess.Popen(command, env=env, stdout=stdout, stderr=stderr, creationflags=flags, start_new_session=os.name != 'nt')
    try:
        code = proc.wait(timeout=30)
    except subprocess.TimeoutExpired:
        # Only the just-created owned process tree is terminated, never by executable name.
        if os.name == 'nt':
            subprocess.run(['taskkill', '/PID', str(proc.pid), '/T', '/F'], check=False, capture_output=True)
        else:
            import signal
            os.killpg(proc.pid, signal.SIGKILL)
        code = proc.wait(timeout=10)
if probe_output.exists():
    report = json.loads(probe_output.read_text(encoding='utf-8'))
else:
    report = {'schemaVersion': 1, 'result': 'BLOCKED', 'reasonCode': 'ELECTRON_DID_NOT_WRITE_REPORT', 'startedAt': started}
report['exitCode'] = code
report['electronSha256'] = hashlib.sha256(args.electron.read_bytes()).hexdigest()
report['probeScriptSha256'] = hashlib.sha256((base / 'safe-storage.cjs').read_bytes()).hexdigest()
report['runnerScriptSha256'] = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
report['rawLogs'] = '<probe-directory>/.runtime/' + runtime.name
report['boundaries'] = ['Synthetic round-trip only; no real profile or credential was opened', 'Native SQLite check loads the supplied build without rebuilding it', 'No browser or full desktop product acceptance is established']
args.output.parent.mkdir(parents=True, exist_ok=True)
args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
print(json.dumps(report, ensure_ascii=False))
raise SystemExit(0 if report['result'] == 'PASS' else 2)
