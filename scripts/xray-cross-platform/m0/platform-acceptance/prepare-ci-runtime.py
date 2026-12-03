"""Install only pinned Electron into a private M0 directory; never touch product deps."""
import argparse
import datetime
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import os
import signal
import uuid

parser = argparse.ArgumentParser()
parser.add_argument('--node', type=Path)
parser.add_argument('--npm-cli', type=Path)
parser.add_argument('--with-sqlite', action='store_true', help='Build an isolated better-sqlite3 11.10.0 for Electron 33.4.11, never for build Node')
parser.add_argument('--output', type=Path, required=True)
args = parser.parse_args()
base = Path(__file__).resolve().parent
directory = base / '.runtime' / 'ci-electron-33.4.11'
directory.mkdir(parents=True, exist_ok=True)
logs = base / '.runtime' / ('prepare-' + uuid.uuid4().hex)
logs.mkdir()
stages = []
env = dict(os.environ)
git_count = int(env.get('GIT_CONFIG_COUNT', '0'))
for value in ['ssh://git@github.com/', 'git@github.com:']:
    env['GIT_CONFIG_KEY_' + str(git_count)] = 'url.https://github.com/.insteadOf'
    env['GIT_CONFIG_VALUE_' + str(git_count)] = value
    git_count += 1
env['GIT_CONFIG_COUNT'] = str(git_count)

def run_stage(name, argv, timeout=30, cwd=None):
    stdout_path, stderr_path = logs / (name + '.stdout.log'), logs / (name + '.stderr.log')
    flags = subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP if os.name == 'nt' else 0
    try:
        with stdout_path.open('wb') as stdout, stderr_path.open('wb') as stderr:
            child = subprocess.Popen(argv, cwd=cwd, env=env, stdout=stdout, stderr=stderr, creationflags=flags, start_new_session=os.name != 'nt')
            try:
                code = child.wait(timeout=timeout)
            except (subprocess.TimeoutExpired, KeyboardInterrupt):
                if os.name == 'nt':
                    subprocess.run(['taskkill', '/PID', str(child.pid), '/T', '/F'], capture_output=True, check=False, timeout=15)
                else:
                    os.killpg(child.pid, signal.SIGKILL)
                child.wait(timeout=15)
                raise
        stages.append({'stage': name, 'exitCode': code, 'result': 'PASS' if code == 0 else 'FAIL'})
        if code:
            raise subprocess.CalledProcessError(code, argv)
        return stdout_path.read_text(encoding='utf-8', errors='replace').strip()
    except (OSError, subprocess.SubprocessError, KeyboardInterrupt) as error:
        failure = {'schemaVersion': 1, 'result': 'FAIL', 'phase': name, 'errorType': type(error).__name__, 'stages': stages, 'logDirectory': logs.relative_to(base).as_posix(), 'observedAt': datetime.datetime.now(datetime.timezone.utc).isoformat()}
        if isinstance(error, subprocess.CalledProcessError):
            failure['exitCode'] = error.returncode
        if isinstance(error, subprocess.TimeoutExpired):
            failure['ownedTreeTerminationRequested'] = True
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(failure, indent=2) + '\n', encoding='utf-8')
        print(json.dumps(failure))
        raise SystemExit(2) from error

node = (args.node or Path(shutil.which('node') or 'node')).resolve()
node_info = json.loads(run_stage('node-identity', [str(node), '-p', 'JSON.stringify({version:process.version,platform:process.platform,arch:process.arch})']))
if node_info['version'] != 'v22.23.5':
    raise SystemExit('This M0 toolchain probe requires the pinned build Node v22.23.5')
candidates = [args.npm_cli, node.parent / 'node_modules/npm/bin/npm-cli.js', node.parent.parent / 'lib/node_modules/npm/bin/npm-cli.js']
npm_executable = shutil.which('npm')
if npm_executable:
    resolved = Path(npm_executable).resolve()
    if resolved.suffix == '.js':
        candidates.append(resolved)
    candidates.append(resolved.parent / 'node_modules/npm/bin/npm-cli.js')
