"""Real packaging/signing fixture gates; deliberately not the complete M4 product gate."""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import shutil
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[3]
DESKTOP = ROOT / 'apps/desktop'
M0 = ROOT / 'scripts/xray-cross-platform/m0/platform-acceptance'
KEY = os.environ.get('M4_PLATFORM', '')
TARGETS = {'darwin-arm64': ('Darwin', 'arm64'), 'win32-x64': ('Windows', 'AMD64')}
MAC = KEY == 'darwin-arm64'
OUT = ROOT / 'scripts/xray-cross-platform/evidence/m4/packaging-ci' / KEY
NODE = shutil.which('node')
ELECTRON_DIST = M0 / '.runtime/ci-electron-33.4.11/node_modules/electron/dist'
SCRIPTS = DESKTOP / 'scripts/xray'
COMMANDS = []
COPY_CHECK = 'real builder copied exactly five verified target resources'
SIGN_CHECK = 'real Electron outer and nested signatures verify strictly'
TAMPER_CHECK = 'one changed manifest whitespace byte breaks the outer seal while inner digests still match'
LAUNCH_CHECK = 'packaged Electron starts and verifies actual resource digests and native host identity'
UNIT_NAMES = {
    'entry requires an explicit target and rejects cross-target native builds',
    'native platform aliases cannot accidentally select another OS',
    'publishing is explicit and development cannot inherit packaging switches',
    'resource selection replaces the legacy source wildcard with one exact target',
    'ambiguous or nested Xray resource rules cannot bypass the whitelist',
    'manifest finalization runs synchronously only when signing the outer app',
    'failed manifest finalization prevents the outer signing callback from continuing',
    'all public desktop development and build scripts route through the controlled entry',
    'packaging refuses the workspace app or an isolated app that still references workspace packages',
    'development passes only the newly verified directory to its actual child without mutating parent options',
    'development rejects unfinished resources and preserves a real child exit code',
}


def need(value, message):
    if not value:
        raise AssertionError(message)


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def read(path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def portable(value):
    if isinstance(value, str):
        return value.replace(json.dumps(str(ROOT))[1:-1], '<repo>').replace(str(ROOT), '<repo>').replace(ROOT.as_posix(), '<repo>')
    if isinstance(value, list):
        return [portable(item) for item in value]
    if isinstance(value, dict):
        return {key: portable(item) for key, item in value.items()}
    return value


def write(name, value):
    (OUT / name).write_text(json.dumps(portable(value), indent=2) + '\n', encoding='utf-8')


def sources():
    names = {'.github/workflows/xray-package.yml', 'scripts/xray-cross-platform/m4/run-packaging-ci.py',
             'scripts/xray-cross-platform/m0/platform-acceptance/prepare-ci-runtime.py',
             'scripts/xray-cross-platform/m0/asset-lock.json', 'apps/desktop/scripts/prepare-xray.mjs',
             'apps/desktop/scripts/build-xray-host.mjs', 'apps/desktop/electron-builder.yml',
             'apps/desktop/resources/xray/manifest.json', 'apps/desktop/resources/xray/XrayHost.cs',
             'apps/desktop/resources/xray/LICENSE', 'apps/desktop/resources/xray/NOTICE.txt',
             'apps/desktop/package.json', 'package.json', '.yarnrc.yml', 'yarn.lock'}
    for directory in [SCRIPTS, DESKTOP / 'resources/xray/host-posix', DESKTOP / 'src/shared/xray']:
        names.update(path.relative_to(ROOT).as_posix() for path in directory.rglob('*')
                     if path.is_file() and path.suffix in ('.mjs', '.cjs', '.mts', '.ts', '.c', '.h'))
    return {name: digest(ROOT / name) for name in sorted(names)}


def identity():
    need(KEY in TARGETS and NODE, 'Unsupported packaging target or missing Node')
    system, machine = TARGETS[KEY]
    need(platform.system() == system and platform.machine() == machine and os.environ.get('M4_MACHINE') == machine, 'Native runner identity differs')
    node = json.loads(subprocess.check_output([NODE, '-p', 'JSON.stringify({version:process.version,platform:process.platform,arch:process.arch,abi:process.versions.modules})']))
    need(node == {'version': 'v22.23.5', 'platform': KEY.split('-')[0], 'arch': KEY.split('-')[1], 'abi': '127'}, 'Build Node identity differs')
    return node


def record():
    need(KEY in TARGETS, 'Unsupported packaging target')
    OUT.mkdir(parents=True, exist_ok=False)
    node = identity()
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()
    need(commit == os.environ['GITHUB_SHA'], 'Checkout commit differs')
    need(read(ROOT / 'package.json')['packageManager'] == 'yarn@4.5.0', 'Declared package manager differs')
    write('environment.json', {'status': 'PASS_NATIVE_IDENTITY', 'platformKey': KEY, 'node': node,
          'system': platform.system(), 'machine': platform.machine(), 'osRelease': platform.release(),
          'sourceCommit': commit, 'runId': os.environ['GITHUB_RUN_ID'], 'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'],
          'sourceSha256': sources(), 'scope': 'Packaging/signing mechanism fixture only; complete M4 product acceptance remains separate'})


