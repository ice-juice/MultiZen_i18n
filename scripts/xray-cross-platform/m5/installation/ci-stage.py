"""Sequential AppImage mounted mode after the complete shared unpacked gate.

Called only by the explicit M5 runner inside its existing private desktop.
Reuses the existing matrices in explicit dual mode; shared phase counts stay fixed.
"""
import hashlib
import importlib.util
import os
from pathlib import Path
import re
import subprocess
import sys

BASE = Path(__file__).resolve().parent
ROOT = BASE.parents[3]
_spec = importlib.util.spec_from_file_location('appimage_ci_owned_identity', BASE / 'support.py')
_owned = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(_owned)
_budget_spec = importlib.util.spec_from_file_location('appimage_ci_budget', BASE / 'budgets.py')
BUDGET = importlib.util.module_from_spec(_budget_spec); _budget_spec.loader.exec_module(BUDGET)
SOURCE_FILES = ['scripts/xray-cross-platform/m5/installation/' + name for name in
                ('ci-stage.py', 'run-appimage.py', 'mounted-policy.py', 'support.py', 'smoke-mounted.mjs', 'budgets.py')]


def need(value, code):
    if not value: raise RuntimeError(code)


def validate_predecessors(gate, lifecycle, matrices, identity):
    need(gate.get('status') == 'PASS_LINUX_UNPACKED_PRODUCT' and gate.get('checks')
         and all(row.get('passed') is True for row in gate['checks']), 'COMPLETE_UNPACKED_GATE_REQUIRED')
    need(all(gate.get(key) == identity[key] for key in ('platformKey', 'sourceCommit', 'runId', 'runAttempt')),
         'SAME_UNPACKED_RUN_REQUIRED')
    need(lifecycle.get('status') == 'PASS_LINUX_LIFECYCLE_GATES' and lifecycle.get('globalPolicyChanged') is False,
         'UNPACKED_LIFECYCLE_CLEANUP_REQUIRED')
    need(set(matrices) == {'product', 'shared'}, 'BOTH_UNPACKED_MATRICES_REQUIRED')
    for matrix in matrices.values():
        sandbox = matrix['linuxSandbox']
        need(sandbox['status'] == 'PASS_LINUX_ENGINE_SANDBOX', 'COMPLETE_UNPACKED_SANDBOX_REQUIRED')
        if sandbox['strategy'] == 'scoped-apparmor':
            policy = sandbox['apparmor']
            need(policy['status'] == 'PASS_TASK_APPARMOR_LIFECYCLE' and policy['cleanup']['confirmed'] is True
                 and policy['worker']['cleanup']['confirmed'] is True, 'CANONICAL_CLOAK_POLICY_MUST_FINISH_FIRST')
        else:
            need(sandbox['strategy'] == 'native-userns' and sandbox['apparmor'] is None, 'UNPACKED_SANDBOX_ROUTE_INVALID')