npm_cli = next((path for path in candidates if path and path.is_file()), None)
if npm_cli is None:
    raise SystemExit('npm CLI not found; supply --npm-cli without changing global Node configuration')
manifest = {'name': 'multizen-xray-m0-electron-probe', 'version': '0.0.0', 'private': True, 'dependencies': {'electron': '33.4.11'}}
if args.with_sqlite:
    manifest['dependencies'].update({'better-sqlite3': '11.10.0', '@electron/rebuild': '3.7.2'})
package = directory / 'package.json'
if package.exists() and json.loads(package.read_text(encoding='utf-8')) != manifest:
    raise SystemExit('Refusing to overwrite a different private dependency manifest')
package.write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
command = 'ci' if (directory / 'package-lock.json').exists() else 'install'
run_stage('npm-dependencies', [str(node), str(npm_cli), command, '--prefix', str(directory), '--workspaces=false', '--no-audit', '--no-fund', '--ignore-scripts'], timeout=300)
module = directory / 'node_modules/electron'
run_stage('electron-download', [str(node), str(module / 'install.js')], cwd=directory, timeout=240)
if args.with_sqlite:
    rebuild = "require('@electron/rebuild').rebuild({buildPath:process.cwd(),electronVersion:'33.4.11',arch:process.arch,onlyModules:['better-sqlite3'],force:true}).catch(error=>{console.error(error);process.exitCode=1;})"
    run_stage('sqlite-electron-rebuild', [str(node), '-e', rebuild], cwd=directory, timeout=300)
electron_package = json.loads((module / 'package.json').read_text(encoding='utf-8'))
if electron_package['version'] != '33.4.11':
    raise SystemExit('Installed Electron identity mismatch')
relative_binary = (module / 'path.txt').read_text(encoding='utf-8').strip()
binary = (module / 'dist' / relative_binary).resolve()
if not binary.is_relative_to((module / 'dist').resolve()) or not binary.is_file():
    raise SystemExit('Invalid Electron executable path')
record = {'schemaVersion': 1, 'result': 'PASS', 'preparedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(), 'buildNode': node_info, 'electronVersion': '33.4.11', 'relativeExecutable': binary.relative_to(base).as_posix(), 'electronSha256': hashlib.sha256(binary.read_bytes()).hexdigest(), 'lockSha256': hashlib.sha256((directory / 'package-lock.json').read_bytes()).hexdigest(), 'nativeSqlite': 'NOT_RUN', 'boundaries': ['Only isolated Electron dependencies installed', 'Product workspace dependencies unchanged', 'No matching SQLite build is created; supply an independently built module to the storage runner to test its ABI']}
record.update({'stages': stages, 'logDirectory': logs.relative_to(base).as_posix(), 'publicGitHttpsOnly': True, 'globalConfigurationChanged': False})
if node_info['platform'] == 'linux':
    helper = module / 'dist/chrome-sandbox'
    helper_stat = helper.lstat()
    if helper.is_symlink() or not helper.is_file() or helper_stat.st_nlink != 1:
        raise SystemExit('Linux sandbox helper must be a regular file with one link')
    record['linuxSandboxHelper'] = {'relativePath': helper.relative_to(base).as_posix(), 'sha256': hashlib.sha256(helper.read_bytes()).hexdigest(), 'uid': helper_stat.st_uid, 'gid': helper_stat.st_gid, 'mode': oct(helper_stat.st_mode & 0o7777), 'links': helper_stat.st_nlink}
if args.with_sqlite:
    record['relativeSqliteModule'] = (directory / 'node_modules/better-sqlite3').relative_to(base).as_posix()
    record['nativeSqlite'] = 'PREPARED_NOT_RUNTIME_VERIFIED'
    record['boundaries'] = ['Only isolated M0 dependencies installed', 'Product workspace dependencies unchanged', 'SQLite rebuilt for Electron 33.4.11; actual ABI acceptance requires the Electron storage runner']
args.output.parent.mkdir(parents=True, exist_ok=True)
args.output.write_text(json.dumps(record, indent=2) + '\n', encoding='utf-8')
print(json.dumps(record))
