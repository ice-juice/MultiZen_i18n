"""Native M3 runtime evidence only. No publishing, Electron ABI rebuild or product claim."""
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[3]
DESKTOP = ROOT / 'apps/desktop'
M3 = ROOT / 'scripts/xray-cross-platform/m3'
TARGETS = {'win32-x64': ('Windows', 'AMD64'), 'darwin-arm64': ('Darwin', 'arm64'),
           'darwin-x64': ('Darwin', 'x86_64'), 'linux-x64': ('Linux', 'x86_64'),
           'linux-arm64': ('Linux', 'aarch64')}
KEY = os.environ.get('M3_PLATFORM', '')
WINDOWS = KEY == 'win32-x64'
OUT = ROOT / 'scripts/xray-cross-platform/evidence/m3/ci' / KEY
NODE = shutil.which('node')
STAGE = DESKTOP / 'release/xray-staging' / ('m3-ci-' + os.environ.get('GITHUB_RUN_ID', 'missing') + '-' + os.environ.get('GITHUB_RUN_ATTEMPT', 'missing')) / KEY
PROTOCOL_STAGE = STAGE.parent.parent / (STAGE.parent.name + '-protocol') / KEY
PROTOCOL_DIRECTORY = PROTOCOL_STAGE / 'package/xray'
HOST_SOURCE = 'apps/desktop/resources/xray/' + ('XrayHost.cs' if WINDOWS else 'host-posix/main.c')
SQLITE = M3 / '.runtime' / ('sqlite-node127-' + KEY)
COMMANDS = []
NATIVE_CHECKS = {
    'real asset preflight returns the canonical platform with fixture storage',
    'supervised native enable publishes the actual endpoint and independent consumers share it',
    'node revision remains pending until a new owned generation is started',
    'draft native test leaves the independently enabled instance running',
    'native host death aborts leases, reports crash and preserves enabled restore intent',
    'new service restores saved enabled intent and shutdown preserves it after confirmed cleanup',
}
PROTOCOL_SOURCES = {
    'runtime': 'apps/desktop/src/main/xray/VlessRuntimeService.ts',
    'adapter': 'apps/desktop/src/main/xray/XrayProcessAdapter.ts',
    'config': 'apps/desktop/src/main/xray/config.ts',
    'verifier': 'apps/desktop/src/main/xray/XrayAssetVerifier.ts',
    'tunnel': 'apps/desktop/src/main/network/openTunnel.ts',
    'peers': 'apps/desktop/tests/fixtures/networkServers.ts',
    'fixture': 'apps/desktop/scripts/fixtures/xray-app-peers.mjs',
    'harness': 'apps/desktop/scripts/test-xray-protocols.mjs',
}
# Frozen from the inspected 55-case native report, not from a report's own claimed list.
PROTOCOL_CHECKS = {
    'tls:handshake_payload', 'tls:chain_http_plain', 'tls:chain_http_auth', 'tls:chain_http_wrong_password',
    'tls:chain_socks5_plain', 'tls:chain_socks5_auth', 'tls:chain_socks5_wrong_password',
    'tls:wrong_uuid', 'tls:wrong_certificate', 'tls:wrong_sni',
    'ws:handshake_payload', 'ws:chain_http_plain', 'ws:chain_http_auth', 'ws:chain_http_wrong_password',
    'ws:chain_socks5_plain', 'ws:chain_socks5_auth', 'ws:chain_socks5_wrong_password',
    'ws:wrong_uuid', 'ws:wrong_certificate', 'ws:wrong_sni',
    'reality:handshake_payload', 'reality:chain_http_plain', 'reality:chain_http_auth', 'reality:chain_http_wrong_password',
    'reality:chain_socks5_plain', 'reality:chain_socks5_auth', 'reality:chain_socks5_wrong_password',
    'reality:wrong_uuid', 'reality:wrong_key', 'reality:wrong_short_id', 'reality:wrong_sni',
    'tls-vision:handshake_payload', 'tls-vision:chain_http_plain', 'tls-vision:chain_http_auth', 'tls-vision:chain_http_wrong_password',
    'tls-vision:chain_socks5_plain', 'tls-vision:chain_socks5_auth', 'tls-vision:chain_socks5_wrong_password', 'tls-vision:wrong_uuid',
    'reality-vision:handshake_payload', 'reality-vision:chain_http_plain', 'reality-vision:chain_http_auth', 'reality-vision:chain_http_wrong_password',
    'reality-vision:chain_socks5_plain', 'reality-vision:chain_socks5_auth', 'reality-vision:chain_socks5_wrong_password', 'reality-vision:wrong_uuid',
    'shared_three_instances_six_consumers', 'protected_stop_restart', 'pending_revision_immutable',
    'zero_reference_retention', 'restart_generation_revision', 'core_death_invalidates_lease',
    'crash_other_instance_preserved', 'credential_and_cleanup_boundary',
}
WINDOWS_SKIPS = {
    'read-only Xray asset verification rejects a dangling v2 symlink instead of using legacy',
    'read-only Xray asset verification verifies darwin-arm64 contracts with real POSIX filesystem permissions',
    'read-only Xray asset verification verifies darwin-x64 contracts with real POSIX filesystem permissions',
    'read-only Xray asset verification verifies linux-arm64 contracts with real POSIX filesystem permissions',
    'read-only Xray asset verification verifies linux-x64 contracts with real POSIX filesystem permissions',
    'snapshots only real private socket/lock identities and refuses a replaced lock',
}
# b8a8e38 added seven proxy-save notification regression cases (UI 4 -> 11).
# Freeze exact case names independently of a report's claimed counters/list.
NETWORK_TEST_TOTAL = 185
NETWORK_UI_CASES = {
    'keeps encrypted credentials blank and preserves an edited draft after revision conflict',
    'filters A/B by role and keeps route drafts when the catalog refreshes',
    'discards an in-flight draft result after the route changes',
    'program proxy selection survives catalog notifications and can return to direct',
    'retains the saved route acknowledgement when its own network notification arrives before-reply for catalog',
    'retains the saved route acknowledgement when its own network notification arrives after-reply for catalog',
    'retains the saved route acknowledgement when its own network notification arrives before-reply for xray',
    'retains the saved route acknowledgement when its own network notification arrives after-reply for xray',
    'clears a saved acknowledgement for a genuinely different external route and retains later dirty edits',
    'rejects a stale refresh completed after saving and keeps a failed save visible without a false acknowledgement',
    'invalidates the acknowledgement when an external save selects another Xray instance in the same mode',
}
NETWORK_RUNTIME_CASES = {'Xray runtime integration ' + name for name in {
    'keeps the actual endpoint and independent shared leases (Windows=false)',
    'keeps the actual endpoint and independent shared leases (Windows=true)',
    'builds only private HTTP UDS on POSIX and keeps check/serve node snapshots identical',
    'fails closed for disabled without changing enabled restore intent or launching',
    'fails closed for unsupported without changing enabled restore intent or launching',
    'blocks inspect, acquire and existing lease assertions when the release is disabled',
    'records a refused enable of false intent only after the attempt without launching or persisting (Windows=false)',
    'records a refused enable of false intent only after the attempt without launching or persisting (Windows=true)',
    'preserves specific secret and asset errors without exposing their raw messages',
    'rejects missing or invalid assets before accessing OS encryption and preserves the asset error',
    'still rejects valid assets when OS encryption is unavailable, for both preflight and enable',
    'preflight reports the canonical platform and does not claim public route readiness',
    'permits explicit legacy Windows serve but never invents an independent configuration check',
    'does not bypass missing check capability for a new-schema host',
    'retries only confirmed port conflicts with unique generations and one absolute budget',
    "does not retry an unsafe completion { cleanupConfirmed: false, reason: 'PORT_BIND_CONFLICT', exitCode: 9, retryable: true }",
    "does not retry an unsafe completion { cleanupConfirmed: true, reason: 'STARTUP_TIMEOUT', exitCode: 9, retryable: true }",
    "does not retry an unsafe completion { cleanupConfirmed: true, reason: 'CONFIG_INVALID', exitCode: 8, retryable: false }",
    'caps port-conflict retries at five',
    'invalidates all leases on native failure and does not let old releases change a new generation',
    'retains a failed cleanup handle and enabled intent, blocking replacement and deletion',
    'includes asset verification in the startup budget',
    'cancels a stuck preflight and queued starts during closeAll without launching later',
    'keeps completed shutdown idempotent after its original deadline passes',
    'restores enabled instances and draft tests remain isolated from persisted instances',
    'routes a real SOCKS bridge through the runtime\'s HTTP endpoint in xray mode and fails closed on generation loss',
    'routes a real SOCKS bridge through the runtime\'s HTTP endpoint in chain mode and fails closed on generation loss',
    'routes a real SOCKS bridge through the runtime\'s HTTP endpoint in app mode and fails closed on generation loss',
}} | {'preserves VLESS transport, TLS and credential fields when selecting the private entry'}
# Inspected local import closure of the newly used assertInstanceState/assertRefusedEnableState:
# runtime-contract -> inputs -> support. support's optional runtimeVerifier dynamically builds
# XrayAssetVerifier.ts, whose full local source tree is already captured below; these tests
# do not call that optional builder. Third-party esbuild remains pinned by the existing lock.
NETWORK_HELPER_SOURCES = {
    'scripts/xray-cross-platform/m6/compatibility/disabled/runtime-contract.mjs',
    'scripts/xray-cross-platform/m6/compatibility/inputs.mjs',
    'scripts/xray-cross-platform/m4/product/support.mjs',
}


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


