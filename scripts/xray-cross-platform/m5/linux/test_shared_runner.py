"""Pure routing/contract tests plus existing M4 child-environment regressions."""
import os
import copy
import hashlib
import importlib.util
import json
from pathlib import Path
import runpy
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[4]
RUNNER = ROOT / 'scripts/xray-cross-platform/m4/run-product-ci.py'


class SharedRunner(unittest.TestCase):
    def load(self, target, phase=None):
        values = {'PRODUCT_PLATFORM': target, 'XRAY_ENGINE_GITHUB_TOKEN': ''}
        with patch.dict(os.environ, values):
            previous = os.environ.pop('PRODUCT_PHASE', None)
            try:
                if phase is not None: os.environ['PRODUCT_PHASE'] = phase
                return runpy.run_path(str(RUNNER))
            finally:
                if previous is not None: os.environ['PRODUCT_PHASE'] = previous

    def test_default_mac_and_windows_keep_m4_paths_and_modes(self):
        for target in ('darwin-arm64', 'darwin-x64', 'win32-x64'):
            module = self.load(target)
            with self.subTest(target=target):
                self.assertEqual(module['PRODUCT_PHASE'], 'm4')
                self.assertFalse(module['LINUX'])
                self.assertEqual(module['MAC'], target.startswith('darwin-'))
                self.assertEqual(module['OUT'], ROOT / 'scripts/xray-cross-platform/evidence/m4/product-ci' / target)
                self.assertTrue(module['TASK'].is_relative_to(ROOT / 'scripts/xray-cross-platform/m4/.runtime'))

    def test_linux_requires_explicit_real_m5_phase(self):
        for target in ('linux-x64', 'linux-arm64'):
            module = self.load(target, 'm5')
            self.assertTrue(module['LINUX']); self.assertTrue(module['POSIX']); self.assertFalse(module['MAC'])
            self.assertTrue(module['OUT'].is_relative_to(ROOT / 'scripts/xray-cross-platform/evidence/m5'))
            self.assertTrue(module['TASK'].is_relative_to(ROOT / 'scripts/xray-cross-platform/m5/.runtime'))
            refused = self.load(target)
            # This routing test must reach the phase guard even on a test-only
            # Python host that deliberately has no native build Node installed.
            with patch.dict(refused['identity'].__globals__, {'NODE': 'not-executed'}), self.assertRaisesRegex(AssertionError, 'phase/target'):
                refused['identity']()

    def test_linux_source_freeze_includes_d_and_transitive_helpers_without_generated_reports(self):
        module = self.load('linux-x64', 'm5'); function = module['sources']; scope = function.__globals__
        with tempfile.TemporaryDirectory(prefix='m5-source-inputs-') as directory:
            root = Path(directory); compat = root / 'scripts/xray-cross-platform/m6/compatibility'
            for name in ('linux', 'disabled-linux', 'disabled', 'posix'): (compat / name).mkdir(parents=True)
            dependencies = ['disabled-linux/ci.py', 'disabled-linux/helper.py', 'disabled-linux/run-linux.mjs',
                            'linux/roundtrip-policy.py', 'linux/baseline-ci.mjs', 'disabled/runtime-contract.mjs',
                            'posix/prepare-macos-baseline.mjs', 'posix/mac-baseline-ci.mjs', 'baseline-ci.mjs']
            for name in dependencies: (compat / name).write_text('original source', encoding='utf-8')
            def digest(path):
                return hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else 'unmaterialized static fixture'
            with patch.dict(scope, {'ROOT': root, 'DESKTOP': root / 'apps/desktop',
                                   'M4': root / 'scripts/xray-cross-platform/m4', 'M5': root / 'scripts/xray-cross-platform/m5',
                                   'APP_SOURCES': [], 'digest': digest}):
                before = function()
                for name in dependencies:
                    relative = (compat / name).relative_to(root).as_posix(); self.assertIn(relative, before)
                    (compat / name).write_text('changed source', encoding='utf-8')
                    self.assertNotEqual(function(), before)
                    (compat / name).write_text('original source', encoding='utf-8')
                for name in ('source-audit.json', 'linux/roundtrip-run-999.json', 'disabled-linux/preparation.json', 'posix/keychain-fixture-local-checks.json',
                             'disabled-linux/evidence/ci/linux-x64/preparation.json', 'disabled-linux/.runtime/session.json'):
                    path = compat / name; path.parent.mkdir(parents=True, exist_ok=True); path.write_text('{}', encoding='utf-8')
                self.assertEqual(function(), before)
                for name in ('contract.json', 'linux/roundtrip-contract.json', 'disabled/contract.json', 'disabled-linux/contract.json'):
                    self.assertIn((compat / name).relative_to(root).as_posix(), before)
                self.assertIn('scripts/xray-cross-platform/m0/platform-acceptance/configure-linux-sandbox.py', before)

    def test_m4_rejects_prepared_runtime_or_lifecycle_hooks_before_actions(self):
        for target in ('darwin-arm64', 'darwin-x64', 'win32-x64'):
            module = self.load(target); function = module['validate']; scope = function.__globals__
            scope['read'] = Mock(return_value={'node': {}}); scope['identity'] = Mock(return_value={})
            scope['run'] = Mock()
            with self.assertRaisesRegex(AssertionError, 'Linux-only'):
                function(prepared_runtime_report=Path('untrusted.json'))
            scope['run'].assert_not_called()

    def test_intel_mac_native_mapping_is_explicit(self):
        module = self.load('darwin-x64')
        self.assertEqual(module['TARGETS']['darwin-x64'], ('Darwin', 'x86_64'))
        self.assertEqual(module['TARGETS']['darwin-arm64'], ('Darwin', 'arm64'))

    def test_invalid_phase_is_rejected_before_output_paths_or_directory_creation(self):
        for phase in ('', 'M5', '../outside', 'm5/../../outside', '/tmp/outside', 'm4\\..\\outside'):
            with self.subTest(phase=phase), patch.object(Path, 'mkdir') as mkdir:
                with self.assertRaisesRegex(ValueError, 'PRODUCT_PHASE_MUST_BE_M4_OR_M5'):
                    self.load('linux-x64', phase)
                mkdir.assert_not_called()

    def test_linux_launch_gate_requires_two_bound_independent_observations(self):
        module = self.load('linux-x64', 'm5'); gate = module['linux_launch_gate']
        actor = {'kind': 'product-main', 'pid': 1234, 'start': '500'}
        args = ['<repo>/apps/desktop/release/product', '--inspect=0', '--remote-debugging-port=0']
        record = {'schemaVersion': 1, 'status': 'PASS_LINUX_ELECTRON_LAUNCH', 'actor': actor,
                  'spawn': {'source': 'ChildProcess.spawnargs', 'status': 'OBSERVED', 'pid': 1234, 'complete': True,
                            'args': args, 'sha256': hashlib.sha256(json.dumps(args, separators=(',', ':')).encode()).hexdigest(),
                            'originalSha256': 'a' * 64, 'originalBytes': 123},
                  'commandLine': {'source': 'Electron.app.commandLine.hasSwitch', 'status': 'OBSERVED', 'platform': 'linux',
                                  'pid': 1234, 'executable': args[0], 'timeoutMs': 5000,
                                  'switches': {name: False for name in module['LINUX_FORBIDDEN_ELECTRON_SWITCHES']}}}
        gate(record, [actor], 'apps/desktop/release/product')
        for group, field, bad in [('spawn', 'source', '/proc/cmdline'), ('spawn', 'complete', False),
                ('spawn', 'args', []), ('spawn', 'sha256', 'b' * 64), ('commandLine', 'pid', 999),
                ('commandLine', 'switches', {}), ('commandLine', 'status', 'FAIL')]:
            changed = copy.deepcopy(record); changed[group][field] = bad
            with self.subTest(group=group, field=field), self.assertRaises((AssertionError, KeyError)):
                gate(changed, [actor], 'apps/desktop/release/product')
        for name in module['LINUX_FORBIDDEN_ELECTRON_SWITCHES']:
            changed = copy.deepcopy(record); changed['spawn']['args'].append('--' + name)
            changed['spawn']['sha256'] = hashlib.sha256(json.dumps(changed['spawn']['args'], separators=(',', ':')).encode()).hexdigest()
            with self.subTest(switch=name), self.assertRaises(AssertionError): gate(changed, [actor], 'apps/desktop/release/product')
        with self.assertRaises(AssertionError): gate(record, [{**actor, 'start': '501'}], 'apps/desktop/release/product')