def run(name, argv, timeout=600, expected_codes=(0,)):
    began, log = time.monotonic(), OUT / (name + '.log')
    row = {'name': name, 'passed': False, 'expectedExitCodes': list(expected_codes)}
    try:
        with log.open('wb') as stream:
            result = subprocess.run([str(item) for item in argv], cwd=ROOT, stdout=stream,
                                    stderr=subprocess.STDOUT, timeout=timeout, check=False)
        row.update(exitCode=result.returncode, passed=result.returncode in expected_codes)
    except Exception as error:
        row['errorType'] = type(error).__name__
    finally:
        if log.exists():
            data = log.read_bytes()
            row['logTruncated'] = len(data) > 1_000_000
            log.write_text(portable(data[-1_000_000:].decode('utf-8', errors='replace')), encoding='utf-8')
        row['durationSeconds'] = round(time.monotonic() - began, 3)
        COMMANDS.append(row)
        write('commands.json', COMMANDS)
        print(json.dumps(row), flush=True)
    return row['passed']


def owned_path(value, allowed):
    need(isinstance(value, str) and value and '\\' not in value and ':' not in value, 'Report path is not project-relative')
    relative = PurePosixPath(value)
    need(not relative.is_absolute() and '..' not in relative.parts, 'Report path escapes project')
    path = (ROOT / value).resolve(strict=True)
    need(path.is_relative_to(allowed.resolve()) and path != allowed.resolve(), 'Report path escapes owned scope')
    return path


def copy_log(path, name):
    if path.is_file() and not path.is_symlink():
        data = path.read_bytes()[-1_000_000:].decode('utf-8', errors='replace')
        (OUT / name).write_text(portable(data), encoding='utf-8')


def native_modules():
    directory = DESKTOP / 'node_modules'
    return {path.relative_to(directory).as_posix(): digest(path) for path in directory.rglob('*.node')
            if path.is_file() and not path.is_symlink() and '@multizen' not in path.relative_to(directory).parts}


def unit_gate(tap):
    for key, value in [('tests', 11), ('pass', 11), ('fail', 0), ('cancelled', 0), ('skipped', 0), ('todo', 0)]:
        need(re.search(r'^# ' + key + ' ' + str(value) + r'\s*$', tap, re.M) is not None, 'Packaging unit count differs: ' + key)
    names = re.findall(r'^ok \d+ - (.+)$', tap, re.M)
    need(len(names) == 11 and set(names) == UNIT_NAMES, 'Packaging unit names differ')


def fixture_report_gate(report):
    expected = {COPY_CHECK, LAUNCH_CHECK, SIGN_CHECK, TAMPER_CHECK} if MAC else {COPY_CHECK, LAUNCH_CHECK}
    need(report['schemaVersion'] == 1 and report['status'] == 'PASS_NATIVE_PACKAGING_FIXTURE'
         and report['platformKey'] == KEY and not report.get('error'), 'Native packaging fixture did not pass')
    need(len(report['checks']) == len(expected) and {check['name'] for check in report['checks']} == expected
         and all(check['passed'] is True for check in report['checks']), 'Missing or failed native packaging mechanism')
    launched = next(check['runtime'] for check in report['checks'] if check['name'] == LAUNCH_CHECK)
    need(launched == {'status': 'PASS_PACKAGED_ELECTRON_FIXTURE', 'electron': '33.4.11', 'platformKey': KEY, 'packaged': True}, 'Packaged Electron did not execute on the expected target')
    if MAC:
        need(next(check['changedBytes'] for check in report['checks'] if check['name'] == TAMPER_CHECK) == 1, 'Tampering was not exactly one byte')