def need(condition, message):
    if not condition:
        raise AssertionError(message)


def sources():
    names = {'.github/workflows/xray-runtime.yml', 'scripts/xray-cross-platform/m3/run-ci.py',
             'scripts/xray-cross-platform/m3/runtime/run-native.mjs', 'scripts/xray-cross-platform/m0/asset-lock.json',
             'apps/desktop/resources/xray/manifest.json', 'apps/desktop/resources/xray/XrayHost.cs',
             'apps/desktop/scripts/build-xray-host.mjs', 'apps/desktop/scripts/prepare-xray.mjs',
             'apps/desktop/scripts/test-network.mjs', 'apps/desktop/package.json',
             'apps/desktop/scripts/test-xray-protocols.mjs', 'apps/desktop/scripts/fixtures/xray-app-peers.mjs',
             'apps/desktop/tsconfig.json', 'apps/desktop/electron.vite.config.ts',
             'tsconfig.base.json', 'package.json', '.yarnrc.yml', 'yarn.lock'}
    names.update(NETWORK_HELPER_SOURCES)
    names.add('scripts/xray-cross-platform/m3/test_network_gate.py')
    for directory in ['apps/desktop/src', 'apps/desktop/resources/xray/host-posix', 'apps/desktop/scripts/xray',
                      'packages/types/src', 'packages/profile-manager/src', 'packages/settings-store/src',
                      'packages/browser-automation/src', 'packages/cdp-driver/src', 'packages/mcp-server/src']:
        for path in (ROOT / directory).rglob('*'):
            if path.is_file() and path.suffix in ('.ts', '.tsx', '.mjs', '.cjs', '.json', '.c', '.h'):
                names.add(path.relative_to(ROOT).as_posix())
    for pattern in ['network*.test.ts', 'network*.test.tsx', 'automation-network.test.ts', 'fixtures/network*']:
        names.update(path.relative_to(ROOT).as_posix() for path in (DESKTOP / 'tests').glob(pattern) if path.is_file())
    names.update(path.relative_to(ROOT).as_posix() for path in DESKTOP.glob('vitest*.config.ts'))
    for directory in (ROOT / 'packages').iterdir():
        if directory.is_dir() and (directory / 'package.json').is_file():
            names.add((directory / 'package.json').relative_to(ROOT).as_posix())
    return {name: digest(ROOT / name) for name in sorted(names)}