class DisabledIntegration(unittest.TestCase):
    """Synthetic report fixtures test integration only, never native acceptance."""
    def setUp(self):
        spec = importlib.util.spec_from_file_location('m5_disabled_integration', ROOT / 'scripts/xray-cross-platform/m5/run-linux-ci.py')
        self.entry = importlib.util.module_from_spec(spec); spec.loader.exec_module(self.entry)
        self.temporary = tempfile.TemporaryDirectory(prefix='m5-disabled-integration-'); self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name); self.out = self.root / 'scripts/xray-cross-platform/evidence/m5/product-ci/linux-x64'
        self.out.mkdir(parents=True)
        self.environment = {'XRAY_M6_LINUX_DISABLED': '1', 'XRAY_M6_LINUX_ROUNDTRIP': '1', 'XRAY_M5_APPIMAGE_MODE': 'dual-browser',
                            'PRODUCT_PHASE': 'm5', 'PRODUCT_PLATFORM': 'linux-x64', 'GITHUB_SHA': 'b' * 64,
                            'GITHUB_RUN_ID': '123', 'GITHUB_RUN_ATTEMPT': '1'}
        self.env_patch = patch.dict(os.environ, self.environment, clear=True); self.env_patch.start(); self.addCleanup(self.env_patch.stop)
        self.root_patch = patch.object(self.entry, 'ROOT', self.root); self.root_patch.start(); self.addCleanup(self.root_patch.stop)
        self.before = {'sourceCommit': 'b' * 64, 'sourceSha256': {'source.py': 'f' * 64}}
        self.runner = SimpleNamespace(OUT=self.out, KEY='linux-x64', read=lambda path: json.loads(path.read_text(encoding='utf-8')),
            digest=lambda path: hashlib.sha256(path.read_bytes()).hexdigest(), sources=Mock(return_value=self.before['sourceSha256']),
            need=lambda value, reason: self.assertTrue(value, reason), write=lambda name, value: self.write(self.out / name, value))
        identity = {'platformKey': 'linux-x64', 'sourceCommit': 'b' * 64, 'runId': '123', 'runAttempt': '1', 'disabledCommit': 'd' * 64}
        runtime_identity = {**identity, 'sessionId': 'private-one', 'cleanupErrors': [], 'privateSessionClosure': 'DEFERRED_TO_M5_OUTER_GATE'}
        self.prepared = {'status': 'PASS_M5_PREPARED_RUNTIME'}
        self.context = {'status': 'READY_PRIVATE_DESKTOP_SESSION', 'sessionId': 'private-one'}
        self.session = {'status': 'PASS_PRIVATE_DESKTOP_WRAPPER', 'sessionId': 'private-one', 'outerLauncherExitCode': 0,
                        'cleanup': {'keyringStopped': True, 'forced': False}}
        self.preparation = {**identity, 'kind': 'M6_DECLARED_LINUX_DISABLED_PACKAGE_PREPARATION', 'status': 'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION'}
        self.raw = {**runtime_identity, 'result': 'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP', 'taskRunId': 'owned-task',
                    'fixtureReclamation': {'confirmed': True}, 'sourceGuardsVerified': True,
                    'stages': [{'name': name, 'packageRole': role, 'result': 'PASS_DISABLED_POLICY_STAGE',
                                'leaseReleaseStatus': 'CONFIRMED', 'leaseCleanup': {'confirmed': True}}
                               for name, role in [('B-create', 'B'), ('D-disabled', 'D'), ('B-restored', 'B')]]}
        self.controller = {**runtime_identity, 'kind': 'M6_LINUX_DISABLED_CONTROLLER', 'status': 'PASS_M6_LINUX_CONTROLLER', 'scenario': 'B-D-B',
            'taskRunId': 'owned-task', 'harnessExitCode': 0, 'harnessStopped': True, 'fixtureCleanupConfirmed': True,
            'policyCleanupConfirmed': True, 'inputsAndSourcesUnchanged': True, 'sourceSha256': self.before['sourceSha256'],
            'actorOrder': {'status': 'PASS_LOGICAL_ACTOR_LEASE_ORDER', 'current': None,
                           'completed': [{'stage': row['name']} for row in self.raw['stages']]}}
        self.gate = {**runtime_identity, 'kind': 'M6_SAME_SESSION_LINUX_DISABLED_POLICY_ROUNDTRIP_GATE', 'status': 'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP',
                    'checks': [{'name': 'synthetic fixture', 'passed': True}], 'fixtureReclamation': {'confirmed': True},
                    'policyCleanupConfirmed': True, 'inputsAndSourcesUnchanged': True, 'sourceSha256': self.before['sourceSha256']}
        self.preparation_path = self.root / 'scripts/xray-cross-platform/m6/compatibility/disabled-linux/evidence/ci/linux-x64/preparation.json'
        self.publish()

    def write(self, path, value):
        path.parent.mkdir(parents=True, exist_ok=True); path.write_text(json.dumps(value) + '\n', encoding='utf-8')

    def publish(self):
        self.write(self.out / 'prepared-runtime.json', self.prepared)
        self.preparation['m5PreparedRuntimeSha256'] = self.context['preparedProofSha256'] = self.runner.digest(self.out / 'prepared-runtime.json')
        self.write(self.out / 'session-context.json', self.context)
        self.session['sessionContextSha256'] = self.runner.digest(self.out / 'session-context.json')
        self.write(self.out / 'private-session.json', self.session)
        self.write(self.preparation_path, self.preparation)
        self.raw['preparationSha256'] = self.gate['preparationSha256'] = self.runner.digest(self.preparation_path)
        self.write(self.out / 'm6-disabled/runtime.json', self.raw)
        self.write(self.out / 'm6-disabled/controller.json', self.controller)
        for name in ('runtime', 'controller'): self.gate[name + 'Sha256'] = self.runner.digest(self.out / 'm6-disabled' / (name + '.json'))
        self.write(self.out / 'm6-disabled/gate.json', self.gate)

    def result(self, code=0):
        return self.entry.disabled_evidence(self.runner, self.before, self.session, code)

    def test_complete_original_reports_bind_all_three_hashes_and_final_session(self):
        result = self.result(); self.assertEqual(result['status'], 'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP')
        self.assertTrue(result['checks']); self.assertTrue(all(row['passed'] for row in result['checks']))
        for name in ('runtime', 'controller', 'gate'):
            self.assertEqual(result[name + 'Sha256'], self.runner.digest(self.out / 'm6-disabled' / (name + '.json')))

    def test_changed_runtime_controller_or_gate_binding_cannot_pass(self):
        for name in ('runtime', 'controller', 'gate'):
            self.publish(); path = self.out / 'm6-disabled' / (name + '.json'); value = self.runner.read(path)
            value['runtimeSha256' if name == 'gate' else 'changedAfterGate'] = '0' * 64
            self.write(path, value)
            with self.subTest(name=name): self.assertEqual(self.result()['status'], 'FAIL')

    def test_each_requested_original_is_required_even_when_parent_exit_is_zero(self):
        for path in [self.out / 'm6-disabled' / (name + '.json') for name in ('runtime', 'controller', 'gate')] + [self.preparation_path]:
            self.publish(); path.unlink()
            with self.subTest(path=path.name): self.assertEqual(self.result()['status'], 'FAIL')

    def test_rehashed_reports_still_require_exact_identity_stage_cleanup_and_source(self):
        cases = [('raw', 'sourceCommit', 'other'), ('raw', 'sessionId', 'other'), ('raw', 'stages', []),
                 ('raw', 'sourceGuardsVerified', False), ('controller', 'harnessExitCode', None),
                 ('controller', 'forcedHarnessCleanup', True), ('controller', 'forcedActorCleanup', [{'pid': 1}]),
                 ('controller', 'actorOrder', {'status': 'PASS_LOGICAL_ACTOR_LEASE_ORDER', 'completed': [], 'current': None}),
                 ('controller', 'taskRunId', 'other'), ('gate', 'checks', []), ('gate', 'cleanupErrors', ['unconfirmed']),
                 ('gate', 'sourceSha256', {}), ('preparation', 'runAttempt', '2'), ('preparation', 'disabledCommit', 'other')]
        originals = {name: copy.deepcopy(getattr(self, name)) for name in ('raw', 'controller', 'gate', 'preparation')}
        for report, key, bad in cases:
            for name, value in originals.items(): setattr(self, name, copy.deepcopy(value))
            getattr(self, report)[key] = bad; self.publish()
            with self.subTest(report=report, field=key): self.assertEqual(self.result()['status'], 'FAIL')
        for name, value in originals.items(): setattr(self, name, copy.deepcopy(value))
        self.publish(); self.runner.sources.return_value = {'source.py': 'changed'}
        self.assertEqual(self.result()['status'], 'FAIL')

    def test_final_session_must_close_normally_and_match_the_original_context(self):
        original = copy.deepcopy(self.session)
        for key, bad in [('outerLauncherExitCode', None), ('status', 'FAIL'), ('sessionId', 'other'),
                         ('sessionContextSha256', 'changed'), ('cleanup', {'keyringStopped': True, 'forced': True})]:
            self.session = {**original, key: bad}
            with self.subTest(field=key): self.assertEqual(self.result()['status'], 'FAIL')
        self.session = original; self.assertEqual(self.result(2)['status'], 'FAIL')

    def test_disabled_zero_needs_no_d_reports(self):
        with patch.dict(os.environ, {'XRAY_M6_LINUX_DISABLED': '0'}), patch.object(self.runner, 'read') as read:
            result = self.result(); self.assertEqual(result['status'], 'NOT_REQUESTED'); read.assert_not_called()
            self.assertIsNone(result['runtimeSha256']); self.assertIsNone(result['controllerSha256']); self.assertIsNone(result['gateSha256'])

    def test_invalid_d_mode_is_refused_before_runner_or_desktop_actions(self):
        for changes in ({'XRAY_M6_LINUX_DISABLED': 'yes'}, {'XRAY_M6_LINUX_ROUNDTRIP': '0'}, {'XRAY_M5_APPIMAGE_MODE': 'smoke'}):
            for mode in ('record', 'prepare', 'session', 'validate'):
                with self.subTest(changes=changes, mode=mode), patch.dict(os.environ, changes), patch.object(self.entry, 'shared') as shared, patch.object(self.entry, 'load') as load:
                    with self.assertRaises(RuntimeError): self.entry.main([mode])
                    shared.assert_not_called(); load.assert_not_called()

    def test_validate_runs_unpacked_mounted_abab_d_in_order_and_preserves_failure(self):
        for codes, wanted in [((2, 0, 0, 0), ['unpacked']), ((0, 3, 0, 0), ['unpacked', 'mounted']),
                              ((0, 0, 4, 0), ['unpacked', 'mounted', 'abab']), ((0, 0, 0, 5), ['unpacked', 'mounted', 'abab', 'd']),
                              ((0, 0, 0, 0), ['unpacked', 'mounted', 'abab', 'd'])]:
            calls = []; runner = Mock(OUT=self.out)
            def call(name, code): calls.append(name); return code
            runner.validate.side_effect = lambda **_kwargs: call('unpacked', codes[0])
            stage = SimpleNamespace(run_after_unpacked=lambda _runner: call('mounted', codes[1]))
            hooks = [SimpleNamespace(run_in_session=lambda _runner: call('abab', codes[2])),
                     SimpleNamespace(run_in_session=lambda _runner: call('d', codes[3]))]
            with self.subTest(codes=codes), patch.object(self.entry, 'shared', return_value=runner), patch.object(self.entry, 'appimage_stage', return_value=stage), patch.object(self.entry, 'load', side_effect=hooks):
                self.assertEqual(self.entry.main(['validate']), next((code for code in codes if code), 0)); self.assertEqual(calls, wanted)

    def test_outer_m5_gate_persists_hashes_and_cannot_accept_success_exit_without_d(self):
        self.write(self.out / 'environment.json', self.before)
        self.write(self.out / 'electron-runtime.json', {'relativeExecutable': 'electron', 'relativeSqliteModule': 'sqlite'})
        self.write(self.out / 'gate.json', {key: value for key, value in self.preparation.items() if key in ('sourceCommit', 'platformKey', 'runId', 'runAttempt')}
                   | {'status': 'PASS_LINUX_UNPACKED_PRODUCT', 'checks': [{'passed': True}]})
        self.write(self.out / 'appimage-stage.json', {'mode': 'dual-browser', 'appImageDualBrowserAcceptance': True})
        self.write(self.out / 'appimage/mounted-smoke.json', {}); self.write(self.out / 'candidate.json', {})
        stage = SimpleNamespace(BUDGET=SimpleNamespace(mode=lambda _env: 'dual-browser'), validate_stage=Mock())
        with patch.object(self.entry, 'shared', return_value=self.runner), patch.object(self.entry, 'appimage_stage', return_value=stage), patch.object(self.entry, 'load', return_value=SimpleNamespace(main=lambda _args: 0)):
            self.assertEqual(self.entry.main(['session']), 0)
            result = self.runner.read(self.out / 'm5-gate.json'); self.assertTrue(result['m6DisabledPolicyRoundtripAcceptance'])
            for name in ('Runtime', 'Controller', 'Gate'):
                self.assertEqual(result['m6Disabled' + name + 'Sha256'], self.runner.digest(self.out / 'm6-disabled' / (name.lower() + '.json')))
            (self.out / 'm6-disabled/runtime.json').unlink()
            self.assertEqual(self.entry.main(['session']), 2)
            result = self.runner.read(self.out / 'm5-gate.json'); self.assertEqual(result['status'], 'FAIL')
            self.assertFalse(result['m6DisabledPolicyRoundtripAcceptance'])

    def test_workflow_preserves_smoke_budget_and_prepares_d_before_session(self):
        workflow = (ROOT / '.github/workflows/xray-linux-product.yml').read_text(encoding='utf-8')
        self.assertIn("inputs.appimage_mode == 'smoke' && 175 || 300", workflow)
        self.assertIn("XRAY_M6_LINUX_DISABLED: ${{ inputs.appimage_mode == 'smoke' && '0' || '1' }}", workflow)
        self.assertLess(workflow.index('m5/run-linux-ci.py prepare'), workflow.index('disabled-linux/ci.mjs prepare'))
        self.assertLess(workflow.index('disabled-linux/ci.mjs prepare'), workflow.index('m5/run-linux-ci.py session'))
        self.assertIn('xray-m6-linux-disabled-preparation-${{ matrix.platform }}-${{ github.run_attempt }}', workflow)
        self.assertIn('scripts/xray-cross-platform/evidence/m5/product-ci/${{ matrix.platform }}/package/app-update.yml', workflow)
        self.assertNotIn('/**/*.yml', workflow)


if __name__ == '__main__': unittest.main()
