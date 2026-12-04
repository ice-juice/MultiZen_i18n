"""Actual native product and macOS directory installation; never release approval."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import platform
import plistlib
import re
import runpy
import shutil
import signal
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[3]
DESKTOP = ROOT / 'apps/desktop'
M0 = ROOT / 'scripts/xray-cross-platform/m0/platform-acceptance'
M4 = ROOT / 'scripts/xray-cross-platform/m4'
M5 = ROOT / 'scripts/xray-cross-platform/m5'
KEY = os.environ.get('PRODUCT_PLATFORM', '')
PRODUCT_PHASE = os.environ.get('PRODUCT_PHASE', 'm4')
if PRODUCT_PHASE not in ('m4', 'm5'):
    raise ValueError('PRODUCT_PHASE_MUST_BE_M4_OR_M5')
TARGETS = {'darwin-arm64': ('Darwin', 'arm64'), 'darwin-x64': ('Darwin', 'x86_64'), 'win32-x64': ('Windows', 'AMD64'),
           'linux-x64': ('Linux', 'x86_64'), 'linux-arm64': ('Linux', 'aarch64')}
MAC = KEY.startswith('darwin-')
LINUX = KEY.startswith('linux-')
POSIX = MAC or LINUX
NODE = shutil.which('node')
RUN = 'product-ci-' + os.environ.get('GITHUB_RUN_ID', 'local') + '-' + os.environ.get('GITHUB_RUN_ATTEMPT', '1')
TASK = (M5 if PRODUCT_PHASE == 'm5' else M4) / '.runtime' / RUN / KEY
OUTPUT = DESKTOP / 'release/xray-product-ci' / RUN / KEY
OUT = ROOT / 'scripts/xray-cross-platform/evidence' / PRODUCT_PHASE / 'product-ci' / KEY
ELECTRON_MODULE = M0 / '.runtime/ci-electron-33.4.11/node_modules/electron'
SQLITE_MODULE = ELECTRON_MODULE.parent / 'better-sqlite3'
ENGINES = TASK / 'engines'
COMMANDS, PHASES = [], []
# The workflow grants a read-only job token only to browser asset preparation.
# Remove it before any package/application child environment is constructed.
ENGINE_GITHUB_TOKEN = os.environ.pop('XRAY_ENGINE_GITHUB_TOKEN', '')
APP_SOURCES = ['scripts/test-network-app.mjs', 'scripts/fixtures/xray-app-peers.mjs',
               'src/main/xray/VlessRuntimeService.ts', 'src/main/xray/XrayProcessAdapter.ts',
               'src/main/xray/config.ts', 'resources/xray/host-posix/main.c', 'resources/xray/XrayHost.cs', 'src/main/AppNetwork.ts']
COMPONENT_NAMES = {'real_safe_storage_sqlite_and_schema2_runtime', 'streamed_body_retains_original_lease_while_new_requests_switch',
                   'real_chromium_download_redirect_range_and_sha256', 'aborted_body_releases_its_lease',
                   'real_updater_metadata_and_fixed_github_probe_use_xray', 'failed_camoufox_and_file_write_release_all_body_leases',
                   'stopped_selected_instance_fails_closed'}
COMMON_CHECK = 'real VLESS import UI, independent instance enable, dynamic port ownership self-check and credential-free readback'
ORDINARY_NAMES = {
    COMMON_CHECK, 'real Chinese catalog UI creates a proxy; IPC stores authenticated exit without credential readback',
    'real saved-route HTTPS geo test traverses A then authenticated B with remote hostname forwarding',
    'two real environments share one enabled Xray port; active use blocks stop; closing one retains the instance',
    'real CloakBrowser renders a page served only through VLESS A -> authenticated SOCKS5 B',
    'application proxy change preserves the live browser route and separates running/saved geo results',
    'real Camoufox renders through the new route; MCP observes the result and returns credential-free proxy records',
    'closing one browser does not interrupt the other environment proxy bridge',
    'Chromium refuses after A stops; Camoufox refuses after B stops; reachable origin receives zero bypass traffic',
    'zero consumers keep shared instances enabled; full application restart restores enabled intent with fresh generations',
    *[engine + ': HTTP, HTTPS, WS, WSS and loopback targets traverse the chain (isolated certificate trust/exception)' for engine in ('cloakbrowser', 'camoufox')],
    *[engine + ': ' + mode + ' mode renders HTTP, HTTPS, WS and WSS through the expected route' for engine in ('cloakbrowser', 'camoufox') for mode in ('direct', 'profile', 'app', 'xray')],
    *[engine + ': concurrent stop/relaunch leaves the new route ready and usable' for engine in ('cloakbrowser', 'camoufox')],
}
SHARED_NAMES = {COMMON_CHECK,
    *['instance ' + str(index) + ': real ' + engine + ' uses its own exit ' + label for index in (1, 2, 3) for engine, label in [('Chromium', 'ONE'), ('Camoufox', 'TWO')]],
    'three owned Xray ports serve six simultaneous real browser environments; each shared instance reaches two distinct authenticated exits and blocks restart',
    'closing one real environment preserves all five peers; closing all six leaves three enabled instances with zero consumers',
}
SMOKE_NAMES = {'exact packaged schema2 resources verified', 'actual application encrypted storage and local preflight pass', 'normal application close exits successfully'}


def need(value, message):
    if not value:
        raise AssertionError(message)


def digest(path):
    value = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(block)
    return value.hexdigest()


def read(path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def portable(value):
    if isinstance(value, str):
        if ENGINE_GITHUB_TOKEN:
            value = value.replace(ENGINE_GITHUB_TOKEN, '<redacted-ci-token>')
        return value.replace(json.dumps(str(ROOT))[1:-1], '<repo>').replace(str(ROOT), '<repo>').replace(ROOT.as_posix(), '<repo>')
    if isinstance(value, list):
        return [portable(item) for item in value]
    if isinstance(value, dict):
        return {key: portable(item) for key, item in value.items()}
    return value


def write(name, value):
    path = OUT / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(portable(value), indent=2) + '\n', encoding='utf-8')


def sources():
    names = {'.github/workflows/xray-product.yml', 'scripts/xray-cross-platform/m4/run-product-ci.py',
             'scripts/xray-cross-platform/m4/test-runner-environment.py',
             'scripts/xray-cross-platform/m5/linux/test_shared_runner.py',
             'apps/desktop/tests/automation-snapshot-document.test.ts', 'apps/desktop/vitest.automation.config.ts',
             'scripts/xray-cross-platform/m0/platform-acceptance/prepare-ci-runtime.py', 'scripts/xray-cross-platform/m0/asset-lock.json',
             'package.json', 'yarn.lock', '.yarnrc.yml', 'tsconfig.base.json', 'apps/desktop/package.json',
             'apps/desktop/electron-builder.yml', 'apps/desktop/electron.vite.config.ts'}
    directories = [DESKTOP / 'src', DESKTOP / 'scripts', DESKTOP / 'resources', DESKTOP / 'packaging', DESKTOP / 'tests/fixtures', ROOT / 'packages', M4 / 'product', M4 / 'installation']
    if PRODUCT_PHASE == 'm5':
        names.update({'.github/workflows/xray-linux-product.yml', '.github/workflows/xray-linux-environment.yml',
                      '.github/workflows/xray-m0.yml'})
        directories.append(M5)
        # Freeze pre-session preparation and all shared Linux/D verifier code.
        # Only fixed contract JSON is source; generated reports are never inputs.
        compatibility = ROOT / 'scripts/xray-cross-platform/m6/compatibility'
        for folder in (compatibility, *(compatibility / name for name in ('linux', 'disabled-linux', 'disabled', 'posix'))):
            names.update(path.relative_to(ROOT).as_posix() for path in folder.iterdir()
                         if path.is_file() and path.suffix in ('.py', '.mjs', '.cjs', '.c', '.h', '.ps1'))
        names.update((compatibility / name).relative_to(ROOT).as_posix() for name in
                     ('contract.json', 'roundtrip-contract.json', 'windows-path-model.json',
                      'linux/roundtrip-contract.json', 'disabled/contract.json', 'disabled-linux/contract.json'))
        names.update('scripts/xray-cross-platform/m0/platform-acceptance/' + name for name in
                     ('configure-linux-sandbox.py', 'run-safe-storage.py', 'safe-storage.cjs'))
    for directory in directories:
        for path in directory.rglob('*'):
            if (path.is_file() and not any(part in ('node_modules', '.runtime', 'dist', 'evidence') for part in path.relative_to(directory).parts)
                and path.suffix in ('.ts', '.tsx', '.mts', '.mjs', '.cjs', '.js', '.jsx', '.json', '.c', '.cs', '.h', '.py', '.sh', '.nsh', '.nsi', '.css', '.html', '.pem', '.yml', '.yaml', '.txt', '.svg')):
                names.add(path.relative_to(ROOT).as_posix())
    need(all('apps/desktop/' + name in names for name in APP_SOURCES), 'Required product/host source missing from snapshot')
    return {name: digest(ROOT / name) for name in sorted(names)}


def identity():
    need(KEY in TARGETS and NODE, 'Unsupported native product target')
    need(PRODUCT_PHASE in ('m4', 'm5') and (PRODUCT_PHASE == 'm5') == LINUX, 'Explicit native product phase/target mismatch')
    system, machine = TARGETS[KEY]
    need(platform.system() == system and platform.machine() == machine and os.environ.get('PRODUCT_MACHINE') == machine, 'Native OS/CPU differs')
    need(os.environ.get('RUNNER_ARCH') == ('ARM64' if KEY.endswith('-arm64') else 'X64'), 'Native runner architecture differs')
    value = json.loads(subprocess.check_output([NODE, '-p', 'JSON.stringify({version:process.version,platform:process.platform,arch:process.arch,abi:process.versions.modules})']))
    need(value == {'version': 'v22.23.5', 'platform': KEY.split('-')[0], 'arch': KEY.split('-')[1], 'abi': '127'}, 'Build Node identity differs')
    return value


def record():
    need(KEY in TARGETS, 'Unsupported target')
    OUT.mkdir(parents=True, exist_ok=False)
    node = identity()
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()
    need(commit == os.environ['GITHUB_SHA'] and read(ROOT / 'package.json')['packageManager'] == 'yarn@4.5.0', 'Checkout or toolchain differs')
    write('environment.json', {'status': 'PASS_NATIVE_IDENTITY', 'platformKey': KEY, 'node': node,
          'system': platform.system(), 'machine': platform.machine(), 'osRelease': platform.release(),
          'sourceCommit': commit, 'runId': os.environ['GITHUB_RUN_ID'], 'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'],
          'sourceSha256': sources(), 'scope': 'Linux unpacked product and sequential mounted AppImage smoke; full AppImage and release acceptance remain separate' if LINUX else 'Native product and isolated macOS DMG/ZIP or Windows NSIS installation; no release or full M4 completion'})


def linux_lifecycle_module():
    name = 'xray_m5_linux_lifecycle'
    if name not in sys.modules:
        spec = importlib.util.spec_from_file_location(name, M5 / 'linux/lifecycle.py')
        module = importlib.util.module_from_spec(spec); sys.modules[name] = module; spec.loader.exec_module(module)
    return sys.modules[name]


def run(name, argv, timeout=300):
    started, log = time.monotonic(), OUT / (name + '.log')
    row = {'name': name, 'passed': False}
    env = dict(os.environ)
    # Provider metadata must remain in the package, but publishing credentials
    # must never reach normal builds or product children. Only the separately
    # scoped browser-download token is restored for its dedicated phase below.
    for key in list(env):
        if key.casefold() in {'gh_token', 'github_token', 'gh_enterprise_token', 'node_auth_token', 'npm_token',
                             'actions_runtime_token', 'actions_id_token_request_token', 'xray_engine_github_token'}:
            env.pop(key)
    for key in ('ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_OPTIONS', 'MULTIZEN_XRAY_PREPARED_DIRECTORY'):
        env.pop(key, None)
    if name == 'prepare-fresh-engines' and ENGINE_GITHUB_TOKEN:
        need(os.environ.get('GITHUB_ACTIONS') == 'true' and os.environ.get('GITHUB_SERVER_URL') == 'https://github.com', 'CI-only engine token outside GitHub Actions')
        env['XRAY_ENGINE_GITHUB_TOKEN'] = ENGINE_GITHUB_TOKEN
    need(env.get('NODE_TLS_REJECT_UNAUTHORIZED') != '0', 'TLS rejection cannot be disabled')
    try:
        with log.open('wb') as stream:
            flags = subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP if os.name == 'nt' else 0
            child = subprocess.Popen([str(item) for item in argv], cwd=ROOT, env=env, stdout=stream, stderr=subprocess.STDOUT,
                                     creationflags=flags, start_new_session=os.name != 'nt')
            try:
                code = child.wait(timeout=timeout)
                row.update(exitCode=code, passed=code == 0)
            except subprocess.TimeoutExpired:
                row.update(timedOut=True, ownedTreeTerminationRequested=True)
                if os.name == 'nt':
                    subprocess.run(['taskkill', '/PID', str(child.pid), '/T', '/F'], capture_output=True, timeout=15, check=False)
                else:
                    os.killpg(child.pid, signal.SIGKILL)
                child.wait(timeout=15)
    except Exception as error:
        row['errorType'] = type(error).__name__
    finally:
        if log.exists():
            data = log.read_bytes(); row['logTruncated'] = len(data) > 2_000_000
            log.write_text(portable(data[-2_000_000:].decode('utf-8', errors='replace')), encoding='utf-8')
        row['durationSeconds'] = round(time.monotonic() - started, 3)
        COMMANDS.append(row); write('commands.json', COMMANDS); print(json.dumps(row), flush=True)
    return row['passed']


def owned(value, allowed=ROOT):
    need(isinstance(value, str) and value and '\\' not in value and ':' not in value, 'Expected portable owned path')
    path = PurePosixPath(value)
    need(not path.is_absolute() and '..' not in path.parts, 'Path escapes project')
    actual = (ROOT / value).resolve(strict=True)
    need(actual.is_relative_to(allowed.resolve()) and actual != allowed.resolve(), 'Path escapes owned scope')
    return actual


def peers_stopped(peers, count):
    need(len(peers) == count and all(peer['role'] == 'test-peer-direct-core' and peer['stopped'] is True
         and peer['credentialInArgvOrEnv'] is False and peer['credentialInOutput'] is False for peer in peers), 'Test peer cleanup/credential boundary failed')


def cleanup_gate(value, minimum, ports=False):
    need(value['confirmed'] is True and len(value['roles']) >= minimum, 'Owned cleanup confirmation missing')
    for role in value['roles']:
        need(type(role['pid']) is int and role['pid'] > 1 and isinstance(role['start'], str)
             and re.fullmatch(r'[1-9][0-9]*', role['start']), 'Saved actor identity missing')
        need(role['observation']['pid'] == role['pid'] and role['observation']['status'] in ('missing', 'different', 'same-stopped'), 'Owned actor still running or unknown')
        if ports:
            need(type(role['port']) is int and 0 < role['port'] < 65536 and role['portBindable'] is True, 'Owned port not released')


def page_error_gate(report):
    need(report['pageErrors'] == [], 'Runtime page errors occurred')
    for error in report['teardownPageErrors']:
        need(error['phase'] in ('restart', 'final') and isinstance(error['at'], str)
             and re.fullmatch(r"Error invoking remote method '[^']+': Error: Application is shutting down", error['message']), 'Non-teardown error was suppressed')


def browser_gate(report, shared):
    browsers, cleanup = report['browserProcesses'], report['browserCleanup']
    need(len(browsers) >= (6 if shared else 2) and {item['engine'] for item in browsers} == {'cloakbrowser', 'camoufox'}, 'Both real browser main identities were not captured')
    identities = {(item['pid'], item['start']) for item in browsers}
    need(len(identities) == len(browsers) and all(item['kind'] == 'browser-main' for item in browsers), 'Browser identity records are duplicated or ambiguous')
    parent_identities = {(item['pid'], item['start']) for item in report['applicationActors'] if item['kind'] == 'product-main'}
    observer = report['browserIdentity']
    need(observer['engine'] == 'camoufox' and re.fullmatch('[0-9a-f]{64}', observer['binarySha256']), 'Firefox executable identity missing')
    if KEY == 'win32-x64':
        need(observer['nativeObserver'] is None, 'Windows should use native parent-filtered process observation')
    else:
        native = observer['nativeObserver']
        need(native['flags'] == ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror'] and native['compilerVersion']
             and re.fullmatch('[0-9a-f]{64}', native['sha256']), 'Native process observer build not bound')
    for item in browsers:
        if item['engine'] == 'camoufox':
            need(item['ipcPid'] == 0 and item['identitySource'] == 'os-direct-child'
                 and (item['parentPid'], item['parentStart']) in parent_identities
                 and item['binarySha256'] == observer['binarySha256'] and item['receiptPath'] == observer['receiptPath'],
                 'Firefox unknown IPC PID was not independently resolved')
    cleanup_gate(cleanup, len(browsers))
    need(cleanup['descendantsIndividuallyInspected'] is False
         and {(item['pid'], item['start']) for item in cleanup['roles']} == identities, 'Browser main cleanup scope differs')
    originals = {(item['pid'], item['start']): item for item in browsers}
    for role in cleanup['roles']:
        original = originals[(role['pid'], role['start'])]
        need(role['profileId'] == original['profileId'] and role['engine'] == original['engine'] and role['port'] == original['controlPort'], 'Browser cleanup identity or endpoint differs')
        if original['controlPort'] is not None:
            need(type(original['controlPort']) is int and 0 < original['controlPort'] < 65536 and role['portBindable'] is True, 'Published browser control port remains occupied')
    readiness = report['domReadiness']
    need(bool(readiness) and all(item['ready'] is True and item['attempts'] >= 1 and item['last']['extractError'] is False
         and item['last']['textLength'] > 0 for item in readiness), 'Actual browser body readiness was not established')
    if shared:
        need(len({item['profileId'] for item in browsers}) == 6, 'Shared matrix did not launch six real profiles')
        for profile in {item['profileId'] for item in browsers}:
            observed = [item['expected'] for item in readiness if item['profileId'] == profile]
            need(any(value.startswith('EXIT_') for value in observed) and any(value.startswith('WS_') for value in observed), 'Shared profile lacks real HTTP/WS body evidence')


LINUX_FORBIDDEN_ELECTRON_SWITCHES = {'no-sandbox', 'disable-setuid-sandbox', 'disable-seccomp-filter-sandbox',
    'disable-namespace-sandbox', 'disable-gpu-sandbox', 'no-zygote-sandbox'}


def linux_launch_gate(record, actors, executable, launch_entry=None):
    """Require both original spawn-vector and independent runtime switch proof."""
    mains = [actor for actor in actors if actor['kind'] == 'product-main']
    need(len(mains) == 1 and record['schemaVersion'] == 1 and record['status'] == 'PASS_LINUX_ELECTRON_LAUNCH', 'Linux launch evidence missing')
    actor, spawn, command = record['actor'], record['spawn'], record['commandLine']
    need(all(actor[name] == mains[0][name] for name in ('kind', 'pid', 'start'))
         and type(actor['pid']) is int and actor['pid'] > 1 and re.fullmatch('[1-9][0-9]*', actor['start']), 'Linux launch saved actor differs')
    args = spawn['args']
    need(spawn['source'] == 'ChildProcess.spawnargs' and spawn['status'] == 'OBSERVED' and spawn['complete'] is True
         and spawn['pid'] == actor['pid'] and isinstance(args, list) and 3 <= len(args) <= 256
         and all(isinstance(arg, str) and len(arg) <= 8192 and '\0' not in arg for arg in args), 'Linux original spawn arguments unobserved')
    encoded = json.dumps(args, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    need(len(encoded) <= 65536 and hashlib.sha256(encoded).hexdigest() == spawn['sha256']
         and re.fullmatch('[a-f0-9]{64}', spawn['originalSha256']) and type(spawn['originalBytes']) is int
         and 0 < spawn['originalBytes'] <= 65536, 'Linux spawn evidence digest or bounds differ')
    expected = '<repo>/' + executable
    flags = {arg.split('=', 1)[0].lstrip('-') for arg in args[1:]}
    entry = expected if launch_entry is None else '<repo>/' + launch_entry
    need(args[0] == entry and {'inspect', 'remote-debugging-port'} <= flags
         and not (flags & LINUX_FORBIDDEN_ELECTRON_SWITCHES), 'Linux spawn executable differs or sandbox was disabled')
    need(command['source'] == 'Electron.app.commandLine.hasSwitch' and command['status'] == 'OBSERVED'
         and command['platform'] == 'linux' and command['pid'] == actor['pid'] and command['executable'] == expected
         and type(command['timeoutMs']) is int and 1 <= command['timeoutMs'] <= 10000
         and set(command['switches']) == LINUX_FORBIDDEN_ELECTRON_SWITCHES
         and all(value is False for value in command['switches'].values()), 'Linux independent Electron CommandLine unobserved or disabled')


def app_report_gate(report, candidate, frozen, engine_receipt, shared=False, executable=None, mounted=None):
    expected = SHARED_NAMES if shared else ORDINARY_NAMES
    need(report['result'] == 'PASS' and report['platformKey'] == KEY and report['packaged'] is True, 'Actual product matrix did not pass')
    need(executable is not None and report['applicationExecutable'] == executable.relative_to(ROOT).as_posix(), 'Actual product execution path differs')
    need(len(report['checks']) == (9 if shared else 22) and set(report['checks']) == expected, 'Product matrix cases missing or duplicated')
    page_error_gate(report)
    need(report['cleanupErrors'] == [] and not report.get('error'), 'Runtime cleanup error')
    for field in ('platformKey', 'executableSha256', 'appAsarSha256', 'runtimeManifestSha256', 'coreSha256', 'hostSha256', 'runtimeVersion', 'entryProtocol', 'hostProtocolVersion'):
        need(report['candidate'][field] == candidate[field], 'Product candidate binding differs: ' + field)
    expected_sources = {name: frozen['apps/desktop/' + name] for name in APP_SOURCES}
    expected_sources['productHarnessSupport'] = frozen['scripts/xray-cross-platform/m4/product/support.mjs']
    expected_sources['browserIdentity'] = frozen['scripts/xray-cross-platform/m4/product/browser-identity.mjs']
    expected_sources['processObserver'] = frozen['scripts/xray-cross-platform/m4/product/process-observer.c']
    expected_sources['failClosedOracle'] = frozen['scripts/xray-cross-platform/m4/product/fail-closed-oracle.mjs']
    expected_sources['snapshotRegistry'] = frozen['packages/browser-automation/src/execution/SnapshotRegistry.ts']
    expected_sources['snapshotTypes'] = frozen['packages/browser-automation/src/execution/types.ts']
    if mounted is not None:
        need(LINUX and report['mountedSession'] == mounted and mounted['suite'] == ('shared' if shared else 'product')
             and mounted['executable'] == report['applicationExecutable'], 'EXACT_MOUNTED_MATRIX_SESSION_REQUIRED')
        expected_sources['mountedMatrixSession'] = frozen['scripts/xray-cross-platform/m5/installation/matrix-session.mjs']
    need(report['sourceSha256'] == expected_sources, 'Product harness source binding differs')
    if LINUX:
        launches = report['linuxLaunches']
        need(len(launches) == (1 if shared else 2), 'Every actual Linux matrix launch needs independent evidence')
        launch_entry = mounted['appRun'] if mounted is not None else None
        linux_launch_gate(launches[0], report['applicationActors'], report['applicationExecutable'], launch_entry)
        if not shared:
            linux_launch_gate(launches[1], report['restartedApplicationActors'], report['applicationExecutable'], launch_entry)
            need((launches[0]['actor']['pid'], launches[0]['actor']['start']) !=
                 (launches[1]['actor']['pid'], launches[1]['actor']['start']), 'Linux restart reused launch evidence')
    need(report['isolation'] == {'userDataVerified': True, 'sessionDataVerified': True, 'userProfilesReused': False}, 'Product data isolation not verified')
    engines = report['engines']
    need(engines['sourceReceiptSha256'] == candidate['engineReceiptSha256'] and engines['verifiedEntries'] == len(engine_receipt['files'])
         and engines['verification'] == 'owned-file-inventory-sha256' and engines['provenance'] == engine_receipt['provenance'], 'Engine candidate differs')
    peers_stopped(report['fixtureProcesses'], 3 if shared else 2)
    firefox_entry = [item for item in engine_receipt['files'] if item['path'] == report['browserIdentity']['receiptPath']]
    need(len(firefox_entry) == 1 and firefox_entry[0]['type'] == 'file'
         and firefox_entry[0]['sha256'] == report['browserIdentity']['binarySha256'], 'Observed Firefox binary differs from fresh engine inventory')
    browser_gate(report, shared)
    cleanup_gate(report['applicationCleanup'], 1)
    cleanup_gate(report['productCleanup'], 3 if shared else 2, ports=True)
    need(any(role['kind'] == 'product-main' for role in report['applicationCleanup']['roles']), 'Actual main process cleanup not observed')
    if shared:
        states = report['sharedInstances']
        need(len(states) == 3 and len({state['port'] for state in states}) == 3 and len({state['pid'] for state in states}) == 3
             and all(state['environmentCount'] == 2 for state in states), 'Three-instance six-browser evidence incomplete')
    else:
        cleanup_gate(report['restartApplicationCleanup'], 1); cleanup_gate(report['restartCleanup'], 2, ports=True)
        fault = report['failClosed']
        need(fault['reachableOriginConfirmed'] is True and fault['baselineHits'] == 1 and len(fault['observations']) == 2
             and {item['engine'] for item in fault['observations']} == {'cloakbrowser', 'camoufox'}, 'Fail-closed counter/engine control incomplete')
        for item in fault['observations']:
            fail_closed_observation_gate(item)


def fail_closed_observation_gate(item):
    need(item['confirmed'] is True and item['profileClosed'] is True and item['originHitsAfterClose'] == 0,
         'Fault bypass, missing refusal or unconfirmed profile close')
    attempts = item['attempts']
    need(attempts and all(attempt['originHitsAtObservation'] == 0 for attempt in attempts), 'Fault observation traffic or missing history')
    last = attempts[-1]
    need(last['confirmed'] is True and last['reason'] == item['reason'] == 'POSITIVE_REFUSAL_EVIDENCE'
         and last['snapshot'] == item['snapshot'], 'Final refusal observation differs')
    need(last['knownTransportError'] is True or last['snapshot']['explicitNetworkError'] is True
         or last['snapshot']['firefoxErrorDocument'] is True, 'Missing positive network failure evidence')


def component_gate(report, candidate, frozen, private):
    need(report['status'] == 'PASS_ELECTRON_XRAY_COMPONENT' and report['platformKey'] == KEY and report['fixture'] == 'xray-network-electron.ts'
         and report['exit']['code'] == 0 and report['ownedActorsStopped'] is True and report['cleanupErrors'] == [], 'Private Electron component did not cleanly pass')
    need(report['electronSha256'] == private['electronSha256'] and report['sqliteNativeSha256'] == private['sqliteSha256'] and report['sqliteVersion'] == '11.10.0', 'Private Electron/SQLite binding differs')
    expected_sources = {'wrapper': 'apps/desktop/scripts/test-network-store-electron.mjs', 'fixture': 'apps/desktop/scripts/fixtures/xray-network-electron.ts',
                        'runtime': 'apps/desktop/src/main/xray/VlessRuntimeService.ts', 'appNetwork': 'apps/desktop/src/main/AppNetwork.ts'}
    need(report['sourceSha256'] == {key: frozen[path] for key, path in expected_sources.items()}, 'Component source binding differs')
    runtime = report['runtime']
    need(runtime == {'manifestSha256': candidate['runtimeManifestSha256'], 'coreSha256': candidate['coreSha256'], 'hostSha256': candidate['hostSha256'],
         'entryProtocol': candidate['entryProtocol'], 'version': candidate['runtimeVersion']}, 'Component used another Xray package')
    component = report['component']
    need(component['result'] == 'PASS' and component['platformKey'] == KEY and component['electron'] == '33.4.11'
         and len(component['checks']) == 7 and {check['name'] for check in component['checks']} == COMPONENT_NAMES
         and all(check['passed'] is True for check in component['checks']) and component['cleanupErrors'] == [], 'Component cases incomplete')
    need(component['safeStorage']['available'] is True and component['safeStorage']['roundTrip'] is True
         and component['safeStorage']['backend'] != 'basic_text', 'Real protected storage unavailable')
    need(component['sqlite']['nativeAbi'] is True and component['sqlite']['queryPassed'] is True and component['sqlite']['electronAbi'] == '130', 'Actual Electron SQLite ABI/query missing')
    peers_stopped(component['fixtureProcesses'], 2)
    clients = component['productionProcesses']
    need(len(clients) == 2 and all(client['stopped'] is True and client['cleanupConfirmed'] is True for client in clients), 'Component owned clients remain')
    need(component['updater']['downloadAttempted'] is False and component['updater']['installationAttempted'] is False, 'Component attempted update installation')


def hashes(files):
    return {name: digest(path) for name, path in files.items()}


def locate_product():
    summaries = []
    for line in (OUT / 'build-product.log').read_text(encoding='utf-8').splitlines():
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if isinstance(value, dict) and value.get('status') == 'PASS_PACKAGE_RESOURCES':
            summaries.append(value)
    need(len(summaries) == 1 and summaries[0]['target'] == KEY and summaries[0]['publish'] == 'never', 'No unique verified product package receipt')
    summary = summaries[0]
    receipt_path = owned(summary['receipt'], DESKTOP / 'release/xray-staging')
    receipt = read(receipt_path)
    resources = owned(receipt['resourceDirectory'], OUTPUT)
    manifest = read(resources / 'manifest.runtime.json')
    if MAC:
        app = resources.parents[2]
        metadata = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
        name = metadata['CFBundleExecutable']
        need(isinstance(name, str) and name and '/' not in name and '\\' not in name and name not in ('.', '..'), 'Invalid product executable')
        executable = app / 'Contents/MacOS' / name
    elif LINUX:
        # Use the same locked app-builder-lib filename rule as LinuxPackager.
        name = subprocess.check_output([NODE, '-e',
            "const fs=require('fs');const {sanitizeFileName}=require('app-builder-lib/out/util/filename');process.stdout.write(sanitizeFileName(JSON.parse(fs.readFileSync('package.json','utf8')).name).toLowerCase())"], cwd=DESKTOP, text=True, timeout=10)
        need(re.fullmatch(r'[A-Za-z0-9@._-]+', name), 'Invalid Linux product executable')
        executable = resources.parent.parent / name
    else:
        name = read(DESKTOP / 'package.json')['productName']
        need(re.fullmatch(r'[A-Za-z0-9 ._-]+', name), 'Invalid product name')
        executable = resources.parent.parent / (name + '.exe')
    core_name, host_name = ('xray', 'xray-host') if POSIX else ('xray.exe', 'XrayHost.exe')
    files = {'executableSha256': executable, 'appAsarSha256': resources.parent / 'app.asar',
             'runtimeManifestSha256': resources / 'manifest.runtime.json', 'coreSha256': resources / core_name,
             'hostSha256': resources / host_name,
             'packagedSqliteSha256': resources.parent / 'app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node',
             'updaterConfigSha256': resources.parent / 'app-update.yml'}
    need(all(path.is_file() and not path.is_symlink() for path in files.values()), 'A required product file is missing or redirected')
    candidate = {**hashes(files), 'platformKey': KEY, 'sourceCommit': os.environ['GITHUB_SHA'],
                 'runtimeVersion': manifest['version'], 'entryProtocol': manifest['entryProtocol'],
                 'hostProtocolVersion': manifest['host']['protocolVersion'], 'executable': executable.relative_to(ROOT).as_posix(),
                 'resourceDirectory': resources.relative_to(ROOT).as_posix(), 'packageReceipt': summary['receipt'],
                 'scope': 'Exact unpacked application; no installer, upgrade, rollback or minimum-OS acceptance'}
    updater = json.loads(subprocess.check_output([NODE, M4 / 'installation/windows/updater-config.mjs', files['updaterConfigSha256']],
                        cwd=ROOT, timeout=30, text=True))
    need(updater['sha256'] == candidate['updaterConfigSha256'], 'Original package updater configuration differs')
    write('package/updater-config.json', updater)
    (OUT / 'package').mkdir(parents=True, exist_ok=True)
    (OUT / 'package/app-update.yml').write_bytes(files['updaterConfigSha256'].read_bytes())
    if not POSIX:
        version = read(DESKTOP / 'package.json')['version']
        installer = OUTPUT / ('MultiZen-' + version + '-windows-x64-setup.exe')
        need(installer.is_file() and not installer.is_symlink() and list(OUTPUT.glob('*.exe')) == [installer], 'One normal-build NSIS required')
        candidate['nsisInstaller'] = {'path': installer.relative_to(ROOT).as_posix(), 'sha256': digest(installer),
            'bytes': installer.stat().st_size, 'config': (TASK / 'builder.json').relative_to(ROOT).as_posix(),
            'configSha256': digest(TASK / 'builder.json'), 'publish': 'never'}
    write('candidate.json', candidate)
    stage = receipt_path.parent
    for path in [receipt_path, stage / 'prepare-receipt.json', stage / 'source-manifest.json', stage / 'host-build/host-build-receipt.json',
                 stage.parent / 'entry-receipt.json', stage.parent / 'native-rebuild.json', stage.parent / 'workspace-native-guard.json',
                 stage.parent / 'workspace-native-before.json', stage.parent / 'workspace-native-after.json', resources / 'manifest.runtime.json']:
        if path.is_file():
            write('package/' + path.name, read(path))
    return candidate, files, stage, resources


def package_gate(candidate, files, stage, resources, frozen):
    need(hashes(files) == {name: candidate[name] for name in files}, 'Product files changed after packaging')
    updater = read(OUT / 'package/updater-config.json')
    need(updater['status'] == 'PASS_PACKAGED_UPDATER_CONFIGURATION' and updater['automaticUpdateExecuted'] is False
         and updater['sha256'] == candidate['updaterConfigSha256'] == digest(OUT / 'package/app-update.yml')
         and (OUT / 'package/app-update.yml').read_bytes() == files['updaterConfigSha256'].read_bytes(), 'Original updater configuration evidence changed')
    manifest, package, prepare = read(resources / 'manifest.runtime.json'), read(stage / 'package-receipt.json'), read(stage / 'prepare-receipt.json')
    lock = read(ROOT / 'scripts/xray-cross-platform/m0/asset-lock.json')['assets'][KEY]
    need(manifest['schemaVersion'] == 2 and manifest['platformKey'] == KEY and package['runtime'] == manifest, 'Final product manifest differs')
    need(manifest['sourceCommit'] == package['sourceCommit'] == prepare['sourceCommit'] == candidate['sourceCommit'] == os.environ['GITHUB_SHA'], 'Package source commit differs')
    need(package['status'] == 'VERIFIED_PACKAGE_RESOURCES' and prepare['status'] == 'PREPARED' and prepare['target'] == KEY, 'Product packaging did not complete')
    core_name, host_name = ('xray', 'xray-host') if POSIX else ('xray.exe', 'XrayHost.exe')
    need({path.name for path in resources.iterdir()} == {core_name, host_name, 'manifest.runtime.json', 'LICENSE', 'NOTICE.txt'}, 'Xray package file whitelist differs')
    need(manifest['core']['sha256'] == candidate['coreSha256'] and manifest['host']['sha256'] == candidate['hostSha256'], 'Final Xray digest differs')
    need(manifest['core']['upstreamSha256'] == lock['upstreamExecutableSha256'] == digest(stage / 'upstream' / core_name), 'Official core input differs')
    need(manifest['host']['protocolVersion'] == (2 if POSIX else 1) and manifest['entryProtocol'] == ('http' if POSIX else 'socks5'), 'Product entry protocol differs')
    need(manifest['signing']['mode'] == ('ad-hoc' if MAC else 'none'), 'Product signing mode differs')
    need(manifest['sourceManifestSha256'] == prepare['sourceManifestSha256'] == frozen['apps/desktop/resources/xray/manifest.json'], 'Pinned manifest source differs')
    need(all(prepare['asset'][field] == lock[field] for field in ('url', 'archiveSha256', 'upstreamExecutableSha256')), 'Pinned asset receipt differs')
    if POSIX:
        build = read(stage / 'host-build/host-build-receipt.json')
        need(build['status'] == 'PASS' and build['target'] == KEY and build['sourceFiles']['main.c'] == frozen['apps/desktop/resources/xray/host-posix/main.c']
             and build['hostSha256'] == digest(stage / 'host-build/xray-host'), 'POSIX native host source/build differs')
        if MAC:
            compiler = {'version': build['compiler'], 'sdk': build['sdk'], 'minimumMacOS': build['minimumMacOS']}
        else:
            need(build['linkage'] in ('static', 'dynamic') and build['sdk'] is None and build['minimumMacOS'] is None,
                 'Linux host linkage/SDK evidence differs')
            need(candidate['coreSha256'] == lock['upstreamExecutableSha256'] and candidate['hostSha256'] == build['hostSha256'], 'Linux native host/core bytes differ')
            compiler = {'version': build['compiler'], 'linkage': build['linkage'], 'dependencies': build['dependencies']}
    else:
        need(prepare['host']['sourceSha256'] == frozen['apps/desktop/resources/xray/XrayHost.cs']
             and prepare['host']['sha256'] == candidate['hostSha256'] == digest(stage / 'host-build/XrayHost.exe')
             and candidate['coreSha256'] == lock['upstreamExecutableSha256'], 'Windows native bytes/source differs')
        csc = Path(os.environ['WINDIR']) / 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
        description = subprocess.check_output([str(csc), '/help'], stderr=subprocess.STDOUT, timeout=10).decode('utf-8', errors='replace').splitlines()
        compiler = {'path': 'Microsoft.NET/Framework64/v4.0.30319/csc.exe', 'sha256': digest(csc), 'versionHeader': description[:2]}
    entry, rebuild, guard = read(stage.parent / 'entry-receipt.json'), read(stage.parent / 'native-rebuild.json'), read(stage.parent / 'workspace-native-guard.json')
    need(entry['status'] == 'PASS_PACKAGE_ENTRY' and entry['target'] == KEY and entry['publish'] == 'never'
         and entry['nativeRebuild'] == 'native-rebuild.json' and entry['workspaceNativeGuard'] == 'workspace-native-guard.json', 'Controlled product entry/rebuild missing')
    app = owned(entry['isolatedApp'], stage.parent)
    need(app == stage.parent / 'app' and rebuild['buildPath'] == rebuild['projectRootPath'] == entry['isolatedApp'], 'Native rebuild escaped isolated app')
    need(rebuild['status'] == 'PASS_ISOLATED_ELECTRON_REBUILD' and rebuild['target'] == KEY and rebuild['electronVersion'] == '33.4.11', 'Stage native rebuild failed')
    need(rebuild['rebuilderVersion'] == read(DESKTOP / 'node_modules/@electron/rebuild/package.json')['version'], 'Native rebuild tool version differs')
    need(any(module['name'] == 'better-sqlite3' and module['version'] == '11.10.0' for module in rebuild['modules']), 'Expected SQLite version was not rebuilt')
    need(set(rebuild['onlyModules']) == {module['onlyName'] for module in rebuild['modules']}, 'Rebuild module scope differs')
    need(any(item['file'].endswith('better-sqlite3/build/Release/better_sqlite3.node') for item in rebuild['nativeFiles']), 'SQLite native rebuild output missing')
    for item in rebuild['nativeFiles']:
        need(digest(owned((PurePosixPath(entry['isolatedApp']) / item['file']).as_posix(), app)) == item['sha256'], 'Isolated native rebuild output changed')
    need(guard['status'] == 'PASS_NATIVE_WORKSPACE_GUARD' and guard['changed'] == [] and guard['beforeCount'] == guard['afterCount'] == entry['workspaceNativeFilesCompared'], 'Production native module guard failed')
    need(read(stage.parent / 'workspace-native-before.json') == read(stage.parent / 'workspace-native-after.json'), 'Workspace native snapshots differ')
    write('package/native-inputs.json', {'upstreamCoreSha256': digest(stage / 'upstream' / core_name), 'unsignedHostSha256': digest(stage / 'host-build' / host_name),
          'finalCoreSha256': candidate['coreSha256'], 'finalHostSha256': candidate['hostSha256'], 'packagedSqliteSha256': candidate['packagedSqliteSha256'],
          'rebuilderVersion': rebuild['rebuilderVersion'], 'electron': '33.4.11', 'scope': 'Native stage output and final signed package bytes are distinct'})
    write('toolchain.json', {'buildNode': '22.23.5', 'yarn': '4.5.0', 'electronBuilder': '25.1.8', 'electron': '33.4.11',
          'requiredElectronAbi': '130', 'sqlite': '11.10.0', 'rebuilder': rebuild['rebuilderVersion'], 'hostCompiler': compiler,
          'actualAbiEvidence': ['product-smoke.json checks runtime.abi', 'electron-component.json component.sqlite.electronAbi']})


def engine_gate(report, receipt, frozen, private):
    need(report['status'] == 'PASS_OWNED_ENGINE_CACHE_PREPARATION' and report['platformKey'] == KEY and report['electronSha256'] == private['electronSha256'], 'Fresh engine preparation failed')
    need(receipt['schemaVersion'] == 1 and receipt['task'] == 'xray-cross-platform' and receipt['platformKey'] == KEY
         and receipt['verification'] == 'owned-file-inventory-sha256', 'Engine receipt identity differs')
    provenance = receipt['provenance']
    need(provenance['verified'] is True and provenance['source'] == 'fresh-production-bootstrap-system-route'
         and provenance['userSettingsRead'] is False and provenance['userProfilesRead'] is False, 'Engine cache reused user state or another route')
    expected_sources = {'fixture': 'scripts/xray-cross-platform/m4/product/prepare-engines-electron.ts',
                        'chromiumBootstrap': 'apps/desktop/src/main/ChromiumBootstrap.ts',
                        'cloakBrowserReleaseResolver': 'apps/desktop/src/main/CloakBrowserReleaseResolver.ts',
                        'windowsArchiveExtractor': 'apps/desktop/src/main/WindowsArchiveExtractor.ts',
                        'camoufoxBootstrap': 'apps/desktop/src/main/CamoufoxBootstrap.ts'}
    need(report['sourceSha256'] == provenance['sourceSha256'] == {name: frozen[path] for name, path in expected_sources.items()}, 'Engine bootstrap source differs')
    need(report['cacheReceiptSha256'] == digest(ENGINES / 'engine-cache.json') and report['entries'] == len(receipt['files']) > 0, 'Engine inventory receipt differs')
    need(report['engines'] == provenance['engines'] and set(report['engines']) == {'cloakbrowser', 'camoufox'}, 'Both engines were not prepared')
    release = report['engines']['cloakbrowser']['publicRelease']
    need(release == report['childResult']['publicReleaseResolution'] and release['distribution'] == 'public-github-archive'
         and release['metadataPage'] in (1, 2) and release['maxPages'] == 2 and release['pageSize'] == 30
         and re.fullmatch(r'chromium-v?[0-9]+(?:\.[0-9]+){3,4}', release['tag'])
         and re.fullmatch('[0-9a-f]{64}', release['archiveSha256']) and release['publishedAt'] and release['ageDays'] >= 0,
         'Public release discovery evidence missing or outside the bounded search')
    for engine in report['engines'].values():
        binary = owned((ENGINES.relative_to(ROOT) / engine['binaryRelative']).as_posix(), ENGINES)
        need(engine['status'] == 'ready' and bool(engine['version']) and digest(binary) == engine['binarySha256'], 'Engine executable/version differs')
    actual = {}
    for part in ('chromium/cloakbrowser', 'camoufox'):
        base = ENGINES / part
        need(base.is_dir() and not base.is_symlink(), 'Engine root missing or redirected')
        for directory, directories, files in os.walk(base, followlinks=False):
            for name in [*directories, *files]:
                path = Path(directory) / name; rel = path.relative_to(ENGINES).as_posix()
                if path.is_symlink():
                    target = os.readlink(path)
                    need(not Path(target).is_absolute() and path.resolve().is_relative_to(base.resolve()), 'Engine link escapes ownership')
                    actual[rel] = {'path': rel, 'type': 'link', 'target': target}
                elif path.is_file():
                    actual[rel] = {'path': rel, 'type': 'file', 'sha256': digest(path)}
    expected = {item['path']: item for item in receipt['files']}
    need(len(expected) == len(receipt['files']) and actual == expected, 'Fresh engine inventory changed')


def smoke_gate(report, candidate, manifest, frozen=None):
    need(report['status'] == 'PASS_PACKAGED_MULTIZEN_SMOKE' and report['platformKey'] == KEY and report['executableSha256'] == candidate['executableSha256']
         and report['runtimeManifest'] == manifest, 'Packaged smoke candidate differs')
    need(len(report['checks']) == 3 and {item['name'] for item in report['checks']} == SMOKE_NAMES and all(item['passed'] is True for item in report['checks']), 'Packaged smoke cases missing')
    item = next(item for item in report['checks'] if item['name'] == 'actual application encrypted storage and local preflight pass')
    need(item['runtime']['packaged'] is True and item['runtime']['electron'] == '33.4.11' and item['runtime']['abi'] == '130'
         and item['runtime']['platformKey'] == KEY and item['runtime']['userData'] == '<isolated task userData>', 'Actual packaged Electron ABI/isolation differs')
    need(item['preflight']['platform'] == KEY and all(item['preflight'][field] is True for field in ('integrity', 'loopback', 'storage')), 'Actual application preflight failed')
    if LINUX:
        need(report['sourceSha256'] == {'packageSmoke': frozen['apps/desktop/scripts/xray/tests/product-package-smoke.mjs'],
             'productHarnessSupport': frozen['scripts/xray-cross-platform/m4/product/support.mjs']}, 'Linux smoke launch source differs')
        linux_launch_gate(report['linuxLaunch'], report['applicationActors'], report['executable'])
        cleanup_gate(report['applicationCleanup'], 1)
        need(report['cleanupErrors'] == [], 'Linux smoke actor cleanup failed')


def package_negatives_gate(report, candidate, frozen, executable):
    expected = {'manifest-missing': 'XRAY_ASSET_MISSING', 'platform-mismatch': 'XRAY_ARCH_MISMATCH',
                'manifest-hash-mismatch': 'XRAY_INTEGRITY_FAILED', 'core-truncated': 'XRAY_ASSET_SIZE_INVALID',
                'resource-symlink-escape': 'XRAY_ASSET_PATH_INVALID'}
    if KEY != 'win32-x64': expected['host-not-executable'] = 'XRAY_EXEC_PERMISSION_DENIED'
    need(report['schemaVersion'] == 2 and report['result'] == 'PASS_PACKAGE_RUNTIME_NEGATIVES' and report['fullMatrix'] is True
         and report['platformKey'] == KEY and report['sourceExecutable'] == executable.relative_to(ROOT).as_posix()
         and report['sourceCandidateUnchanged'] is True and report['cleanupErrors'] == [], 'Package rejection matrix failed or changed its source')
    need(set(report['selectedCases']) == set(expected) and len(report['selectedCases']) == len(expected)
         and len(report['cases']) == len(expected) + 1 and {row['name'] for row in report['cases']} == set(expected) | {'baseline'}, 'Package rejection cases missing')
    for field in ('executableSha256', 'appAsarSha256', 'runtimeManifestSha256', 'coreSha256', 'hostSha256', 'entryProtocol', 'hostProtocolVersion'):
        need(report['candidate'][field] == candidate[field], 'Package rejection candidate differs: ' + field)
    source_paths = {'packageNegatives': 'scripts/xray-cross-platform/m4/product/package-negatives.mjs',
                    'productHarnessSupport': 'scripts/xray-cross-platform/m4/product/support.mjs',
                    'processObserver': 'scripts/xray-cross-platform/m4/product/process-observer.c'}
    need(report['sourceSha256'] == {name: frozen[path] for name, path in source_paths.items()}, 'Package rejection source differs')
    fixture = report['fixtureSnapshot']
    need(fixture['sourceCase'] == 'baseline' and fixture['producer'] == 'real public IPC saveNode/create/enable/disable'
         and fixture['closedApplicationConfirmed'] is True and fixture['disabledAfterPublicIpc'] is True
         and fixture['originalDataUnchanged'] is True and fixture['userProfilesReused'] is False
         and fixture['encryptedBytesRewritten'] is False, 'Negative cases lack a closed, unchanged public-IPC fixture')
    inventory = fixture['inventory']
    need(inventory['files'] and hashlib.sha256(json.dumps(inventory['files'], ensure_ascii=False, separators=(',', ':')).encode('utf-8')).hexdigest() == inventory['sha256'],
         'Fixture inventory digest does not bind its file list')
    for row in report['cases']:
        baseline = row['name'] == 'baseline'
        need(row['result'] == ('PASS_BASELINE' if baseline else 'PASS_RUNTIME_REJECTION') and row['ipcReached'] is True
             and row['ipcUnresponsive'] is False and row['cleanupErrors'] == [] and row['pageErrors'] == [], 'A package case did not reach verified runtime behavior')
        need(row['copyLinkAudit']['allTargetsInsideCopy'] is True and row['copy']['before'] == report['candidate'], 'Package copy was not bound to source')
        isolation = row['isolation']
        if LINUX: linux_launch_gate(row['linuxLaunch'], row['applicationActors'], row['copy']['executable'])
        need(isolation['userDataVerified'] is True and isolation['sessionDataVerified'] is True and isolation['userProfilesReused'] is False
             and isolation['applicationExecutable'] == row['copy']['executable'], 'Negative case did not execute its isolated copy')
        cleanup_gate(row['applicationCleanup'], 1); cleanup_gate(row['productCleanup'], 1 if baseline else 0)
        port_roles = [item for item in row['productCleanup']['roles'] if item.get('port') is not None]
        need((not baseline or port_roles) and all(item['portBindable'] is True for item in port_roles), 'Negative-case owned port cleanup failed')
        for key in ('sentinelBefore', 'sentinelAfterIpc', 'sentinelAfterCleanup'):
            need(row[key]['bytes'] == 1024 and row[key]['port'] == row['sentinelBefore']['port'], 'Independent sentinel did not survive negative case')
        if baseline:
            need(row['preflight']['ok'] is True and row['preflight']['value']['integrity'] is True and row['enable']['ok'] is True and row['disable']['ok'] is True,
                 'Unmodified copied package baseline failed')
            need(row['create']['executed'] is True and row['create']['id'] == fixture['instanceId'] and row['fixtureNodeId'] == fixture['nodeId'],
                 'Fixture source was not the actual baseline IPC result')
        else:
            code = expected[row['name']]
            need(row['expectedCode'] == code and row['preflight']['ok'] is False and row['preflight']['errorCode'] == code, 'Asset preflight error classification differs')
            seed = row['fixture']
            need(row['create'] is None and seed['producerCase'] == 'baseline' and seed['producer'] == fixture['producer']
                 and seed['nodeId'] == fixture['nodeId'] and seed['instanceId'] == fixture['instanceId']
                 and seed['snapshotSha256'] == inventory['sha256'] and seed['verifiedEntries'] == len(inventory['files'])
                 and seed['byteIdenticalCopy'] is True and seed['originalDataUnchanged'] is True
                 and seed['userProfilesReused'] is False and seed['encryptedBytesRewritten'] is False, 'Seeded case does not preserve the exact encrypted fixture bytes')
            initial = row['initialStates']
            need(len(initial) == 1 and initial[0]['id'] == fixture['instanceId'] and initial[0]['proxyId'] == fixture['nodeId']
                 and initial[0]['enabled'] is False and initial[0]['status'] == 'stopped'
                 and not initial[0].get('pid') and not initial[0].get('port') and not initial[0].get('generation'), 'Seeded instance was not independently stopped')
            rejected = row['enable']
            need(rejected['ok'] is False and rejected['errorCode'] == code, 'Asset create/enable error classification differs')
            need(all(not state.get('pid') and not state.get('port') and not state['enabled'] and not state.get('generation') for state in row['states'])
                 and all(item['roles'] == [] for item in row['runtimeObservations']), 'Rejected package left an enabled instance or runtime actor')
    if MAC:
        need(report['sourceSignatureBefore']['passed'] is True and report['sourceSignatureAfter']['passed'] is True, 'Original Mac candidate signature changed')


def faults_gate(report, candidate, frozen, executable):
    names = {'core-crash', 'host-kill', 'app-kill-restore', 'normal-close'}
    if MAC: names.add('guardian-kill')
    need(report['result'] == 'PASS' and report['platformKey'] == KEY and report['applicationExecutable'] == executable.relative_to(ROOT).as_posix(), 'Actual product fault candidate/path failed')
    need(len(report['cases']) == len(names) and {row['name'] for row in report['cases']} == names, 'Ready fault cases missing or duplicated')
    need(report['cleanupErrors'] == [] and report['pageErrors'] == [], 'Product fault cleanup or page errors occurred')
    for field in ('executableSha256', 'appAsarSha256', 'runtimeManifestSha256', 'coreSha256', 'hostSha256', 'entryProtocol', 'hostProtocolVersion'):
        need(report['candidate'][field] == candidate[field], 'Product fault candidate differs: ' + field)
    expected_sources = {'faultHarness': 'scripts/xray-cross-platform/m4/product/faults.mjs',
                        'processObserver': 'scripts/xray-cross-platform/m4/product/process-observer.c',
                        'productHarnessSupport': 'scripts/xray-cross-platform/m4/product/support.mjs',
                        'appPeers': 'apps/desktop/scripts/fixtures/xray-app-peers.mjs',
                        'openTunnel': 'apps/desktop/src/main/network/openTunnel.ts',
                        'networkServers': 'apps/desktop/tests/fixtures/networkServers.ts'}
    need(report['sourceSha256'] == {name: frozen[path] for name, path in expected_sources.items()}, 'Fault harness source binding differs')
    if LINUX:
        need(len(report['applications']) == 2, 'Every actual Linux fault launch needs independent evidence')
        identities = set()
        for application in report['applications']:
            linux_launch_gate(application['linuxLaunch'], application['roles'], report['applicationExecutable'])
            actor = application['linuxLaunch']['actor']; identities.add((actor['pid'], actor['start']))
        need(len(identities) == 2, 'Linux fault restart reused launch evidence')
    need(report['isolation'] == {'userDataVerified': True, 'sessionDataVerified': True, 'userProfilesReused': False, 'engineBootstrapSkipped': True}, 'Fault test escaped isolated data')
    for error in report['expectedTeardownPageErrors']:
        need(error['phase'] in ('normal-close', 'final-cleanup') and re.fullmatch(r"Error invoking remote method '[^']+': Error: Application is shutting down", error['message']), 'Non-teardown fault error suppressed')
    for row in report['cases']:
        need(row['result'] == 'PASS' and row['phase'] == 'ready', 'Product ready fault did not pass')
        cleanup_gate(row['reclamation'], 2)
        need(0 <= row['reclamation']['elapsedMs'] <= 5000 and row['reclamation']['ports']
             and all(item['bindable'] is True for item in row['reclamation']['ports']), 'Fault reclamation exceeded budget or held a port')
        witness = row['foreignAfter']
        need(len(witness['roles']) == 2 and all(item['observation']['status'] == 'same-running' for item in witness['roles'])
             and witness['sentinel']['bytes'] == witness['directCore']['bytes'] == 16384, 'Independent witness did not survive')
        if row['name'] == 'normal-close': continue
        need(row['activePayload']['bytes'] == 16384 and 0 <= row['activeTunnelClosedMs'] <= 5000 and row['signal']['signal'] == 'SIGKILL', 'Active tunnel fault evidence missing')
        if row['name'] == 'app-kill-restore':
            for role in ('victim', 'healthy'):
                need(row['restored'][role]['enabled'] is True and row['restored'][role]['generation'] != row[role]['generation']
                     and row['restored'][role + 'Payload']['bytes'] == 16384, 'Enabled intent or fresh generation did not recover')
        else:
            need(row['failed']['status'] == 'failed' and row['failed']['errorCode'] == 'XRAY_CRASHED' and row['failed']['enabled'] is True, 'Crash was not observable')
            need(row['healthyAfter']['generation'] == row['healthy']['generation'] and row['healthyAfter']['port'] == row['healthy']['port']
                 and row['healthyAfter']['payload']['bytes'] == 16384, 'Healthy instance was affected')
            need(row['recovered']['action'] == 'restart' and row['recovered']['generation'] != row['victim']['generation']
                 and row['recovered']['payload']['bytes'] == 16384, 'Faulted instance did not recover')
    cleanup_gate(report['finalReclamation'], 2)
    need(report['finalReclamation']['ports'] and all(row['bindable'] is True for row in report['finalReclamation']['ports']), 'Final product fault ports not released')
    peers_stopped(report['fixtureProcesses'], 2)


def installation_gate(report, candidate, frozen, input_sha, matrix_executables):
    need({row['name'] for row in COMMANDS if row['passed'] and row['name'] in ('product', 'shared')} == {'product', 'shared'},
         'Both installed browser matrices must actually pass before post-matrix installation acceptance')
    need(report['status'] == 'PASS_MAC_DIRECTORY_INSTALLATION' and report['sourceCommit'] == candidate['sourceCommit']
         and report['platformKey'] == KEY and report['candidateSha256'] == input_sha, 'Mac installation candidate differs')
    need(report['sourceAppUnchanged'] is True and report['cleanupErrors'] == [] and report['dmgCleanup']['confirmed'] is True,
         'Mac installation source integrity or mount cleanup failed')
    need(len(report['checks']) == 2 and {row['name'] for row in report['checks']} == {'dmg_directory_install_and_cold_start', 'zip_directory_install_and_cold_start'}
         and all(row['passed'] is True for row in report['checks']), 'Both installation cases are required')
    expected_sources = {'installation': 'scripts/xray-cross-platform/m4/installation/run-macos.py',
                        'environmentDecorator': 'scripts/xray-cross-platform/m4/installation/smoke-system-path.mjs',
                        'existingSmoke': 'apps/desktop/scripts/xray/tests/product-package-smoke.mjs'}
    need(report['sourceSha256'] == {name: frozen[path] for name, path in expected_sources.items()}, 'Installation source binding differs')
    inspector = runpy.run_path(str(M4 / 'installation/run-macos.py'))
    for kind, phase_name in [('dmg', 'product'), ('zip', 'shared')]:
        installed = report['installed'][kind]
        for field in ('executableSha256', 'appAsarSha256', 'runtimeManifestSha256', 'coreSha256', 'hostSha256', 'packagedSqliteSha256'):
            need(installed[field] == candidate[field], 'Installed product digest differs: ' + field)
        executable = owned(installed['executable'], DESKTOP / 'release/xray-installation')
        need(matrix_executables[phase_name] == executable and installed['readonly']['noWriteBits'] is True, 'Matrix did not select its readonly installed copy')
        need(inspector['inventory_hash'](inspector['inventory'](executable.parents[2])) == report['sourceInventorySha256'] == installed['inventorySha256'],
             'Installed app bytes or execution bits changed during browser acceptance')
        need(digest(OUTPUT / ('MultiZen-mac-' + KEY.split('-')[1] + '.' + kind)) == report['artifactSha256'][kind] == installed['artifactSha256'],
             'Installation archive changed after verification')


def windows_installation_gate(report, candidate, frozen, input_sha, matrix_executables):
    need({row['name'] for row in COMMANDS if row['passed'] and row['name'] in ('product', 'shared')} == {'product', 'shared'},
         'Both NSIS-installed browser matrices must pass before post-matrix acceptance')
    need(report['status'] == 'PASS_WINDOWS_NSIS_INSTALLATION' and report['sourceCommit'] == candidate['sourceCommit']
         and report['platformKey'] == KEY and report['candidateSha256'] == input_sha, 'NSIS candidate differs')
    need(report['sourceAppUnchanged'] is True and report['cleanupErrors'] == [], 'NSIS modified source or left unconfirmed cleanup')
    need(len(report['checks']) == 2 and {row['name'] for row in report['checks']} == {'genuine_nsis_exact_payload_installation', 'installed_cold_start_system_path'}
         and all(row['passed'] is True for row in report['checks']), 'NSIS install/startup cases missing')
    for path in ('scripts/xray-cross-platform/m4/installation/windows/run-windows.py',
                 'scripts/xray-cross-platform/m4/installation/windows/smoke-system-path.mjs',
                 'apps/desktop/scripts/xray/tests/product-package-smoke.mjs', 'scripts/xray-cross-platform/m4/product/support.mjs',
                 'apps/desktop/scripts/xray/entry.mjs', 'apps/desktop/packaging/windows/x64.json',
                 'apps/desktop/packaging/windows/x64.nsh', 'apps/desktop/electron-builder.yml'):
        need(report['sourceSha256'][path] == frozen[path], 'NSIS source binding differs: ' + path)
    installed, producer = report['installed'], report['producer']
    need(producer['publish'] == 'never' and producer['builder'] == '25.1.8' and producer['sourceCandidateUnmodified'] is True, 'NSIS producer boundary failed')
    need(all(row.get('cleanupConfirmed') is True and row.get('exitCode') == 0 and row.get('timedOut') is False for row in report['commands']), 'NSIS process Job did not finish cleanly')
    for field in ('executableSha256', 'appAsarSha256', 'runtimeManifestSha256', 'coreSha256', 'hostSha256', 'packagedSqliteSha256'):
        need(installed[field] == candidate[field], 'NSIS product digest differs: ' + field)
    executable = owned(installed['executable'], DESKTOP / 'release/xray-installation/windows')
    need(all(path == executable for path in matrix_executables.values()), 'Browser matrices did not select NSIS-installed candidate')
    inspector = runpy.run_path(str(M4 / 'installation/windows/run-windows.py'))
    need(inspector['inventory_hash'](inspector['inventory'](executable.parent)) == installed['inventorySha256'], 'NSIS-installed bytes changed during validation')
    need(producer['mode'] == 'normal-package-existing-installer' and producer['installer'] == candidate['nsisInstaller']['path'], 'NSIS was rebuilt or replaced')
    need(digest(owned(producer['installer'], OUTPUT)) == producer['installerSha256'] == installed['installerSha256'] == candidate['nsisInstaller']['sha256'], 'NSIS artifact changed')
    need(digest(executable.parent / 'resources/app-update.yml') == candidate['updaterConfigSha256'] == report['updaterConfiguration']['sha256'], 'Installed updater configuration changed')
    inspector['check_hashes'](executable.parent, candidate)


def validate(prepared_runtime_report=None, lifecycle=None):
    before = read(OUT / 'environment.json'); need(identity() == before['node'], 'Native identity changed')
    if LINUX:
        need(type(lifecycle) is linux_lifecycle_module().LinuxLifecycle and prepared_runtime_report is not None,
             'Controlled Linux lifecycle and prepared runtime required')
        lifecycle.verify_prepared(Path(prepared_runtime_report), before)
        COMMANDS.append({'name': 'reuse-private-electron', 'passed': True, 'reportSha256': digest(prepared_runtime_report),
                         'scope': 'Exact prepared native inputs and configured helper; no npm or Electron preparation repeated'})
        write('commands.json', COMMANDS)
    else:
        need(prepared_runtime_report is None and lifecycle is None, 'Linux-only lifecycle parameters')
    TASK.mkdir(parents=True, exist_ok=LINUX); OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    if not LINUX:
        ready = run('prepare-private-electron', [sys.executable, M0 / 'prepare-ci-runtime.py', '--with-sqlite', '--node', NODE, '--output', OUT / 'electron-runtime.json'], 900)
        need(ready, 'Private Electron/SQLite preparation failed')
    electron_report = read(OUT / 'electron-runtime.json')
    need(electron_report['result'] == 'PASS' and electron_report['electronVersion'] == '33.4.11'
         and electron_report['nativeSqlite'] == 'PREPARED_NOT_RUNTIME_VERIFIED', 'Private runtime preparation differs')
    need(electron_report['buildNode'] == {name: before['node'][name] for name in ('version', 'platform', 'arch')}
         and [step['stage'] for step in electron_report['stages']] == ['node-identity', 'npm-dependencies', 'electron-download', 'sqlite-electron-rebuild']
         and all(step['result'] == 'PASS' and step['exitCode'] == 0 for step in electron_report['stages']), 'Private native preparation stages differ')
    electron = (M0 / electron_report['relativeExecutable']).resolve()
    need(electron.is_relative_to((ELECTRON_MODULE / 'dist').resolve()) and digest(electron) == electron_report['electronSha256'], 'Private Electron path/digest differs')
    need((M0 / electron_report['relativeSqliteModule']).resolve() == SQLITE_MODULE.resolve()
         and read(SQLITE_MODULE / 'package.json')['version'] == '11.10.0', 'Private SQLite module differs')
    need(digest(ELECTRON_MODULE.parent.parent / 'package-lock.json') == electron_report['lockSha256'], 'Private native dependency lock differs')
    if electron_report.get('logDirectory'):
        logs = owned((M0.relative_to(ROOT) / electron_report['logDirectory']).as_posix(), M0 / '.runtime')
        for path in logs.glob('*.log'):
            (OUT / ('private-' + path.name)).write_text(portable(path.read_bytes()[-500_000:].decode('utf-8', errors='replace')), encoding='utf-8')
    private = {'electronSha256': digest(electron), 'sqliteSha256': digest(SQLITE_MODULE / 'build/Release/better_sqlite3.node')}
    write('private-runtime-inputs.json', private)
    need(run('engine-auth-scope', [NODE, M4 / 'product/prepare-engines.mjs', '--electron', electron,
             '--cache-directory', TASK / 'auth-self-test', '--output', OUT / 'engine-auth-scope.json', '--self-test'], 60),
         'Engine authorization boundary self-test failed')
    config = TASK / 'builder.json'
    config.write_text(json.dumps({'extends': str(DESKTOP / ('packaging/windows/x64.json' if KEY == 'win32-x64' else 'electron-builder.yml')),
        'electronDist': str(ELECTRON_MODULE / 'dist'), 'electronVersion': '33.4.11'}), encoding='utf-8')
    built = run('build-product', [NODE, DESKTOP / 'scripts/xray/entry.mjs', 'package', '--target', KEY, '--publish', 'never',
                                 '--output', OUTPUT, '--config', config], 1200)
    need(built, 'Controlled product build failed')
    candidate, files, stage, resources = locate_product()
    initial = hashes(files)
    installation_input_sha = digest(OUT / 'candidate.json')
    matrix_executables = {'product': files['executableSha256'], 'shared': files['executableSha256']}

    def phase(name, argv, timeout):
        pre = hashes(files); need(pre == initial, 'Candidate changed before ' + name)
        passed = run(name, argv, timeout)
        post = hashes(files)
        PHASES.append({'phase': name, 'before': pre, 'after': post, 'unchanged': post == pre == initial})
        write('phase-bindings.json', PHASES)
        need(post == initial, 'Candidate changed during ' + name)
        return passed

    if LINUX:
        lifecycle.after_package(candidate, files, phase)
    if MAC:
        phase('verify-product-signature', ['/usr/bin/codesign', '--verify', '--deep', '--strict', resources.parents[2]], 60)
    phase('product-smoke', [NODE, DESKTOP / 'scripts/xray/tests/product-package-smoke.mjs', '--target', KEY,
                           '--executable', files['executableSha256'], '--output', OUT / 'product-smoke.json'], 180)
    phase('electron-xray-component', [NODE, DESKTOP / 'scripts/test-network-store-electron.mjs', '--xray-network', '--electron', electron,
          '--sqlite-module', SQLITE_MODULE, '--runtime-directory', resources, '--output', OUT / 'electron-component.json'], 240)
    if MAC:
        installed = phase('mac-directory-installation', [sys.executable, M4 / 'installation/run-macos.py', '--candidate', OUT / 'candidate.json',
                          '--artifacts-directory', OUTPUT, '--output', OUT / 'installation/evidence.json'], 1200)
        if installed:
            report = read(OUT / 'installation/evidence.json')
            need(report['status'] == 'PASS_MAC_DIRECTORY_INSTALLATION', 'Installation command lacks successful report')
            for name, kind in [('product', 'dmg'), ('shared', 'zip')]:
                matrix_executables[name] = owned(report['installed'][kind]['executable'], DESKTOP / 'release/xray-installation')
    elif not LINUX:
        installed = phase('windows-nsis-installation', [sys.executable, M4 / 'installation/windows/run-windows.py',
                          '--candidate', (OUT / 'candidate.json').relative_to(ROOT).as_posix(), '--node', NODE,
                          '--output', (OUT / 'windows-installation/evidence.json').relative_to(ROOT).as_posix(), '--execute-hosted-install'], 1800)
        if installed:
            report = read(OUT / 'windows-installation/evidence.json')
            need(report['status'] == 'PASS_WINDOWS_NSIS_INSTALLATION', 'NSIS command lacks successful report')
            executable = owned(report['installed']['executable'], DESKTOP / 'release/xray-installation/windows')
            matrix_executables = {'product': executable, 'shared': executable}
    write('matrix-executables.json', {name: path.relative_to(ROOT).as_posix() for name, path in matrix_executables.items()})
    phase('product-ready-faults', [NODE, M4 / 'product/faults.mjs', '--executable', matrix_executables['product'], '--output', OUT / 'product-faults.json'], 300)
    phase('package-runtime-negatives', [NODE, M4 / 'product/package-negatives.mjs', '--executable', files['executableSha256'], '--output', OUT / 'package-negatives.json'], 900)
    engines_ready = run('prepare-fresh-engines', [NODE, M4 / 'product/prepare-engines.mjs', '--electron', electron,
          '--cache-directory', ENGINES, '--output', OUT / 'engines.json'], 960)
    if engines_ready:
        receipt = read(ENGINES / 'engine-cache.json'); write('engine-cache.json', receipt)
        candidate['engineReceiptSha256'] = digest(ENGINES / 'engine-cache.json'); write('candidate.json', candidate)
        for name, shared in [('product', False), ('shared', True)]:
            phase(name, [NODE, DESKTOP / 'scripts/test-network-app.mjs', '--executable', matrix_executables[name],
                  '--output', OUT / name / (name + '.json'), '--xray', '--engines-directory', ENGINES,
                  *(['--shared-matrix'] if shared else [])], 900)
    if MAC:
        phase('verify-product-signature-after', ['/usr/bin/codesign', '--verify', '--deep', '--strict', resources.parents[2]], 60)

    checks = []
    def gate(name, callback):
        try: callback(); checks.append({'name': name, 'passed': True})
        except Exception as error: checks.append({'name': name, 'passed': False, 'errorType': type(error).__name__, 'error': str(error)[:500]})
    gate('same frozen source and commit', lambda: need(before['sourceSha256'] == sources()
         and subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip() == before['sourceCommit'] == os.environ['GITHUB_SHA'], 'Candidate source changed'))
    gate('exact tools and private ABI inputs unchanged', lambda: need((OUT / 'yarn-version.log').read_text(encoding='utf-8').strip() == '4.5.0'
         and read(DESKTOP / 'node_modules/electron-builder/package.json')['version'] == '25.1.8'
         and private == {'electronSha256': digest(electron), 'sqliteSha256': digest(SQLITE_MODULE / 'build/Release/better_sqlite3.node')}, 'Toolchain/private runtime changed'))
    prepare_phase = 'reuse-private-electron' if LINUX else 'prepare-private-electron'
    required = {prepare_phase, 'engine-auth-scope', 'build-product', 'product-smoke', 'electron-xray-component', 'product-ready-faults', 'package-runtime-negatives', 'prepare-fresh-engines', 'product', 'shared'}
    if MAC: required.update({'verify-product-signature', 'verify-product-signature-after', 'mac-directory-installation'})
    elif LINUX: required.add('configure-packaged-sandbox')
    else: required.add('windows-nsis-installation')
    gate('all bounded phases executed successfully', lambda: need(len(COMMANDS) == len(required) and {row['name'] for row in COMMANDS} == required
         and all(row['passed'] for row in COMMANDS), 'A required phase failed or was not executed'))
    bound_phases = required - {prepare_phase, 'engine-auth-scope', 'build-product', 'prepare-fresh-engines'}
    gate('same app and resources across every product phase', lambda: need(len(PHASES) == len(bound_phases) and {row['phase'] for row in PHASES} == bound_phases
         and all(row['unchanged'] is True and row['before'] == row['after'] == initial for row in PHASES), 'Product phase bindings differ'))
    gate('engine metadata authorization scope and child environment', lambda: need(
         read(OUT / 'engine-auth-scope.json')['status'] == 'PASS_ENGINE_PREPARATION_AUTH_SELF_TEST'
         and read(OUT / 'engine-auth-scope.json')['selfTest'] == {
             'status': 'PASS_ENGINE_AUTH_SCOPE_SELF_TEST', 'cases': 21, 'exactGetAuthorized': True,
             'exactPagesAuthorized': [1, 2], 'extraPagesAndQueryVariantsStripped': True,
             'redirectsAndOtherMethodsStripped': True, 'anonymousSupported': True,
             'inheritedChildEnvironmentEmpty': True, 'diagnosticsRedacted': True, 'externalRequests': 0},
         'Engine authorization self-test is incomplete'))
    gate('real isolated build, native module guard and package receipts', lambda: package_gate(candidate, files, stage, resources, before['sourceSha256']))
    gate('actual product startup, storage, ABI and normal exit', lambda: smoke_gate(read(OUT / 'product-smoke.json'), candidate, read(resources / 'manifest.runtime.json'), before['sourceSha256']))
    gate('private real Electron component and exact package Xray', lambda: component_gate(read(OUT / 'electron-component.json'), candidate, before['sourceSha256'], private))
    gate('actual ready-phase faults and independent witnesses', lambda: faults_gate(read(OUT / 'product-faults.json'), candidate, before['sourceSha256'], matrix_executables['product']))
    gate('actual copied-package runtime asset rejection', lambda: package_negatives_gate(read(OUT / 'package-negatives.json'), candidate, before['sourceSha256'], files['executableSha256']))
    gate('fresh system-route browser engines and immutable inventory', lambda: engine_gate(read(OUT / 'engines.json'), read(ENGINES / 'engine-cache.json'), before['sourceSha256'], private))
    gate('actual two-engine product routes and fail closed', lambda: app_report_gate(read(OUT / 'product/product.json'), candidate, before['sourceSha256'], read(ENGINES / 'engine-cache.json'), executable=matrix_executables['product']))
    gate('actual three-instance six-browser shared matrix', lambda: app_report_gate(read(OUT / 'shared/shared.json'), candidate, before['sourceSha256'], read(ENGINES / 'engine-cache.json'), shared=True, executable=matrix_executables['shared']))
    if MAC:
        gate('same DMG and ZIP installed product after browser matrices', lambda: installation_gate(read(OUT / 'installation/evidence.json'), candidate, before['sourceSha256'], installation_input_sha, matrix_executables))
    elif LINUX:
        gate('Linux helper, real engine sandbox and scoped profile lifecycle', lambda: lifecycle.validate_evidence(candidate, files, before))
    else:
        gate('same NSIS installed product after browser matrices', lambda: windows_installation_gate(read(OUT / 'windows-installation/evidence.json'), candidate, before['sourceSha256'], installation_input_sha, matrix_executables))
    for path in OUT.rglob('*.json'): write(path.relative_to(OUT), read(path))
    passed_status = 'PASS_LINUX_UNPACKED_PRODUCT' if LINUX else 'PASS_PRODUCT_AND_DIRECTORY_INSTALLATION' if MAC else 'PASS_PRODUCT_AND_NSIS_INSTALLATION'
    result = {'status': passed_status if all(row['passed'] for row in checks) else 'FAIL', 'platformKey': KEY,
              'sourceCommit': os.environ['GITHUB_SHA'], 'runId': os.environ['GITHUB_RUN_ID'], 'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'], 'checks': checks,
              'scope': 'Linux unpacked product in one private desktop/keyring session; AppImage installation is separate' if LINUX else 'Actual product with macOS DMG/ZIP directory installation or Windows fresh per-user NSIS installation in disposable CI. Full M4 remains separate.',
              'limitations': ['Upgrade/rollback and minimum OS remain unverified; installation does not prove Gatekeeper or Authenticode trust', 'Controlled peers and task-owned engines; no user settings or profiles reused',
                              'Test certificate trust is confined to disposable fixtures; system TLS and sandbox remain enabled',
                              'Browser main identities and published control ports are inspected; renderer/GPU descendants rely on production driver lifecycle']}
    if LINUX:
        result['limitations'] = ['No AppImage mount/installation, minimum OS, upgrade/rollback or release acceptance',
            'Existing application UI renderer sandbox=false is recorded, not accepted as a sandboxed renderer',
            'Engine main launch flags and selected real content-process kernel sandbox state are independently observed',
            'Controlled peers and task-only caches; no user profiles, global policy bypass or basic_text storage']
    write('gate.json', result); print(json.dumps(result), flush=True)
    return 0 if result['status'] == passed_status else 1


if __name__ == '__main__':
    try:
        if sys.argv[1:] == ['record']: record()
        elif sys.argv[1:] == ['validate']: raise SystemExit(validate())
        else: raise ValueError('record or validate required')
    except Exception as error:
        failure = {'status': 'FAIL', 'platformKey': KEY, 'errorType': type(error).__name__, 'scope': 'Native product runner did not complete; inspect bounded phase reports'}
        if OUT.is_dir(): write('runner-failure.json', failure)
        print(json.dumps(failure), flush=True); raise SystemExit(1)
