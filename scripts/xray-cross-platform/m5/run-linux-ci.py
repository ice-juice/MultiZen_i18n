"""Native Linux entry: complete unpacked gates, then same-session AppImage smoke."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[3]
BASE = Path(__file__).resolve().parent
TARGETS = {'linux-x64': 'x86_64', 'linux-arm64': 'aarch64'}


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec); sys.modules[name] = module; spec.loader.exec_module(module)
    return module


def shared():
    if os.environ.get('PRODUCT_PHASE') != 'm5' or os.environ.get('PRODUCT_PLATFORM') not in TARGETS:
        raise RuntimeError('EXPLICIT_NATIVE_M5_PHASE_REQUIRED')
    return load('xray_shared_native_product', ROOT / 'scripts/xray-cross-platform/m4/run-product-ci.py')


def appimage_stage():
    return load('xray_m5_appimage_stage', BASE / 'installation/ci-stage.py')


def disabled_requested(environment=None):
    environment = os.environ if environment is None else environment
    flag = environment.get('XRAY_M6_LINUX_DISABLED', '0')
    if flag not in ('0', '1'): raise RuntimeError('M6_D_EXPLICIT_MODE_REQUIRED')
    if flag == '1' and (environment.get('XRAY_M6_LINUX_ROUNDTRIP') != '1'
            or environment.get('XRAY_M5_APPIMAGE_MODE', 'smoke') != 'dual-browser'):
        raise RuntimeError('M6_D_REQUIRES_ABAB_AND_DUAL_BROWSER')
    return flag == '1'


def disabled_evidence(runner, before, session, exit_code):
    """Independently bind D raw evidence to the final, normally closed session."""
    result = {'requested': disabled_requested(), 'status': 'NOT_REQUESTED', 'checks': [],
              'runtimeSha256': None, 'controllerSha256': None, 'gateSha256': None, 'preparationSha256': None}
    if not result['requested']: return result
    result['status'] = 'FAIL'
    def check(name, value):
        result['checks'].append({'name': name, 'passed': bool(value)})
    try:
        paths = {name: runner.OUT / 'm6-disabled' / (name + '.json') for name in ('runtime', 'controller', 'gate')}
        paths['preparation'] = ROOT / 'scripts/xray-cross-platform/m6/compatibility/disabled-linux/evidence/ci' / runner.KEY / 'preparation.json'
        for name, path in paths.items():
            if path.is_file(): result[name + 'Sha256'] = runner.digest(path)
        reports = {name: runner.read(path) for name, path in paths.items()}
        raw, controller, gate, preparation = (reports[name] for name in ('runtime', 'controller', 'gate', 'preparation'))
        context = runner.read(runner.OUT / 'session-context.json')
        identity = {'platformKey': runner.KEY, 'sourceCommit': before['sourceCommit'],
                    'runId': os.environ['GITHUB_RUN_ID'], 'runAttempt': os.environ['GITHUB_RUN_ATTEMPT']}
        check('D exact source platform run and attempt', before['sourceCommit'] == os.environ['GITHUB_SHA']
              and all(all(report.get(key) == value for key, value in identity.items()) for report in reports.values()))
        check('D raw and controller hashes match the independent gate',
              gate.get('runtimeSha256') == result['runtimeSha256'] and gate.get('controllerSha256') == result['controllerSha256'])
        check('D preparation and private runtime hashes match',
              raw.get('preparationSha256') == gate.get('preparationSha256') == result['preparationSha256']
              and preparation.get('kind') == 'M6_DECLARED_LINUX_DISABLED_PACKAGE_PREPARATION'
              and preparation.get('status') == 'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION'
              and preparation.get('m5PreparedRuntimeSha256') == context.get('preparedProofSha256') == runner.digest(runner.OUT / 'prepared-runtime.json'))
        check('D same derived commit and task', bool(preparation.get('disabledCommit'))
              and all(report.get('disabledCommit') == preparation['disabledCommit'] for report in (raw, controller, gate))
              and bool(raw.get('taskRunId')) and raw['taskRunId'] == controller.get('taskRunId'))
        check('D one original private session and context', context.get('status') == 'READY_PRIVATE_DESKTOP_SESSION'
              and bool(context.get('sessionId')) and all(report.get('sessionId') == context['sessionId'] for report in (raw, controller, gate, session))
              and session.get('sessionContextSha256') == runner.digest(runner.OUT / 'session-context.json'))
        check('D independently observed normal private session closure', exit_code == 0
              and session.get('status') == 'PASS_PRIVATE_DESKTOP_WRAPPER' and session.get('outerLauncherExitCode') == 0
              and session.get('cleanup', {}).get('keyringStopped') is True and session.get('cleanup', {}).get('forced') is False)
        stages = raw.get('stages', [])
        check('D actual fixed B-D-B stages and reclaimed leases', raw.get('result') == 'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP'
              and [row.get('name') for row in stages] == ['B-create', 'D-disabled', 'B-restored']
              and [row.get('packageRole') for row in stages] == ['B', 'D', 'B']
              and all(row.get('result') == 'PASS_DISABLED_POLICY_STAGE' and row.get('leaseReleaseStatus') == 'CONFIRMED'
                      and row.get('leaseCleanup', {}).get('confirmed') is True for row in stages)
              and raw.get('fixtureReclamation', {}).get('confirmed') is True and raw.get('sourceGuardsVerified') is True)
        order = controller.get('actorOrder', {})
        check('D independent controller completion without forced cleanup', controller.get('kind') == 'M6_LINUX_DISABLED_CONTROLLER'
              and controller.get('status') == 'PASS_M6_LINUX_CONTROLLER' and controller.get('scenario') == 'B-D-B'
              and controller.get('harnessExitCode') == 0 and controller.get('harnessStopped') is True
              and controller.get('fixtureCleanupConfirmed') is True and controller.get('policyCleanupConfirmed') is True
              and controller.get('inputsAndSourcesUnchanged') is True
              and not controller.get('forcedHarnessCleanup') and not controller.get('forcedActorCleanup')
              and order.get('status') == 'PASS_LOGICAL_ACTOR_LEASE_ORDER'
              and [row.get('stage') for row in order.get('completed', [])] == ['B-create', 'D-disabled', 'B-restored']
              and order.get('current', 'missing') is None)
        check('D complete gate checks and cleanup evidence', gate.get('kind') == 'M6_SAME_SESSION_LINUX_DISABLED_POLICY_ROUNDTRIP_GATE'
              and gate.get('status') == 'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP'
              and bool(gate.get('checks')) and all(row.get('passed') is True for row in gate['checks'])
              and gate.get('fixtureReclamation', {}).get('confirmed') is True and gate.get('policyCleanupConfirmed') is True
              and gate.get('inputsAndSourcesUnchanged') is True
              and all(report.get('cleanupErrors') == [] for report in (raw, controller, gate))
              and all(report.get('privateSessionClosure') == 'DEFERRED_TO_M5_OUTER_GATE' for report in (raw, controller, gate)))
        check('D complete original source freeze retained', bool(before['sourceSha256'])
              and all(gate.get('sourceSha256', {}).get(name) == checksum == controller.get('sourceSha256', {}).get(name)
                      for name, checksum in before['sourceSha256'].items())
              and runner.sources() == before['sourceSha256'])
        if all(row['passed'] for row in result['checks']): result['status'] = 'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP'
    except Exception as error:
        result['checks'].append({'name': 'D requested original evidence readable', 'passed': False,
                                 'errorType': type(error).__name__, 'error': str(error)})
    return result


def prepare(runner):
    runner.identity()
    before = runner.read(runner.OUT / 'environment.json')
    runner.need(runner.sources() == before['sourceSha256'], 'Source changed before native preparation')
    capability_path = runner.OUT / 'capabilities.json'
    capability = subprocess.run([sys.executable, str(BASE / 'linux/capabilities.py'), '--target', runner.KEY, '--output', str(capability_path)], check=False)
    runner.need(capability.returncode in (0, 2) and capability_path.is_file(), 'Read-only capabilities did not produce evidence')
    for name, command, timeout in [
        ('real-sandbox-preflight', [sys.executable, BASE / 'linux/preflight.py', '--target', runner.KEY, '--capabilities', capability_path, '--output', runner.OUT / 'sandbox-preflight.json'], 90),
        ('prepare-private-electron', [sys.executable, runner.M0 / 'prepare-ci-runtime.py', '--with-sqlite', '--node', runner.NODE, '--output', runner.OUT / 'electron-runtime.json'], 900),
        ('configure-private-sandbox', [sys.executable, BASE / 'linux/sandbox-helpers.py', '--role', 'private-electron', '--target', runner.KEY,
             '--electron-report', runner.OUT / 'electron-runtime.json', '--apply', '--output', runner.OUT / 'private-helper.json'], 45)]:
        runner.need(runner.run(name, command, timeout), 'M5 native preparation failed: ' + name)
    lifecycle = runner.linux_lifecycle_module()
    helper = runner.read(runner.OUT / 'private-helper.json'); lifecycle.LinuxLifecycle.check_helper(helper)
    names = ['scripts/xray-cross-platform/m0/platform-acceptance/' + name for name in
             ('prepare-ci-runtime.py', 'configure-linux-sandbox.py', 'run-safe-storage.py', 'safe-storage.cjs')]
    source_proof = {}
    for name in names:
        raw = subprocess.check_output(['git', 'show', 'HEAD:' + name], cwd=ROOT)
        runner.need(raw == (ROOT / name).read_bytes(), 'Preparation source differs from exact commit')
        source_proof[name] = runner.digest(ROOT / name)
    report = {'status': 'PASS_M5_PREPARED_RUNTIME', 'platformKey': runner.KEY, 'sourceCommit': before['sourceCommit'],
              'runId': os.environ['GITHUB_RUN_ID'], 'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'],
              'sourceSha256': before['sourceSha256'], 'preparationSources': source_proof,
              'privateInputs': lifecycle.private_snapshot(runner.OUT / 'electron-runtime.json'),
              'helperReceiptSha256': runner.digest(runner.OUT / 'private-helper.json'),
              'preflightSha256': runner.digest(runner.OUT / 'sandbox-preflight.json'),
              'scope': 'Prepared exact private runtime once; not a product or sandbox acceptance result'}
    runner.write('prepared-runtime.json', report)
    runner.write('prepare-commands.json', runner.COMMANDS)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=['record', 'prepare', 'session', 'validate'])
    parser.add_argument('--engine-auth-stdin', action='store_true')
    args = parser.parse_args(argv)
    requested_disabled = disabled_requested()
    if args.mode == 'session':
        # Do not import the shared runner here: its credential boundary captures
        # and removes the token. The session transports it solely through stdin.
        key = os.environ['PRODUCT_PLATFORM']
        output = ROOT / 'scripts/xray-cross-platform/evidence/m5/product-ci' / key
        runtime = json.loads((output / 'electron-runtime.json').read_text(encoding='utf-8'))
        m0 = ROOT / 'scripts/xray-cross-platform/m0/platform-acceptance'
        desktop = load('xray_linux_private_session', BASE / 'linux/desktop-session.py')
        code = desktop.main(['--target', key, '--electron', str(m0 / runtime['relativeExecutable']),
            '--sqlite-module', str(m0 / runtime['relativeSqliteModule']), '--runtime-report', str(output / 'electron-runtime.json'),
            '--output', str(output / 'private-session.json')])
        runner = shared()
        session = runner.read(output / 'private-session.json')
        product = runner.read(output / 'gate.json') if (output / 'gate.json').is_file() else {}
        before = runner.read(output / 'environment.json')
        unchanged = runner.sources() == before['sourceSha256']
        appimage_check = {'name': 'same normal package AppImage requested mode and cleanup', 'passed': False}
        dual_accepted = False
        try:
            context = runner.read(output / 'session-context.json')
            stage = runner.read(output / 'appimage-stage.json')
            mounted = runner.read(output / 'appimage/mounted-smoke.json')
            identity = {'platformKey': key, 'sourceCommit': before['sourceCommit'], 'runId': os.environ['GITHUB_RUN_ID'],
                        'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'], 'sessionId': context['sessionId']}
            stage_module = appimage_stage()
            runner.need(stage.get('mode', 'smoke') == stage_module.BUDGET.mode(os.environ), 'Requested AppImage mode differs')
            stage_module.validate_stage(stage, mounted, identity, runner.digest(output / 'candidate.json'), before['sourceSha256'],
                                           runner.digest(output / 'appimage/mounted-smoke.json'), runner.digest(output / 'gate.json'))
            appimage_check['passed'] = True
            dual_accepted = stage.get('mode') == 'dual-browser' and stage['appImageDualBrowserAcceptance'] is True
        except Exception as error:
            appimage_check.update(errorType=type(error).__name__, error=str(error))
        disabled = disabled_evidence(runner, before, session, code)
        checks = [
            {'name': 'complete shared product gates', 'passed': product.get('status') == 'PASS_LINUX_UNPACKED_PRODUCT'
                and bool(product.get('checks')) and all(row['passed'] is True for row in product['checks'])},
            {'name': 'same candidate commit platform and run', 'passed': product.get('platformKey') == key
                and product.get('sourceCommit') == before['sourceCommit'] == os.environ['GITHUB_SHA']
                and product.get('runId') == os.environ['GITHUB_RUN_ID'] and product.get('runAttempt') == os.environ['GITHUB_RUN_ATTEMPT']},
            {'name': 'one normally closed private desktop and keyring session', 'passed': code == 0
                and session['status'] == 'PASS_PRIVATE_DESKTOP_WRAPPER' and session.get('outerLauncherExitCode') == 0
                and session.get('cleanup', {}).get('keyringStopped') is True and session['cleanup']['forced'] is False},
            {'name': 'unchanged source after private session', 'passed': unchanged},
            appimage_check,
        ]
        if requested_disabled:
            checks.append({'name': 'complete D evidence and normally closed same private session',
                           'passed': disabled['status'] == 'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP'})
        passed = all(row['passed'] for row in checks)
        runner.write('m5-gate.json', {'status': 'PASS_M5_LINUX_UNPACKED_PRODUCT' if passed else 'FAIL',
            'platformKey': key, 'sourceCommit': before['sourceCommit'], 'runId': os.environ['GITHUB_RUN_ID'], 'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'],
            'sessionId': session.get('sessionId'),
            'checks': checks, 'productGateSha256': runner.digest(output / 'gate.json') if product else None,
            'privateSessionSha256': runner.digest(output / 'private-session.json'), 'preparedRuntimeSha256': runner.digest(output / 'prepared-runtime.json'),
            'sameSourceAfterSession': unchanged, 'scope': 'Complete unpacked suite and requested actual AppImage mounted mode in one successfully closed private session; mounted two-browser acceptance requires both raw product matrices and cleanup proof',
            'appImageStageSha256': runner.digest(output / 'appimage-stage.json') if (output / 'appimage-stage.json').is_file() else None,
            'appImageMountedSmoke': appimage_check['passed'], 'appImageDualBrowserAcceptance': passed and dual_accepted,
            'm6DisabledRequested': requested_disabled, 'm6DisabledPolicyRoundtripAcceptance': passed and requested_disabled and disabled['status'] == 'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP',
            'm6DisabledRuntimeSha256': disabled['runtimeSha256'], 'm6DisabledControllerSha256': disabled['controllerSha256'],
            'm6DisabledGateSha256': disabled['gateSha256'], 'm6DisabledPreparationSha256': disabled['preparationSha256'], 'm6Disabled': disabled,
            'appImageAcceptance': False, 'uiRendererSandboxAccepted': False})
        return 0 if passed else 2
    if args.engine_auth_stdin:
        message = sys.stdin.buffer.readline(16385)
        if len(message) > 16384: raise RuntimeError('ENGINE_AUTH_PIPE_MESSAGE_TOO_LARGE')
        token = json.loads(message or b'{}').get('engineToken', '')
        if token: os.environ['XRAY_ENGINE_GITHUB_TOKEN'] = token
    runner = shared()
    if args.mode == 'record': runner.record(); return 0
    if args.mode == 'prepare': return prepare(runner)
    lifecycle = runner.linux_lifecycle_module().LinuxLifecycle(runner)
    code = runner.validate(prepared_runtime_report=runner.OUT / 'prepared-runtime.json', lifecycle=lifecycle)
    if code != 0:
        runner.write('appimage-stage.json', {'status': 'NOT_RUN_UNPACKED_GATE_FAILED', 'appImageDualBrowserAcceptance': False})
        return code
    code = appimage_stage().run_after_unpacked(runner)
    if code != 0: return code
    roundtrip = load('xray_m6_linux_same_session', ROOT / 'scripts/xray-cross-platform/m6/compatibility/linux/roundtrip-ci.py')
    code = roundtrip.run_in_session(runner)
    if code != 0 or not requested_disabled: return code
    disabled = load('xray_m6_linux_disabled_same_session', ROOT / 'scripts/xray-cross-platform/m6/compatibility/disabled-linux/ci.py')
    return disabled.run_in_session(runner)


if __name__ == '__main__': raise SystemExit(main())
