"""Rebuild the existing Windows host and repeat its owned-process baseline.

Uses an isolated fixture tree and the verified official core. Does not modify
production resources or an installed application. No system Node is required.
"""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--node', type=Path, required=True)
    parser.add_argument('--core', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--iterations', type=int, default=20)
    args = parser.parse_args()
    if sys.platform != 'win32':
        raise RuntimeError('The Windows baseline must execute on Windows')
    if not 1 <= args.iterations <= 100:
        raise ValueError('Iterations must be 1..100')
    root = Path(__file__).resolve().parents[3]
    manifest = json.loads((root / 'scripts/xray-cross-platform/m0/asset-lock.json').read_text(encoding='utf-8'))
    expected = manifest['assets']['win32-x64']['upstreamExecutableSha256']
    if not expected or sha(args.core) != expected:
        raise RuntimeError('Windows core does not match the source manifest')
    runtime = Path(__file__).resolve().parent / '.runtime'
    runtime.mkdir(parents=True, exist_ok=True)
    fixture = Path(tempfile.mkdtemp(prefix='windows-baseline-', dir=runtime))
    resources = fixture / 'resources/xray'
    scripts = fixture / 'scripts'
    resources.mkdir(parents=True)
    scripts.mkdir()
    host_source = root / 'apps/desktop/resources/xray/XrayHost.cs'
    test_source = root / 'apps/desktop/scripts/test-xray-host.mjs'
    shutil.copy2(args.core, resources / 'xray.exe')
    shutil.copy2(host_source, resources / 'XrayHost.cs')
    shutil.copy2(test_source, scripts / 'test-xray-host.mjs')
    compiler = Path(os.environ.get('WINDIR', r'C:\Windows')) / 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    subprocess.run([str(compiler), '/nologo', '/target:exe', '/platform:x64', '/optimize+',
                    f'/out:{resources / "XrayHost.exe"}', str(resources / 'XrayHost.cs')],
                   check=True, capture_output=True, timeout=60)
    report = {
        'schemaVersion': 1,
        'startedAtUtc': datetime.datetime.now(datetime.timezone.utc).isoformat(),
        'status': 'RUNNING',
        'platformKey': 'win32-x64',
        'node': subprocess.check_output([str(args.node), '--version'], timeout=10).decode().strip(),
        'coreSha256': sha(resources / 'xray.exe'),
        'hostSha256': sha(resources / 'XrayHost.exe'),
        'hostSourceSha256': sha(host_source),
        'testSourceSha256': sha(test_source),
        'iterations': args.iterations,
        'runs': [],
        'limitations': ['Existing Windows host baseline only',
                       'No browser, application packaging or POSIX acceptance'],
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    try:
        for index in range(args.iterations):
            started = time.monotonic()
            proc = subprocess.Popen([str(args.node), str(scripts / 'test-xray-host.mjs')],
                                    cwd=fixture, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                    creationflags=subprocess.CREATE_NO_WINDOW)
            try:
                stdout, stderr = proc.communicate(timeout=45)
            except subprocess.TimeoutExpired:
                # The original process handle is still live; terminate only this owned tree.
                if proc.poll() is None:
                    subprocess.run(['taskkill', '/PID', str(proc.pid), '/T', '/F'],
                                   capture_output=True, timeout=15)
                proc.communicate(timeout=10)
                raise RuntimeError(f'Owned baseline run {index + 1} timed out')
            if proc.returncode:
                raise RuntimeError(f'Owned baseline run {index + 1} exited {proc.returncode}')
            result = json.loads(stdout.decode().strip().splitlines()[-1])
            if result.get('result') != 'PASS' or len(result.get('checks', [])) != 3:
                raise RuntimeError('Baseline did not return the three expected checks')
            report['runs'].append({'iteration': index + 1, 'elapsedMs': round((time.monotonic() - started) * 1000),
                                   'checks': result['checks'], 'status': 'PASS'})
            print(json.dumps({'iteration': index + 1, 'status': 'PASS'}), flush=True)
        report['status'] = 'PASS'
    except Exception as error:
        report['status'] = 'FAIL'
        report['error'] = str(error).replace(str(fixture), '<fixture>')
        raise
    finally:
        report['finishedAtUtc'] = datetime.datetime.now(datetime.timezone.utc).isoformat()
        args.output.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({'status': report['status'], 'checks': len(report['runs']) * 3}))


if __name__ == '__main__':
    main()
