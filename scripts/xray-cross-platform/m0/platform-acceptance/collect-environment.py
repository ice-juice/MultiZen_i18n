"""Record local platform facts and source build drift; not a substitute for native CI."""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import subprocess

parser = argparse.ArgumentParser()
parser.add_argument('--node', type=Path, required=True)
parser.add_argument('--dependency-root', type=Path, required=True)
parser.add_argument('--wsl-distro')
parser.add_argument('--output', type=Path, required=True)
args = parser.parse_args()
base = Path(__file__).resolve().parent
root = base.parents[3]
def command(argv, **kwargs):
    return subprocess.run(argv, capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=20, check=True, **kwargs).stdout.strip()
def load(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))
node_info = json.loads(command([str(args.node.resolve()), '-p', 'JSON.stringify({version:process.version,platform:process.platform,arch:process.arch,modules:process.versions.modules})']))
desktop = load(root / 'apps/desktop/package.json')
builder = (root / 'apps/desktop/electron-builder.yml').read_text(encoding='utf-8')
workflow = (root / '.github/workflows/release.yml').read_text(encoding='utf-8')
dependency_desktop = args.dependency_root.resolve() / 'apps/desktop/node_modules'
installed = {name: load(dependency_desktop / name / 'package.json')['version'] for name in ['electron', 'better-sqlite3', 'electron-builder']}
source_paths = ['.nvmdrc', 'apps/desktop/package.json', 'apps/desktop/electron-builder.yml', '.github/workflows/release.yml', 'apps/desktop/src/main/proxySecrets.ts']
report = {
    'schemaVersion': 1,
    'observedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(),
    'scope': 'LOCAL_ENVIRONMENT_ONLY',
    'sourceCommit': command(['git', '-C', str(root), 'rev-parse', 'HEAD']),
    'sourceFiles': {name: hashlib.sha256((root / name).read_bytes()).hexdigest() for name in source_paths},
    'host': {'system': platform.system(), 'release': platform.release(), 'version': platform.version(), 'machine': platform.machine()},
    'buildNode': node_info,
    'sourceToolchain': {
        'nvmdVersion': (root / '.nvmdrc').read_text().strip(),
        'ciNodeVersions': re.findall(r'node-version:\s*["\']?([^"\'\s]+)', workflow),
        'builderElectronVersion': re.search(r'^electronVersion:\s*(\S+)', builder, re.M).group(1),
        'packageElectronRange': desktop['devDependencies']['electron'],
        'installedReferenceDependencies': installed,
    },
    'existingBuildScripts': {name: {'command': value, 'explicitPrepare': 'prepare-xray' in value, 'delegatesWindowsWrapper': 'package-windows.mjs' in value, 'publishesAlways': '--publish always' in value} for name, value in desktop['scripts'].items() if name.startswith(('build', 'package:'))},
    'configuredCiRunnerLabels': re.findall(r'^\s*- os:\s*([^\s#]+)', workflow, re.M),
    'ciNativeExecution': 'PENDING_ROOT_WORKFLOW',
    'platforms': {
        'win32-x64': {'availableLocally': os.name == 'nt', 'safeStorageEvidence': 'windows-storage.json'},
        'darwin-arm64': {'availableLocally': False, 'nativeResult': 'NOT_RUN', 'nextEvidence': 'authorized native CI runner'},
        'darwin-x64': {'availableLocally': False, 'nativeResult': 'NOT_RUN', 'nextEvidence': 'authorized native Intel CI runner'},
        'linux-x64': {'availableLocally': False, 'nativeResult': 'NOT_RUN', 'nextEvidence': 'authorized glibc desktop CI runner'},
        'linux-arm64': {'availableLocally': False, 'nativeResult': 'NOT_RUN', 'nextEvidence': 'authorized native ARM64 CI runner'},
    },
    'boundaries': ['CI labels are configuration only, not runtime or architecture evidence', 'Local WSL mechanism probes do not establish glibc desktop or secret-service acceptance', 'No claim that missing local environments permanently block authorized CI verification'],
}
if os.name == 'nt':
    report['host']['windowsCim'] = json.loads(command(['powershell.exe', '-NoProfile', '-Command', '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); Get-CimInstance Win32_OperatingSystem | Select-Object Caption,Version,BuildNumber,OSArchitecture | ConvertTo-Json -Compress']))
if args.wsl_distro:
    posix_path = command(['wsl', '-d', args.wsl_distro, '--exec', 'wslpath', '-a', str(base / 'linux-environment.sh')])
    text = command(['wsl', '-d', args.wsl_distro, '--exec', 'sh', posix_path])
    facts = dict(line.split('\t', 1) for line in text.splitlines() if '\t' in line)
    report['localWsl'] = {'facts': facts, 'productScope': 'OUTSIDE_INITIAL_GLIBC_DESKTOP_MATRIX' if facts.get('glibc_loader') == 'absent' else 'REQUIRES_NATIVE_PRODUCT_VALIDATION', 'safeStorage': {'result': 'NOT_RUN', 'reasonCode': 'NO_LINUX_ELECTRON_AND_PRIVATE_SECRET_SERVICE_PREPARED'}}
    report['platforms']['linux-x64']['availableLocally'] = 'KERNEL_MECHANISMS_ONLY'
args.output.parent.mkdir(parents=True, exist_ok=True)
args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
print(json.dumps({'sourceCommit': report['sourceCommit'], 'host': report['host'], 'buildNode': node_info, 'sourceToolchain': report['sourceToolchain'], 'platforms': report['platforms']}, ensure_ascii=False))