def native_identity():
    need(KEY in TARGETS and NODE is not None, 'Unsupported native runner or missing Node')
    expected_system, expected_machine = TARGETS[KEY]
    need(platform.system() == expected_system and platform.machine() == expected_machine, 'Runner OS/CPU differs from target')
    need(os.environ.get('M3_MACHINE') == expected_machine, 'Workflow machine identity differs')
    node = json.loads(subprocess.check_output([NODE, '-p', 'JSON.stringify({version:process.version,platform:process.platform,arch:process.arch,abi:process.versions.modules})']))
    need(node == {'version': 'v22.23.5', 'platform': KEY.split('-')[0], 'arch': KEY.split('-')[1], 'abi': '127'}, 'Node version, ABI or native architecture differs')
    return node


def record():
    need(KEY in TARGETS, 'Unsupported native target')
    OUT.mkdir(parents=True, exist_ok=False)
    node = native_identity()
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()
    need(commit == os.environ['GITHUB_SHA'], 'Checked-out commit differs from requested candidate')
    need(read(ROOT / 'package.json')['packageManager'] == 'yarn@4.5.0', 'Yarn declaration differs')
    write('environment.json', {'status': 'PASS_NATIVE_IDENTITY', 'platformKey': KEY, 'node': node,
          'system': platform.system(), 'machine': platform.machine(), 'osRelease': platform.release(),
          'sourceCommit': commit, 'runId': os.environ['GITHUB_RUN_ID'], 'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'],
          'requiredYarn': '4.5.0', 'sourceSha256': sources(),
          'scope': 'Native runtime integration; no packaged Electron, key-store, signing, browser or minimum-OS acceptance'})


def run(name, argv, cwd=ROOT, timeout=600, extra_env=None):
    began = time.monotonic()
    row, log = {'name': name, 'passed': False}, OUT / (name + '.log')
    environment = {**os.environ, **(extra_env or {})}
    try:
        with log.open('wb') as stream:
            result = subprocess.run([str(arg) for arg in argv], cwd=cwd, env=environment,
                                    stdout=stream, stderr=subprocess.STDOUT, timeout=timeout, check=False)
        row.update(exitCode=result.returncode, passed=result.returncode == 0)
    except Exception as error:
        row['errorType'] = type(error).__name__
    finally:
        row['durationSeconds'] = round(time.monotonic() - began, 3)
        if log.exists():
            data = log.read_bytes()
            row['logTruncated'] = len(data) > 1_000_000
            log.write_text(portable(data[-1_000_000:].decode('utf-8', errors='replace')), encoding='utf-8')
        COMMANDS.append(row)
        write('commands.json', COMMANDS)
        print(json.dumps(row), flush=True)
    return row['passed']


def copied_report(source, name):
    if Path(source).is_file():
        write(name, read(source))