def package_paths(report):
    fixture = owned_path(report['fixtureDirectory'], DESKTOP / 'release/xray-packaging-fixtures')
    need(fixture.parent == (DESKTOP / 'release/xray-packaging-fixtures').resolve(), 'Fixture directory nesting differs')
    resources = owned_path(report['resourceDirectory'], fixture / 'output')
    receipt = owned_path(report['packageReceipt'], DESKTOP / 'release/xray-staging')
    parts = receipt.relative_to((DESKTOP / 'release/xray-staging').resolve()).parts
    need(len(parts) == 3 and parts[0].startswith('entry-') and parts[1] == KEY and parts[2] == 'package-receipt.json', 'Package receipt is not the current target stage')
    return fixture, resources, receipt


def collect_package(report):
    # Failure reports still expose only their owned fixture's scoped builder/launch logs.
    fixture = owned_path(report['fixtureDirectory'], DESKTOP / 'release/xray-packaging-fixtures')
    copy_log(fixture / 'builder.log', 'fixture-builder.log')
    copy_log(fixture / 'launch.log', 'fixture-launch.log')
    if report.get('status') != 'PASS_NATIVE_PACKAGING_FIXTURE':
        return
    fixture, resources, receipt_path = package_paths(report)
    stage = receipt_path.parent
    for source, name in [(receipt_path, 'package-receipt.json'), (stage / 'prepare-receipt.json', 'prepare-receipt.json'),
                         (stage / 'host-build/host-build-receipt.json', 'host-build-receipt.json'),
                         (resources / 'manifest.runtime.json', 'manifest.runtime.json'),
                         (stage.parent / 'entry-receipt.json', 'entry-receipt.json'), (fixture / 'builder-fixture.json', 'fixture-builder-config.json')]:
        if source.is_file():
            write(name, read(source))
    manifest = read(resources / 'manifest.runtime.json')
    core_name, host_name = ('xray', 'xray-host') if MAC else ('xray.exe', 'XrayHost.exe')
    executable = resources.parent.parent / ('MacOS/Xray Packaging Fixture' if MAC else 'Xray Packaging Fixture.exe')
    write('candidate.json', {'platformKey': KEY, 'sourceCommit': os.environ['GITHUB_SHA'],
          'fixtureReportSha256': digest(OUT / 'native-packaging.json'), 'manifestSha256': digest(resources / 'manifest.runtime.json'),
          'coreSha256': digest(resources / core_name), 'hostSha256': digest(resources / host_name),
          'upstreamCoreSha256': digest(stage / 'upstream' / core_name), 'unsignedHostSha256': digest(stage / 'host-build' / host_name),
          'packagedElectronSha256': digest(executable), 'resourceFiles': {path.name: digest(path) for path in resources.iterdir() if path.is_file()},
          'signingMode': manifest['signing']['mode'], 'scope': 'Actual final package bytes; upstream and signed bytes remain separate'})
    if MAC:
        app = resources.parents[2]
        run('verify-outer-signature', ['/usr/bin/codesign', '--verify', '--deep', '--strict', app], timeout=60)
        run('verify-inner-core-signature', ['/usr/bin/codesign', '--verify', '--strict', resources / core_name], timeout=60)
        run('verify-inner-host-signature', ['/usr/bin/codesign', '--verify', '--strict', resources / host_name], timeout=60)
        run('reject-tampered-outer-signature', ['/usr/bin/codesign', '--verify', '--deep', '--strict', fixture / 'Tampered.app'], timeout=60, expected_codes=(1,))