def validate_mounted(report, identity, candidate_sha, frozen, dual=False):
    need(report.get('status') == ('PASS_APPIMAGE_MOUNTED_DUAL_BROWSER' if dual else 'PASS_APPIMAGE_MOUNTED_SMOKE'), 'MOUNTED_ACCEPTANCE_NOT_PASSED')
    need(all(report.get(key) == value for key, value in identity.items()), 'MOUNTED_RUN_OR_PRIVATE_SESSION_MISMATCH')
    need(report['candidateSha256'] == candidate_sha and report.get('appImageDualBrowserAcceptance') is dual,
         'MOUNTED_CANDIDATE_OR_ACCEPTANCE_SCOPE_MISMATCH')
    for field, filename in [('productSmokeArtifact', 'product-smoke.json'), ('mountedEnvironmentArtifact', 'mounted-environment.json')]:
        need(report[field]['fileName'] == filename and re.fullmatch('[0-9a-f]{64}', report[field]['sha256']),
             'MOUNTED_CHILD_ARTIFACT_BINDING_REQUIRED')
    need(len(report.get('checks', [])) == 2 and all(row['passed'] is True for row in report['checks'])
         and {row['name'] for row in report['checks']} == {'actual_readonly_appimage_mount_and_payload', 'desktop_equivalent_apprun_cold_start'},
         'MOUNT_AND_DESKTOP_BOTH_REQUIRED')
    need(report['fusePrerequisites']['status'] == 'PASS_FUSE_PREREQUISITES' and report['cleanupErrors'] == []
         and report['mountCleanup']['confirmed'] is True and report['mountCleanup']['forcedUnmount'] is False
         and report['harnessCleanup']['confirmed'] is True and report['productCleanup']['confirmed'] is True
         and not report['productCleanup'].get('forced') and report['sourcePackageUnchanged'] is True,
         'MOUNTED_INPUT_OR_CLEANUP_NOT_CONFIRMED')
    policy = report['mountedPolicy']
    if policy['required']:
        need(policy['cleanupConfirmed'] is True and policy['nestedPolicyChangesAllowed'] is False
             and policy['finished']['status'] == 'PASS_MOUNTED_ELECTRON_POLICY_LIFECYCLE'
             and policy['finished']['cleanup']['confirmed'] is True, 'MOUNTED_POLICY_NOT_FINISHED')
        finished = policy['finished']; active = finished['active']; compiled = finished['compiledPolicy']
        before, loaded = finished['kernelBefore'], finished['kernelAfterLoad']
        profile = _owned.profile_name(report['taskRunId'])
        need(compiled['status'] == 'PASS_SINGLE_COMPILED_POLICY' and compiled['profileName'] == profile == finished['profile']
             and compiled == active['compiledPolicy'] and compiled['sourceTextSha256'] == active['fileIdentity']['sha256']
             and re.fullmatch('[0-9a-f]{64}', compiled['compiledSha256']) and type(compiled['compiledBytes']) is int
             and 0 < compiled['compiledBytes'] <= 2 * 1024 * 1024 and type(compiled['interfaceVersion']) is int,
             'MOUNTED_COMPILED_POLICY_SOURCE_MISMATCH')
        need(loaded == active['kernelIdentity'] and loaded['loaded'] == [{'name': profile, 'mode': 'unconfined'}]
             and loaded['policy']['name'] == profile and loaded['policy']['mode'] == 'unconfined'
             and loaded['policy']['attach'] in (active['attachPath'], '<unknown>')
             and re.fullmatch('[0-9a-f]{64}', compiled['kernelProfileSha256'])
             and loaded['policy']['sha256'] == compiled['kernelProfileSha256'], 'MOUNTED_COMPILED_KERNEL_POLICY_MISMATCH')
        need(before['loaded'] == [] and before['policy'] is None
             and finished['initialRevision'] == before['revision'] and loaded['revision'] == before['revision'] + 1
             and finished['finalRevision'] == loaded['revision'] + 1, 'MOUNTED_POLICY_REVISION_MISMATCH')
    need(all(frozen.get(name) == value for name, value in report['sourceSha256'].items())
         and all(name in report['sourceSha256'] for name in SOURCE_FILES[1:]), 'FROZEN_MOUNTED_VALIDATION_SOURCE_REQUIRED')
    if dual:
        need(report['matrixReport']['fileName'] == 'product-matrices.json'
             and re.fullmatch('[0-9a-f]{64}', report['matrixReport']['sha256']), 'MOUNTED_MATRIX_REPORT_REQUIRED')


def validate_matrix_artifact(mounted, identity, candidate_sha, frozen, directory):
    spec = importlib.util.spec_from_file_location('mounted_matrix_final_gate', BASE / 'matrix-controller.py')
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    path = directory / 'product-matrices.json'
    need(path.is_file() and not path.is_symlink() and _owned.digest(path) == mounted['matrixReport']['sha256'], 'MOUNTED_MATRIX_ARTIFACT_CHANGED')
    module.validate_report(_owned.read(path), mounted, identity, candidate_sha, frozen, directory)