def prepare_sqlite():
    """No npm lifecycle script and no replacement of the desktop Electron binding."""
    started = time.monotonic()
    row = {'name': 'prepare-private-node-sqlite', 'passed': False}
    try:
        SQLITE.mkdir(parents=True, exist_ok=False)
        modules = SQLITE / 'node_modules'
        modules.mkdir()
        desktop_paths = ['package.json', 'lib/index.js', 'lib/database.js', 'build/Release/better_sqlite3.node']
        desktop_before = {name: digest(DESKTOP / 'node_modules/better-sqlite3' / name)
                          if (DESKTOP / 'node_modules/better-sqlite3' / name).is_file() else None for name in desktop_paths}
        for package in ('better-sqlite3', 'bindings', 'file-uri-to-path'):
            source = DESKTOP / 'node_modules' / package
            need(source.is_dir(), 'Locked JavaScript dependency missing: ' + package)
            if package == 'better-sqlite3':
                need(read(source / 'package.json')['version'] == '11.10.0', 'SQLite package version differs')
                destination = modules / package
                destination.mkdir()
                shutil.copyfile(source / 'package.json', destination / 'package.json')
                shutil.copytree(source / 'lib', destination / 'lib')
            else:
                shutil.copytree(source, modules / package)
        filename = 'better-sqlite3-v11.10.0-node-v127-' + KEY + '.tar.gz'
        url = 'https://github.com/WiseLibs/better-sqlite3/releases/download/v11.10.0/' + filename
        archive = SQLITE / filename
        request = urllib.request.Request(url, headers={'User-Agent': 'MultiZen-M3-native-validation'})
        with urllib.request.urlopen(request, timeout=30) as response, archive.open('xb') as stream:
            total = 0
            while True:
                need(time.monotonic() - started < 90, 'SQLite preparation deadline exceeded')
                block = response.read(1024 * 1024)
                if not block:
                    break
                total += len(block)
                need(total <= 64 * 1024 * 1024, 'SQLite archive size limit exceeded')
                stream.write(block)
        with tarfile.open(archive, mode='r:gz') as bundle:
            members = bundle.getmembers()
            need(len(members) == 1 and members[0].name == 'build/Release/better_sqlite3.node'
                 and members[0].isfile() and 0 < members[0].size <= 64 * 1024 * 1024, 'Unexpected SQLite archive members')
            content = bundle.extractfile(members[0]).read(members[0].size + 1)
            need(len(content) == members[0].size, 'SQLite archive member length differs')
        binary = modules / 'better-sqlite3/build/Release/better_sqlite3.node'
        binary.parent.mkdir(parents=True)
        with binary.open('xb') as stream:
            stream.write(content)
        probe = SQLITE / 'probe.cjs'
        probe.write_text("""const fs=require('node:fs'),path=require('node:path');
const entry=process.argv[2],output=process.argv[3];
const Database=require(entry);const db=new Database(':memory:');
const answer=db.prepare('SELECT 41 + 1 AS answer').get().answer;db.close();
const result={status:answer===42?'PASS_NODE_SQLITE':'FAIL',answer,node:process.version,abi:process.versions.modules,platformKey:process.platform+'-'+process.arch,packageVersion:require(path.join(path.dirname(entry),'../package.json')).version};
fs.writeFileSync(output,JSON.stringify(result,null,2)+'\\n');console.log(JSON.stringify(result));
if(result.status!=='PASS_NODE_SQLITE')process.exitCode=1;
""", encoding='utf-8')
        write('sqlite-assets.json', {'status': 'PREPARED_NOT_LOADED', 'platformKey': KEY, 'version': '11.10.0',
              'abi': '127', 'url': url, 'archiveSha256': digest(archive), 'binarySha256': digest(binary),
              'packageJsonSha256': digest(modules / 'better-sqlite3/package.json'),
              'desktopDependencySha256': desktop_before,
              'entry': (modules / 'better-sqlite3/lib/index.js').relative_to(ROOT).as_posix(),
              'loader': 'MULTIZEN_TEST_SQLITE_MODULE in vitest.automation.config.ts',
              'desktopDependenciesModified': False,
              'scope': 'Exact official prebuilt release; recorded digest is not an independently published checksum'})
        row['passed'] = True
    except Exception as error:
        row['errorType'] = type(error).__name__
        write('sqlite-prepare-failure.json', row)
    finally:
        row['durationSeconds'] = round(time.monotonic() - started, 3)
        COMMANDS.append(row)
        write('commands.json', COMMANDS)
        print(json.dumps(row), flush=True)
    if not row['passed']:
        return False
    return run('sqlite-load', [NODE, SQLITE / 'probe.cjs', SQLITE / 'node_modules/better-sqlite3/lib/index.js', OUT / 'sqlite-load.json'])


def assertions(report):
    return [case for suite in report['testResults'] for case in suite['assertionResults']]


def test_gate(report, total, skipped, files):
    need(report['success'] is True and report['numFailedTests'] == 0 and report['numFailedTestSuites'] == 0, 'Test failure')
    need(report['numTotalTests'] == total and report['numPassedTests'] == total - len(skipped), 'Missing executed tests')
    need(report['numPendingTests'] == len(skipped) and report.get('numTodoTests', 0) == 0, 'Unexpected skipped/todo cases')
    need(len(report['testResults']) == files, 'Missing test files')
    cases = assertions(report)
    need(len(cases) == total, 'Missing individual assertions')
    skipped_cases = [case for case in cases if case['status'] in ('skipped', 'pending')]
    need(len(skipped_cases) == len(skipped) and {case['fullName'] for case in skipped_cases} == skipped, 'Wrong platform cases skipped')
    need(sum(case['status'] == 'passed' for case in cases) == total - len(skipped), 'Passed assertion count differs')
    need(all(suite['status'] == 'passed' for suite in report['testResults']), 'Incomplete test suite')