def validate():
    before = read(OUT / 'environment.json')
    need(identity() == before['node'], 'Native identity changed after dependency install')
    write('toolchain.json', {'node': before['node'], 'electronBuilder': read(DESKTOP / 'node_modules/electron-builder/package.json')['version'],
          'requiredElectron': '33.4.11', 'requiredYarn': '4.5.0'})
    initial_modules = native_modules()
    write('workspace-native-before.json', initial_modules)
    (DESKTOP / 'release').mkdir(exist_ok=True)
    electron_ready = run('prepare-electron', [sys.executable, M0 / 'prepare-ci-runtime.py', '--node', NODE,
                                           '--output', OUT / 'electron-runtime.json'], timeout=660)
    if (OUT / 'electron-runtime.json').is_file():
        prepared_electron = read(OUT / 'electron-runtime.json')
        if isinstance(prepared_electron.get('logDirectory'), str):
            logs = owned_path((M0.relative_to(ROOT) / prepared_electron['logDirectory']).as_posix(), M0 / '.runtime')
            for log in logs.glob('*.log'):
                copy_log(log, 'electron-' + log.name)
    run('packaging-units', [NODE, '--test', '--test-reporter=tap', SCRIPTS / 'tests/packaging.test.mjs'])
    if electron_ready:
        run('native-packaging', [NODE, SCRIPTS / 'tests/native-packaging-fixture.mjs', '--target', KEY,
                                '--electron-dist', ELECTRON_DIST, '--output', OUT / 'native-packaging.json'], timeout=660)
    collection_error = None
    if (OUT / 'native-packaging.json').is_file():
        try:
            write('native-packaging.json', read(OUT / 'native-packaging.json'))
            collect_package(read(OUT / 'native-packaging.json'))
        except Exception as error:
            collection_error = type(error).__name__
            write('collection-failure.json', {'status': 'FAIL', 'errorType': collection_error})
    checks = []

    def gate(name, callback):
        try:
            callback()
            checks.append({'name': name, 'passed': True})
        except Exception as error:
            checks.append({'name': name, 'passed': False, 'errorType': type(error).__name__, 'error': str(error)[:600]})

    gate('frozen source and commit unchanged', lambda: need(before['sourceSha256'] == sources()
         and subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip() == before['sourceCommit'] == os.environ['GITHUB_SHA'], 'Candidate source changed'))
    gate('exact Yarn 4.5.0', lambda: need((OUT / 'yarn-version.log').read_text(encoding='utf-8').strip() == '4.5.0', 'Yarn version differs'))
    gate('exact electron-builder 25.1.8', lambda: need(read(OUT / 'toolchain.json')['electronBuilder'] == '25.1.8', 'Builder version differs from frozen toolchain'))
    required = {'prepare-electron', 'packaging-units', 'native-packaging'}
    if MAC:
        required.update({'verify-outer-signature', 'verify-inner-core-signature', 'verify-inner-host-signature', 'reject-tampered-outer-signature'})
    gate('all mechanism commands executed', lambda: need(collection_error is None and len(COMMANDS) == len(required)
         and {row['name'] for row in COMMANDS} == required and all(row['passed'] for row in COMMANDS), 'Mechanism command failed or was skipped'))
    gate('eleven packaging unit cases executed', lambda: unit_gate((OUT / 'packaging-units.log').read_text(encoding='utf-8')))
    gate('product native module ABI untouched', lambda: need(initial_modules == native_modules(), 'Product native dependencies changed'))

    def electron_gate():
        report = read(OUT / 'electron-runtime.json')
        need(report['result'] == 'PASS' and report['buildNode'] == {key: before['node'][key] for key in ('version', 'platform', 'arch')}
             and report['electronVersion'] == '33.4.11' and report['nativeSqlite'] == 'NOT_RUN', 'Private Electron preparation differs')
        need(report['globalConfigurationChanged'] is False and report['publicGitHttpsOnly'] is True, 'Electron preparation boundary differs')
        expected_stages = ['node-identity', 'npm-dependencies', 'electron-download']
        need([stage['stage'] for stage in report['stages']] == expected_stages and all(stage['exitCode'] == 0 and stage['result'] == 'PASS' for stage in report['stages']), 'Electron preparation incomplete')
        executable = (M0 / report['relativeExecutable']).resolve()
        need(executable.is_relative_to(ELECTRON_DIST.resolve()) and digest(executable) == report['electronSha256'], 'Private Electron binary changed')
        need(read(ELECTRON_DIST.parent / 'package.json')['version'] == '33.4.11'
             and digest(ELECTRON_DIST.parent.parent.parent / 'package-lock.json') == report['lockSha256'], 'Private Electron dependency lock differs')
    gate('exact isolated Electron 33.4.11', electron_gate)

    def package_gate():
        report = read(OUT / 'native-packaging.json')
        fixture_report_gate(report)
        fixture, resources, receipt_path = package_paths(report)
        stage = receipt_path.parent
        manifest, receipt, prepared, candidate = read(resources / 'manifest.runtime.json'), read(receipt_path), read(stage / 'prepare-receipt.json'), read(OUT / 'candidate.json')
        lock = read(ROOT / 'scripts/xray-cross-platform/m0/asset-lock.json')['assets'][KEY]
        source = read(DESKTOP / 'resources/xray/manifest.json')
        core_name, host_name = ('xray', 'xray-host') if MAC else ('xray.exe', 'XrayHost.exe')
        expected_files = {core_name, host_name, 'manifest.runtime.json', 'LICENSE', 'NOTICE.txt'}
        need({path.name for path in resources.iterdir()} == expected_files
             and all((resources / name).is_file() and not (resources / name).is_symlink() for name in expected_files), 'Package resource whitelist differs')
        need(report['runtime'] == receipt['runtime'] == manifest, 'Final runtime manifests differ')
        need(manifest['schemaVersion'] == 2 and manifest['platformKey'] == KEY and manifest['sourceCommit'] == os.environ['GITHUB_SHA']
             and manifest['version'] == source['version'], 'Final runtime identity differs')
        need(receipt['status'] == 'VERIFIED_PACKAGE_RESOURCES' and receipt['platformKey'] == KEY and receipt['sourceCommit'] == os.environ['GITHUB_SHA']
             and receipt['resourceDirectory'] == report['resourceDirectory'], 'Package receipt differs')
        need(candidate['platformKey'] == KEY and candidate['sourceCommit'] == os.environ['GITHUB_SHA'], 'Candidate record identity differs')
        need(candidate['fixtureReportSha256'] == digest(OUT / 'native-packaging.json') and candidate['manifestSha256'] == digest(resources / 'manifest.runtime.json'), 'Fixture report or manifest changed')
        need(candidate['resourceFiles'] == {name: digest(resources / name) for name in expected_files}, 'Final resource bytes changed')
        need(manifest['core']['file'] == core_name and manifest['host']['file'] == host_name, 'Final executable names differ')
        need(candidate['coreSha256'] == manifest['core']['sha256'] == digest(resources / core_name)
             and candidate['hostSha256'] == manifest['host']['sha256'] == digest(resources / host_name), 'Signed/final executable digest differs')
        need(candidate['upstreamCoreSha256'] == manifest['core']['upstreamSha256'] == lock['upstreamExecutableSha256']
             == digest(stage / 'upstream' / core_name), 'Official original core differs')
        need(candidate['unsignedHostSha256'] == digest(stage / 'host-build' / host_name), 'Unsigned built host changed')
        need(manifest['host']['protocolVersion'] == (2 if MAC else 1) and manifest['entryProtocol'] == ('http' if MAC else 'socks5'), 'Runtime protocol combination differs')
        need(manifest['signing']['mode'] == receipt['signingMode'] == candidate['signingMode'] == ('ad-hoc' if MAC else 'none'), 'Package signing mode differs')
        need(prepared['status'] == 'PREPARED' and prepared['target'] == KEY and prepared['sourceCommit'] == os.environ['GITHUB_SHA'], 'Prepare receipt differs')
        source_hash = before['sourceSha256']['apps/desktop/resources/xray/manifest.json']
        need(manifest['sourceManifestSha256'] == receipt['sourceManifestSha256'] == prepared['sourceManifestSha256'] == source_hash
             and digest(stage / 'source-manifest.json') == source_hash, 'Source manifest binding differs')
        need(all(prepared['asset'][field] == lock[field] for field in ('url', 'archiveSha256', 'upstreamExecutableSha256')), 'Original asset lock differs')
        for name in ('LICENSE', 'NOTICE.txt'):
            need(digest(resources / name) == before['sourceSha256']['apps/desktop/resources/xray/' + name], 'Packaged notice differs')
        if MAC:
            build = read(stage / 'host-build/host-build-receipt.json')
            need(build['status'] == 'PASS' and build['target'] == KEY and build['hostSha256'] == candidate['unsignedHostSha256']
                 and build['sourceFiles']['main.c'] == before['sourceSha256']['apps/desktop/resources/xray/host-posix/main.c'], 'Native POSIX build binding differs')
            altered = fixture / 'Tampered.app/Contents/Resources/xray'
            original, changed = (resources / 'manifest.runtime.json').read_bytes(), (altered / 'manifest.runtime.json').read_bytes()
            need(len(original) == len(changed), 'Tampered manifest size differs')
            differences = [(left, right) for left, right in zip(original, changed) if left != right]
            need(differences == [(0x20, 0x09)] and read(altered / 'manifest.runtime.json') == manifest, 'Negative control was not one semantic-neutral whitespace byte')
            need(digest(altered / core_name) == candidate['coreSha256'] and digest(altered / host_name) == candidate['hostSha256'], 'Negative control changed inner executables')
        else:
            need(prepared['host']['sha256'] == candidate['unsignedHostSha256'] == candidate['hostSha256']
                 and prepared['host']['sourceSha256'] == before['sourceSha256']['apps/desktop/resources/xray/XrayHost.cs'], 'Native C# build binding differs')
            need(candidate['coreSha256'] == candidate['upstreamCoreSha256'], 'Unsigned core bytes changed')
        entry = read(stage.parent / 'entry-receipt.json')
        need(entry['status'] == 'PASS_PACKAGE_ENTRY' and entry['target'] == KEY and entry['publish'] == 'never'
             and entry['isolatedApp'] == 'caller-supplied-validated-stage', 'Fixture bypassed isolated non-publishing package entry')
        config = read(fixture / 'builder-fixture.json')
        need(config['electronVersion'] == '33.4.11' and Path(config['electronDist']).resolve() == ELECTRON_DIST.resolve()
             and config['npmRebuild'] is False and config['nodeGypRebuild'] is False and config['publish'] is None, 'Fixture changed Electron input, rebuilt native modules or enabled publishing')
        executable = resources.parent.parent / ('MacOS/Xray Packaging Fixture' if MAC else 'Xray Packaging Fixture.exe')
        need(candidate['packagedElectronSha256'] == digest(executable), 'Packaged Electron entry binary changed')
        launched = [json.loads(line) for line in (fixture / 'launch.log').read_text(encoding='utf-8').splitlines() if line.startswith('{') and 'PASS_PACKAGED_ELECTRON_FIXTURE' in line]
        need(len(launched) == 1 and launched[0] == next(check['runtime'] for check in report['checks'] if check['name'] == LAUNCH_CHECK), 'Actual packaged launch log differs')
    gate('final package receipts, exact bytes, signatures and real Electron execution', package_gate)

    for path in OUT.glob('*.json'):
        if path.name != 'native-packaging.json':
            write(path.name, read(path))
    result = {'status': 'PASS_M4_PACKAGING_MECHANISMS' if all(check['passed'] for check in checks) else 'FAIL',
              'platformKey': KEY, 'sourceCommit': os.environ['GITHUB_SHA'], 'runId': os.environ['GITHUB_RUN_ID'],
              'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'], 'checks': checks,
              'scope': 'Packaging/signing mechanisms only, not the complete M4 product gate',
              'limitations': ['Fixture app, not the full application or an installer', 'No SQLite, system key-store, real browser or business-route acceptance',
                              'macOS signatures are ad-hoc, not Developer ID/notarization; Windows is unsigned']}
    write('gate.json', result)
    print(json.dumps(result), flush=True)
    return 0 if result['status'] == 'PASS_M4_PACKAGING_MECHANISMS' else 1


if __name__ == '__main__':
    try:
        if sys.argv[1:] == ['record']:
            record()
        elif sys.argv[1:] == ['validate']:
            raise SystemExit(validate())
        else:
            raise ValueError('record or validate required')
    except Exception as error:
        failure = {'status': 'FAIL', 'platformKey': KEY, 'errorType': type(error).__name__,
                   'scope': 'Packaging mechanism runner did not complete; inspect scoped reports'}
        if OUT.is_dir():
            write('runner-failure.json', failure)
        print(json.dumps(failure), flush=True)
        raise SystemExit(1)
