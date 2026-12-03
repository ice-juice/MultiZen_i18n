"""Acquire a pinned official Windows Node executable without changing PATH or nvmd."""
import argparse
import datetime
import hashlib
import json
from pathlib import Path
import re
import urllib.error
import urllib.request

parser = argparse.ArgumentParser()
parser.add_argument('--version', default='22.23.5')
parser.add_argument('--output', type=Path, required=True)
args = parser.parse_args()
if not re.fullmatch(r'\d+\.\d+\.\d+', args.version):
    raise SystemExit('Invalid version')
directory = Path(__file__).resolve().parent / '.runtime' / ('node-v' + args.version + '-win-x64')
directory.mkdir(parents=True, exist_ok=True)
base = 'https://nodejs.org/dist/v' + args.version + '/'
report = {'schemaVersion': 1, 'startedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(), 'version': args.version, 'platform': 'win32-x64', 'source': base, 'result': 'BLOCKED', 'globalConfigurationChanged': False}
def request(url):
    return urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'MultiZen-M0-toolchain-probe'}), timeout=45)
try:
    with request(base + 'SHASUMS256.txt') as response:
        sums = response.read()
    matches = [line.split() for line in sums.decode('utf-8').splitlines() if line.endswith('  win-x64/node.exe')]
    if len(matches) != 1 or not re.fullmatch(r'[0-9a-f]{64}', matches[0][0]):
        raise RuntimeError('Official executable digest was not found exactly once')
    expected = matches[0][0]
    binary = directory / 'node.exe'
    if not binary.exists() or hashlib.sha256(binary.read_bytes()).hexdigest() != expected:
        target = directory / 'node.exe.download'
        digest = hashlib.sha256()
        with request(base + 'win-x64/node.exe') as response, target.open('wb') as stream:
            while chunk := response.read(1024 * 1024):
                stream.write(chunk)
                digest.update(chunk)
        if digest.hexdigest() != expected:
            raise RuntimeError('Official executable digest mismatch')
        target.replace(binary)
    (directory / 'SHASUMS256.txt').write_bytes(sums)
    import subprocess
    result = subprocess.run([str(binary), '-p', 'JSON.stringify({version:process.version,platform:process.platform,arch:process.arch,modules:process.versions.modules})'], capture_output=True, check=True, text=True, timeout=10)
    runtime = json.loads(result.stdout)
    if runtime['version'] != 'v' + args.version or runtime['platform'] != 'win32' or runtime['arch'] != 'x64':
        raise RuntimeError('Downloaded runtime identity mismatch')
    report.update({'result': 'PASS', 'runtime': runtime, 'sha256': expected, 'sha256sumsSha256': hashlib.sha256(sums).hexdigest(), 'relativeExecutable': '.runtime/' + directory.name + '/node.exe'})
except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, RuntimeError, OSError) as error:
    report['reasonCode'] = 'OFFICIAL_NODE_UNAVAILABLE'
    report['errorType'] = type(error).__name__
    if isinstance(error, urllib.error.HTTPError):
        report['httpStatus'] = error.code
    elif isinstance(error, RuntimeError):
        report['error'] = str(error)
report['finishedAt'] = datetime.datetime.now(datetime.timezone.utc).isoformat()
args.output.parent.mkdir(parents=True, exist_ok=True)
args.output.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
print(json.dumps(report))
raise SystemExit(0 if report['result'] == 'PASS' else 2)