def network_report_gate(report, frozen_sources, windows):
    """Strict, independently replayable network gate; does not execute tests or rewrite reports."""
    test_gate(report, NETWORK_TEST_TOTAL, WINDOWS_SKIPS if windows else set(), 14)
    expected_files = {Path(name).name for name in frozen_sources
                      if name.startswith('apps/desktop/tests/network') and name.endswith(('.test.ts', '.test.tsx'))}
    actual_files = [suite['name'].replace('\\', '/').split('/')[-1] for suite in report['testResults']]
    need(len(actual_files) == len(set(actual_files)) and set(actual_files) == expected_files, 'Wrong network test files executed')
    runtime = [suite for suite in report['testResults'] if suite['name'].replace('\\', '/').endswith('/network-xray-runtime.test.ts')]
    need(len(runtime) == 1, 'Runtime integration suite missing or duplicated')
    cases = runtime[0]['assertionResults']
    need(len(NETWORK_RUNTIME_CASES) == 29 and len(cases) == 29
         and {case['fullName'] for case in cases} == NETWORK_RUNTIME_CASES
         and all(case['status'] == 'passed' for case in cases), 'Runtime integration cases missing, duplicated or changed')
    ui = [suite for suite in report['testResults'] if suite['name'].replace('\\', '/').endswith('/network-ui.test.tsx')]
    need(len(ui) == 1, 'Network UI suite missing or duplicated')
    cases = ui[0]['assertionResults']
    need(len(NETWORK_UI_CASES) == 11 and len(cases) == 11
         and {case['fullName'] for case in cases} == NETWORK_UI_CASES
         and all(case['status'] == 'passed' for case in cases), 'Network UI cases missing, duplicated or changed')


def protocol_report_gate(report, candidate, frozen_sources):
    need(report['status'] == 'PASS_M3_NATIVE_PROTOCOLS' and not report.get('failure'), 'Native protocol run did not pass')
    need(report['platformKey'] == KEY and report['node'] == 'v22.23.5' and report['version'] == candidate['version'], 'Protocol runtime identity differs')
    need(report['entryProtocol'] == ('socks5' if WINDOWS else 'http'), 'Protocol endpoint type differs')
    for field in ('manifestSha256', 'coreSha256', 'hostSha256'):
        need(report[field] == candidate[field], 'Protocol report differs from finalized runtime: ' + field)
    need(len(PROTOCOL_CHECKS) == 55 and len(report['requiredChecks']) == 55 and set(report['requiredChecks']) == PROTOCOL_CHECKS,
         'Protocol required case names differ')
    need(len(report['checks']) == 55 and {case['name'] for case in report['checks']} == PROTOCOL_CHECKS
         and all(case['passed'] is True for case in report['checks']), 'Missing, duplicate or failed native protocol case')
    need(report['cleanupErrors'] == [], 'Protocol cleanup errors remain')
    need(report['sourceSha256'] == {key: frozen_sources[path] for key, path in PROTOCOL_SOURCES.items()}, 'Protocol source binding differs')
    need(report['trustBoundary'] == {'tlsFixtureCaOnly': True, 'allowInsecure': False, 'systemCaModified': False,
         'realityUsesUnmodifiedProductionBuilder': True, 'capabilitiesOverridden': False,
         'directlySpawnedCoresAreTestPeersOnly': True}, 'Protocol trust or credential boundary changed')
    peers = report['fixtureProcesses']
    need(len(peers) == 6 and all(peer['role'] == 'test-peer-direct-core' and peer['stopped'] is True
         and peer['credentialInArgvOrEnv'] is False and peer['credentialInOutput'] is False for peer in peers),
         'Direct test peers were not stopped or exposed credentials')
    clients = report['productionProcesses']
    need(len(clients) == 21 and len({client['generation'] for client in clients}) == 21, 'Production client generation coverage differs')
    need(all(client['role'] == 'production-supervised-client' and client['stopped'] is True
         and client['cleanupConfirmed'] is True for client in clients), 'Production owned client cleanup unconfirmed')
    for client in clients:
        endpoint, roles = client['endpoint'], client['roles']
        need(endpoint['type'] == report['entryProtocol'] and endpoint['host'] == '127.0.0.1'
             and type(endpoint['port']) is int and 0 < endpoint['port'] < 65536, 'Production endpoint differs')
        need(roles['core']['pid'] == client['corePid'], 'Production core role differs')
        expected_roles = ['host', 'core', 'guardian'] if KEY.startswith('darwin-') else ['host', 'core']
        if not KEY.startswith('darwin-'):
            need(roles['guardian'] is None, 'Unexpected guardian role')
        for role in expected_roles:
            identity = roles[role]
            need(type(identity['pid']) is int and identity['pid'] > 0 and isinstance(identity['start'], str)
                 and re.fullmatch(r'[1-9][0-9]*', identity['start']) is not None, 'Production actor identity missing')
    boundary = next(case['evidence'] for case in report['checks'] if case['name'] == 'credential_and_cleanup_boundary')
    need(boundary == {'fixturePeersStopped': 6, 'supervisedClientsStopped': 21, 'credentialAbsentFromReport': True}, 'Final cleanup boundary differs')