def run_after_unpacked(runner):
    mode = BUDGET.mode(os.environ); dual = mode == 'dual-browser'; budget = BUDGET.limits(mode)
    identity = {'platformKey': runner.KEY, 'sourceCommit': os.environ['GITHUB_SHA'], 'runId': os.environ['GITHUB_RUN_ID'],
                'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'], 'sessionId': os.environ.get('XRAY_M5_SESSION_ID')}
    report = {'schemaVersion': 1, 'status': 'FAIL_APPIMAGE_MOUNTED_DUAL_BROWSER_STAGE' if dual else 'FAIL_APPIMAGE_MOUNTED_SMOKE_STAGE', **identity, 'checks': [],
              'normalPackageInvocations': 1, 'repackageInvocations': 0, 'appImageDualBrowserAcceptance': False, 'mode': mode, 'timeBudget': budget,
              'scope': 'Same normal package/private desktop and complete owned cleanup; original ordinary22/shared9 and engine sandbox additionally required in dual-browser mode.'}
    child = None
    try:
        need(runner.PRODUCT_PHASE == 'm5' and runner.LINUX and sys.platform == 'linux', 'EXPLICIT_NATIVE_M5_REQUIRED')
        before = runner.read(runner.OUT / 'environment.json'); frozen = before['sourceSha256']
        need(runner.sources() == frozen and identity['sourceCommit'] == before['sourceCommit'], 'SOURCE_CHANGED_BEFORE_APPIMAGE')
        context = runner.read(runner.OUT / 'session-context.json')
        need(context['status'] == 'READY_PRIVATE_DESKTOP_SESSION' and identity['sessionId'] == context['sessionId']
             and context['display'] == os.environ.get('DISPLAY')
             and context['dbusAddressSha256'] == hashlib.sha256(os.environ.get('DBUS_SESSION_BUS_ADDRESS', '').encode()).hexdigest(),
             'SAME_EXISTING_PRIVATE_DESKTOP_REQUIRED')
        product_gate = runner.OUT / 'gate.json'
        validate_predecessors(runner.read(product_gate), runner.read(runner.OUT / 'linux-lifecycle.json'),
                              {name: runner.read(runner.OUT / name / (name + '.json')) for name in ('product', 'shared')}, identity)
        commands = runner.read(runner.OUT / 'commands.json')
        need(sum(row['name'] == 'build-product' and row['passed'] is True for row in commands) == 1
             and not any('repackage' in row['name'] for row in commands), 'ONE_NORMAL_PACKAGE_INVOCATION_REQUIRED')
        report['unpackedGateSha256'] = runner.digest(product_gate)
        report['linuxLifecycleSha256'] = runner.digest(runner.OUT / 'linux-lifecycle.json')
        candidate_path = runner.OUT / 'candidate.json'; candidate_sha = runner.digest(candidate_path)
        report['candidateSha256'] = candidate_sha
        report['checks'].append({'name': 'complete unpacked matrices and canonical profile release precede mount', 'passed': True})
        output = runner.OUT / 'appimage/mounted-smoke.json'; output.parent.mkdir(parents=True, exist_ok=False)
        argv = [sys.executable, str(BASE / 'run-appimage.py'), '--candidate', str(candidate_path), '--node', str(runner.NODE),
                '--output', str(output), '--apply-scoped-policy']
        if dual: argv += ['--dual-browser', '--engine-cache', str(runner.ENGINES)]
        # This wrapper owns only this child. Its SIGTERM handler attempts all
        # cleanup; timeout never becomes PASS and cannot silently hide a lease.
        with (runner.OUT / 'appimage-stage.log').open('xb') as stream:
            child = subprocess.Popen(argv, cwd=ROOT, stdin=subprocess.DEVNULL, stdout=stream, stderr=subprocess.STDOUT, start_new_session=True)
            controller_identity = _owned.process_identity(child.pid)
            report['controllerIdentity'] = controller_identity
            try: child.wait(timeout=budget['stageSeconds'])
            except subprocess.TimeoutExpired:
                need(_owned.same_process(controller_identity), 'APPIMAGE_CONTROLLER_IDENTITY_CHANGED')
                child.terminate()
                try: child.wait(timeout=120)
                except subprocess.TimeoutExpired: report['controllerCleanupUnconfirmed'] = True
                raise RuntimeError('BOUNDED_APPIMAGE_STAGE_TIMEOUT')
        report['controllerCleanupConfirmed'] = child.poll() is not None and not _owned.same_process(controller_identity)
        need(report['controllerCleanupConfirmed'], 'APPIMAGE_CONTROLLER_EXIT_UNCONFIRMED')
        need(child.returncode == 0 and output.is_file(), 'APPIMAGE_NATIVE_COMMAND_FAILED')
        mounted = runner.read(output); validate_mounted(mounted, identity, candidate_sha, frozen, dual=dual)
        if dual: validate_matrix_artifact(mounted, identity, candidate_sha, frozen, output.parent)
        for field in ('productSmokeArtifact', 'mountedEnvironmentArtifact'):
            child_report = output.parent / mounted[field]['fileName']
            need(child_report.is_file() and not child_report.is_symlink()
                 and runner.digest(child_report) == mounted[field]['sha256'], 'MOUNTED_CHILD_REPORT_CHANGED')
        need(runner.digest(candidate_path) == candidate_sha and runner.digest(product_gate) == report['unpackedGateSha256']
             and runner.sources() == frozen, 'UPSTREAM_EVIDENCE_OR_SOURCE_CHANGED_BY_APPIMAGE')
        report.update(mountedSmokeSha256=runner.digest(output), artifactSha256=mounted['artifactSha256'],
                      sourceSha256={name: frozen[name] for name in SOURCE_FILES})
        report['checks'].append({'name': 'actual mount desktop and all owned cleanup passed', 'passed': True})
        report['status'] = 'PASS_APPIMAGE_MOUNTED_DUAL_BROWSER_STAGE' if dual else 'PASS_APPIMAGE_MOUNTED_SMOKE_STAGE'
        report['appImageDualBrowserAcceptance'] = mounted['appImageDualBrowserAcceptance']
    except Exception as error:
        report['error'] = {'type': type(error).__name__, 'message': str(error)}
    finally:
        if child is not None: report['controllerExitCode'] = child.poll()
        runner.write('appimage-stage.json', report)
    return 0 if report['status'] in ('PASS_APPIMAGE_MOUNTED_DUAL_BROWSER_STAGE', 'PASS_APPIMAGE_MOUNTED_SMOKE_STAGE') else 2


def validate_stage(report, mounted, identity, candidate_sha, frozen, mounted_sha, unpacked_sha):
    dual = report.get('mode') == 'dual-browser'
    if 'mode' in report: need(report['timeBudget'] == BUDGET.limits(report['mode']), 'EXACT_MOUNTED_STAGE_BUDGET_REQUIRED')
    need(report.get('status') == ('PASS_APPIMAGE_MOUNTED_DUAL_BROWSER_STAGE' if dual else 'PASS_APPIMAGE_MOUNTED_SMOKE_STAGE')
         and all(report.get(key) == value for key, value in identity.items()), 'SAME_RUN_APPIMAGE_STAGE_REQUIRED')
    need(report['normalPackageInvocations'] == 1 and report['repackageInvocations'] == 0
         and report['appImageDualBrowserAcceptance'] is dual and report['controllerExitCode'] == 0
         and report['controllerCleanupConfirmed'] is True,
         'NORMAL_PACKAGE_AND_CLOSED_STAGE_REQUIRED')
    need(report['mountedSmokeSha256'] == mounted_sha and report['unpackedGateSha256'] == unpacked_sha
         and report['candidateSha256'] == candidate_sha and report['artifactSha256'] == mounted['artifactSha256'],
         'APPIMAGE_STAGE_EVIDENCE_BINDING_MISMATCH')
    need(len(report['checks']) == 2 and all(row['passed'] is True for row in report['checks'])
         and report['sourceSha256'] == {name: frozen[name] for name in SOURCE_FILES}, 'COMPLETE_FROZEN_APPIMAGE_STAGE_REQUIRED')
    validate_mounted(mounted, identity, candidate_sha, frozen, dual=dual)
    if dual:
        validate_matrix_artifact(mounted, identity, candidate_sha, frozen,
            ROOT / 'scripts/xray-cross-platform/evidence/m5/product-ci' / identity['platformKey'] / 'appimage')