def validate():
    before = read(OUT / 'environment.json')
    need(native_identity() == before['node'], 'Native identity changed after installation')
    lock = read(ROOT / 'scripts/xray-cross-platform/m0/asset-lock.json')['assets'][KEY]
    core = STAGE / 'upstream' / ('xray.exe' if WINDOWS else 'xray')
    host = STAGE / 'host-build' / ('XrayHost.exe' if WINDOWS else 'xray-host')
    built = run('prepare', [NODE, DESKTOP / 'scripts/prepare-xray.mjs', 'prepare', '--target', KEY,
                            '--stage', STAGE, '--source-commit', os.environ['GITHUB_SHA']])
    copied_report(STAGE / 'prepare-receipt.json', 'prepare-receipt.json')
    if built and not WINDOWS:
        built = run('build-host', [NODE, DESKTOP / 'scripts/build-xray-host.mjs', '--platform', KEY.split('-')[0],
                                  '--arch', KEY.split('-')[1], '--output', host])
        copied_report(STAGE / 'host-build/host-build-receipt.json', 'host-build-receipt.json')
    if built:
        write('candidate.json', {'platformKey': KEY, 'sourceCommit': os.environ['GITHUB_SHA'],
              'coreSha256': digest(core), 'hostSha256': digest(host), 'hostSourceSha256': digest(ROOT / HOST_SOURCE)})
        run('native-runtime', [NODE, M3 / 'runtime/run-native.mjs', '--core', core, '--host', host, '--output', OUT / 'native-runtime.json'])
    protocol_ready = run('prepare-protocol-runtime', [NODE, DESKTOP / 'scripts/prepare-xray.mjs', 'runtime',
        '--target', KEY, '--stage', PROTOCOL_STAGE, '--source-commit', os.environ['GITHUB_SHA']])
    copied_report(PROTOCOL_STAGE / 'prepare-receipt.json', 'protocol-prepare-receipt.json')
    copied_report(PROTOCOL_STAGE / 'host-build/host-build-receipt.json', 'protocol-host-build-receipt.json')
    copied_report(PROTOCOL_DIRECTORY / 'manifest.runtime.json', 'protocol-manifest.runtime.json')
    if protocol_ready:
        runtime_manifest = read(PROTOCOL_DIRECTORY / 'manifest.runtime.json')
        write('protocol-candidate.json', {'platformKey': KEY, 'sourceCommit': os.environ['GITHUB_SHA'],
              'version': runtime_manifest['version'], 'manifestSha256': digest(PROTOCOL_DIRECTORY / 'manifest.runtime.json'),
              'coreSha256': digest(PROTOCOL_DIRECTORY / runtime_manifest['core']['file']),
              'hostSha256': digest(PROTOCOL_DIRECTORY / runtime_manifest['host']['file']),
              'upstreamCoreSha256': digest(PROTOCOL_STAGE / 'upstream' / ('xray.exe' if WINDOWS else 'xray')),
              'unsignedHostSha256': digest(PROTOCOL_STAGE / 'host-build' / ('XrayHost.exe' if WINDOWS else 'xray-host')),
              'hostSourceSha256': digest(ROOT / HOST_SOURCE), 'signingMode': runtime_manifest['signing']['mode']})
        run('native-protocols', [NODE, DESKTOP / 'scripts/test-xray-protocols.mjs', '--runtime-directory', PROTOCOL_DIRECTORY,
                                '--output', OUT / 'native-protocols.json'], timeout=900)
        run('verify-protocol-runtime', [NODE, DESKTOP / 'scripts/prepare-xray.mjs', 'verify', '--target', KEY,
                                        '--directory', PROTOCOL_DIRECTORY])
    run('network-tests', [NODE, DESKTOP / 'scripts/test-network.mjs', 'tests/network', '--pool=threads', '--maxWorkers=2',
        '--reporter=json', '--outputFile.json=' + str(OUT / 'network-tests.json')], cwd=DESKTOP)
    if prepare_sqlite():
        run('automation-network-tests', [NODE, DESKTOP / 'node_modules/vitest/vitest.mjs', 'run', '--config', 'vitest.automation.config.ts',
            'tests/automation-network.test.ts', '--pool=threads', '--maxWorkers=2', '--reporter=json',
            '--outputFile.json=' + str(OUT / 'automation-network-tests.json')], cwd=DESKTOP,
            extra_env={'MULTIZEN_TEST_SQLITE_MODULE': str(SQLITE / 'node_modules/better-sqlite3/lib/index.js')})
    run('desktop-typescript', [NODE, ROOT / 'node_modules/typescript/bin/tsc', '--noEmit', '-p', DESKTOP / 'tsconfig.json'])

    checks = []

    def gate(name, callback):
        try:
            callback()
            checks.append({'name': name, 'passed': True})
        except Exception as error:
            checks.append({'name': name, 'passed': False, 'errorType': type(error).__name__, 'error': str(error)[:600]})

    gate('frozen source unchanged', lambda: need(before['sourceSha256'] == sources(), 'Source changed during validation'))
    gate('checked-out candidate unchanged', lambda: need(subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()
         == before['sourceCommit'] == os.environ['GITHUB_SHA'], 'Checked-out commit changed during validation'))
    gate('exact Yarn version', lambda: need((OUT / 'yarn-version.log').read_text(encoding='utf-8').strip() == '4.5.0', 'Wrong Yarn version'))
    required = {'prepare', 'native-runtime', 'prepare-protocol-runtime', 'native-protocols', 'verify-protocol-runtime',
                'network-tests', 'prepare-private-node-sqlite', 'sqlite-load', 'automation-network-tests', 'desktop-typescript'}
    if not WINDOWS:
        required.add('build-host')
    gate('all required commands executed successfully', lambda: need({row['name'] for row in COMMANDS} == required
         and len(COMMANDS) == len(required) and all(row['passed'] for row in COMMANDS), 'Command failed or was not executed'))

    def candidate_gate():
        candidate, prepared = read(OUT / 'candidate.json'), read(OUT / 'prepare-receipt.json')
        need(candidate['platformKey'] == KEY and candidate['sourceCommit'] == os.environ['GITHUB_SHA'], 'Candidate identity differs')
        need(candidate['coreSha256'] == digest(core) == lock['upstreamExecutableSha256'], 'Official core differs from locked bytes')
        need(candidate['hostSha256'] == digest(host) and candidate['hostSourceSha256'] == before['sourceSha256'][HOST_SOURCE], 'Host source or bytes changed')
        need(prepared['status'] == 'PREPARED' and prepared['target'] == KEY and prepared['sourceCommit'] == os.environ['GITHUB_SHA'], 'Preparation receipt differs')
        need(prepared['sourceManifestSha256'] == before['sourceSha256']['apps/desktop/resources/xray/manifest.json'], 'Source manifest differs')
        need(all(prepared['asset'][field] == lock[field] for field in ('url', 'archiveSha256', 'upstreamExecutableSha256')), 'Official asset lock differs')
        if WINDOWS:
            need(prepared['host']['sha256'] == candidate['hostSha256'] and prepared['host']['sourceSha256'] == candidate['hostSourceSha256'], 'Windows compiled host receipt differs')
        else:
            built = read(OUT / 'host-build-receipt.json')
            need(built['status'] == 'PASS' and built['target'] == KEY and built['hostSha256'] == candidate['hostSha256'], 'POSIX native build receipt differs')
            need(built['sourceFiles']['main.c'] == candidate['hostSourceSha256'], 'POSIX main.c differs')
    gate('official core and genuinely compiled native host', candidate_gate)

    def network_gate():
        network_report_gate(read(OUT / 'network-tests.json'), before['sourceSha256'], WINDOWS)
    gate('complete network and platform cases', network_gate)

    def sqlite_gate():
        assets, loaded = read(OUT / 'sqlite-assets.json'), read(OUT / 'sqlite-load.json')
        need(assets['platformKey'] == KEY and assets['version'] == '11.10.0' and assets['abi'] == '127', 'SQLite candidate identity differs')
        need(assets['binarySha256'] == digest(SQLITE / 'node_modules/better-sqlite3/build/Release/better_sqlite3.node'), 'SQLite binary changed')
        need(assets['archiveSha256'] == digest(SQLITE / ('better-sqlite3-v11.10.0-node-v127-' + KEY + '.tar.gz')), 'SQLite archive changed')
        need(assets['packageJsonSha256'] == digest(SQLITE / 'node_modules/better-sqlite3/package.json'), 'SQLite JavaScript package changed')
        need(loaded == {'status': 'PASS_NODE_SQLITE', 'answer': 42, 'node': 'v22.23.5', 'abi': '127', 'platformKey': KEY, 'packageVersion': '11.10.0'}, 'SQLite did not load in the exact native Node ABI')
        need(assets['desktopDependenciesModified'] is False, 'SQLite replaced application dependencies')
        for name, expected in assets['desktopDependencySha256'].items():
            path = DESKTOP / 'node_modules/better-sqlite3' / name
            need((digest(path) if path.is_file() else None) == expected, 'Desktop SQLite dependency changed')
        automation = read(OUT / 'automation-network-tests.json')
        test_gate(automation, 18, set(), 1)
        need(automation['testResults'][0]['name'].replace('\\', '/').endswith('/automation-network.test.ts'), 'Wrong automation test executed')
    gate('private native Node SQLite and automation routing', sqlite_gate)

    def native_gate():
        report, candidate = read(OUT / 'native-runtime.json'), read(OUT / 'candidate.json')
        need(report['status'] == 'PASS_NATIVE_RUNTIME' and report['platformKey'] == KEY and report['node'] == 'v22.23.5', 'Native runtime status differs')
        need(report['coreSha256'] == candidate['coreSha256'] and report['hostSha256'] == candidate['hostSha256'], 'Runtime used a different candidate')
        need(len(report['checks']) == 6 and {check['name'] for check in report['checks']} == NATIVE_CHECKS
             and all(check['passed'] is True for check in report['checks']), 'Six native runtime cases did not pass')
        for file in ['VlessRuntimeService.ts', 'config.ts', 'XrayProcessAdapter.ts', 'XrayAssetVerifier.ts', 'XrayPlatform.ts', 'XrayReleasePolicy.ts']:
            need(report['sourceSha256'][file] == before['sourceSha256']['apps/desktop/src/main/xray/' + file], 'Runtime source binding differs')
        need(report['harnessSha256'] == before['sourceSha256']['scripts/xray-cross-platform/m3/runtime/run-native.mjs'], 'Native harness differs')
        endpoint = next(check['evidence']['endpoint'] for check in report['checks'] if check['name'].startswith('supervised native enable'))
        need(endpoint['type'] == ('socks5' if WINDOWS else 'http') and endpoint['host'] == '127.0.0.1'
             and isinstance(endpoint['port'], int) and 0 < endpoint['port'] < 65536, 'Actual native endpoint differs')
    gate('real runtime source, endpoint, leases and shutdown', native_gate)

    def protocols_gate():
        candidate = read(OUT / 'protocol-candidate.json')
        manifest = read(PROTOCOL_DIRECTORY / 'manifest.runtime.json')
        prepared = read(OUT / 'protocol-prepare-receipt.json')
        command = read(OUT / 'prepare-protocol-runtime.log')
        need(command['status'] == 'PASS' and command['operation'] == 'runtime'
             and command['result']['status'] == 'VERIFIED_RUNTIME' and command['result']['target'] == KEY, 'Real prepareRuntime did not finalize the candidate')
        need(portable(command['result']['directory']) == portable(str(PROTOCOL_DIRECTORY))
             and portable(command['result']['stage']) == portable(str(PROTOCOL_STAGE)), 'prepareRuntime finalized a different stage')
        need(candidate['platformKey'] == KEY and candidate['sourceCommit'] == os.environ['GITHUB_SHA'], 'Protocol candidate identity differs')
        need(manifest['schemaVersion'] == 2 and manifest['platformKey'] == KEY and manifest['sourceCommit'] == os.environ['GITHUB_SHA'], 'Finalized protocol manifest identity differs')
        need(candidate['version'] == manifest['version'] == read(ROOT / 'apps/desktop/resources/xray/manifest.json')['version'], 'Protocol core version differs')
        need(candidate['manifestSha256'] == digest(PROTOCOL_DIRECTORY / 'manifest.runtime.json'), 'Finalized manifest changed during protocol tests')
        core_name, host_name = ('xray.exe', 'XrayHost.exe') if WINDOWS else ('xray', 'xray-host')
        need(manifest['core']['file'] == core_name and manifest['host']['file'] == host_name, 'Finalized protocol executable names differ')
        need(candidate['coreSha256'] == manifest['core']['sha256'] == digest(PROTOCOL_DIRECTORY / core_name), 'Finalized core bytes differ')
        need(candidate['hostSha256'] == manifest['host']['sha256'] == digest(PROTOCOL_DIRECTORY / host_name), 'Finalized host bytes differ')
        need(candidate['upstreamCoreSha256'] == manifest['core']['upstreamSha256'] == lock['upstreamExecutableSha256']
             == digest(PROTOCOL_STAGE / 'upstream' / core_name), 'Protocol upstream core differs from fixed official input')
        need(manifest['host']['protocolVersion'] == (1 if WINDOWS else 2) and manifest['entryProtocol'] == ('socks5' if WINDOWS else 'http'), 'Protocol asset combination differs')
        need(candidate['signingMode'] == manifest['signing']['mode'] == ('ad-hoc' if KEY.startswith('darwin-') else 'none'), 'Protocol stage signing mode differs')
        if not KEY.startswith('darwin-'):
            need(candidate['coreSha256'] == candidate['upstreamCoreSha256'], 'Unsigned official core bytes changed')
            need(candidate['hostSha256'] == candidate['unsignedHostSha256'], 'Unsigned native host bytes changed')
        need(prepared['status'] == 'PREPARED' and prepared['target'] == KEY and prepared['sourceCommit'] == os.environ['GITHUB_SHA'], 'Protocol prepare receipt differs')
        need(manifest['sourceManifestSha256'] == prepared['sourceManifestSha256'] == before['sourceSha256']['apps/desktop/resources/xray/manifest.json'], 'Protocol source manifest differs')
        need(all(prepared['asset'][field] == lock[field] for field in ('url', 'archiveSha256', 'upstreamExecutableSha256')), 'Protocol official asset lock differs')
        need(candidate['hostSourceSha256'] == before['sourceSha256'][HOST_SOURCE]
             and candidate['unsignedHostSha256'] == digest(PROTOCOL_STAGE / 'host-build' / host_name), 'Protocol native host input changed')
        if WINDOWS:
            need(prepared['host']['sha256'] == candidate['unsignedHostSha256'] and prepared['host']['sourceSha256'] == candidate['hostSourceSha256'], 'Protocol Windows native build differs')
        else:
            host_receipt = read(OUT / 'protocol-host-build-receipt.json')
            need(host_receipt['status'] == 'PASS' and host_receipt['target'] == KEY
                 and host_receipt['hostSha256'] == candidate['unsignedHostSha256']
                 and host_receipt['sourceFiles']['main.c'] == candidate['hostSourceSha256'], 'Protocol POSIX native build differs')
        protocol_report_gate(read(OUT / 'native-protocols.json'), candidate, before['sourceSha256'])
    gate('55 real VLESS protocol cases on the separately finalized runtime', protocols_gate)

    for path in OUT.glob('*.json'):
        write(path.name, read(path))
    result = {'status': 'PASS_M3_NATIVE_RUNTIME' if all(check['passed'] for check in checks) else 'FAIL',
              'platformKey': KEY, 'sourceCommit': os.environ['GITHUB_SHA'], 'runId': os.environ['GITHUB_RUN_ID'],
              'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'], 'checks': checks,
              'scope': 'Native runtime, controlled VLESS payload and routing only; M2 and packaged product gates remain independent',
              'limitations': ['Native harness catalog/encryption provider is a fixture', 'Controlled loopback peers only; no public deployment, packaged Electron or browser acceptance',
                              'macOS protocol stage uses real ad-hoc inner signatures; this is not outer app signing or notarization acceptance']}
    write('gate.json', result)
    print(json.dumps(result), flush=True)
    return 0 if result['status'] == 'PASS_M3_NATIVE_RUNTIME' else 1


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
                   'scope': 'M3 runner failed before completing its gates; inspect scoped command reports'}
        if OUT.is_dir():
            write('runner-failure.json', failure)
        print(json.dumps(failure), flush=True)
        raise SystemExit(1)
