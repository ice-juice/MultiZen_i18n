"""Pure shared-guard, ledger and mounted integration contracts. No native launch."""
import copy
import io
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

BASE = Path(__file__).resolve().parent


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module); return module


M = load('tested_matrix_controller', BASE / 'matrix-controller.py')
P = M.P
UUID = '9a21d7b1-7d05-4e2a-9e38-a04dfb5c636f'


def binary(name, body):
    def string(code, text):
        raw = text.encode() + b'\0'; return bytes([code]) + len(raw).to_bytes(2, 'little') + raw
    return string(4, 'version') + b'\x02\x09\0\0\0' + string(4, 'profile') + b'\x07' + string(5, name) + b'\x06' + len(body).to_bytes(4, 'little') + body + b'\x08'


class Kernel:
    def __init__(self):
        self.revision = 10; self.policies = {}; self.files = {}; self.inode = 100
        self.calls = []; self.locked = False; self.jump = False; self.attached = set()


class Ops:
    def __init__(self, kernel, name, attach):
        self.k, self.attach = kernel, attach; self.created = False; self.compiled = None
        self.profile_spec = P.ProfileSpec(name, lambda path: 'profile ' + name + ' "' + path + '" { userns, }\n')
    def acquire_lock(self): self.k.locked = True
    def verify_lock(self): P.need(self.k.locked, 'NO_LOCK')
    def verify_inputs(self): self.verify_lock()
    def profile_exists(self): return self.profile_spec.name in self.k.files
    def creation_started(self): return self.created
    def kernel_state(self):
        value = self.k.policies.get(self.profile_spec.name)
        return {'revision': self.k.revision, 'loaded': [{'name': self.profile_spec.name, 'mode': 'unconfined'}] if value else [], 'policy': copy.deepcopy(value)}
    def syntax_check(self, body):
        self.compiled = P.compiled_policy_proof(binary(self.profile_spec.name, body), body, self.profile_spec.name)
        return self.compiled
    def create_profile(self, body):
        self.created = True; self.k.inode += 1
        self.k.files[self.profile_spec.name] = {'inode': self.k.inode, 'device': 1, 'uid': 0, 'gid': 0, 'mode': 0o644,
                                               'bytes': len(body), 'sha256': P.sha(body)}
        self.k.calls.append(('create', self.profile_spec.name)); return self.current_file_identity()
    def current_file_identity(self): return copy.deepcopy(self.k.files[self.profile_spec.name])
    def load_profile(self):
        self.k.calls.append(('add', self.profile_spec.name)); self.k.revision += 2 if self.k.jump else 1
        self.k.policies[self.profile_spec.name] = {'name': self.profile_spec.name, 'mode': 'unconfined', 'attach': '<unknown>',
            'sha256': self.compiled['kernelProfileSha256'], 'inode': self.k.inode + 1000, 'directory': self.profile_spec.name + '.' + str(self.k.inode)}
    def observe_browser(self, pid, start): return {'pid': pid, 'start': start, 'apparmorLabel': self.profile_spec.name + ' (unconfined)'}
    def process_stopped(self, pid, start): return pid not in self.k.attached
    def active_attached(self): return list(self.k.attached)
    def unload_profile(self):
        self.k.calls.append(('remove', self.profile_spec.name)); del self.k.policies[self.profile_spec.name]; self.k.revision += 1
    def remove_profile(self): del self.k.files[self.profile_spec.name]


class CoordinatedLeases(unittest.TestCase):
    def setUp(self):
        self.k = Kernel(); self.authority = P.RevisionLedger('/repo')
        name = M.S.profile_name(UUID); self.eops = Ops(self.k, name, '/repo/挂载 路径/.mount_test/electron')
        self.eops.acquire_lock(); self.e = P.PolicyLease(self.eops, self.eops.attach, self.authority, 'electron')
    def cloak(self, role):
        ops = Ops(self.k, P.PROFILE, '/repo/cache/' + role + '/**/chrome')
        return P.PolicyLease(ops, ops.attach, self.authority, role)
    def completed(self):
        self.e.start(); cleanup = {}
        for role in ('product', 'shared'):
            lease = self.cloak(role); lease.start(); self.e.observe(20, '200'); lease.observe(21, '201')
            cleanup[role] = lease.cleanup()
        cleanup['electron'] = self.e.cleanup()
        return {'status': 'PASS_MOUNTED_MATRIX_POLICY', 'workerExitCode': 0, 'cleanupErrors': [],
                'workerIdentity': {'pid': 45, 'start': '5678', 'uid': 0}, 'controllerCleanupErrors': [],
                'suites': ['product', 'shared'], 'cleanup': cleanup, 'ledger': self.authority.report()}
    def test_six_exact_revisions_reuse_per_profile_guards_and_survive_portable_report(self):
        report = self.completed(); M.validate_ledger(report, UUID)
        self.assertEqual(report['ledger']['finalRevision'], 16); self.assertFalse(self.k.files); self.assertFalse(self.k.policies)
        self.assertEqual(P.PROFILE, 'multizen-cloakbrowser')
        self.assertIn('<repo>/挂载 路径', json.dumps(report, ensure_ascii=False))
        M.validate_ledger(json.loads(json.dumps(report)), UUID)
    def test_unrelated_revision_stops_observation_and_never_unloads_unknown_state(self):
        self.e.start(); cloak = self.cloak('product'); cloak.start(); self.k.revision += 1
        with self.assertRaisesRegex(RuntimeError, 'UNEXPECTED_NAMESPACE_REVISION'): self.e.observe(20, '200')
        self.authority.aborting = True
        with self.assertRaisesRegex(RuntimeError, 'UNEXPECTED_NAMESPACE_REVISION'): cloak.cleanup()
        self.assertFalse(any(op == 'remove' for op, _ in self.k.calls))
    def test_other_active_file_or_kernel_change_stops_next_add_before_mutation(self):
        for kind in ('file', 'kernel'):
            self.setUp(); self.e.start()
            if kind == 'file': self.k.files[self.e.spec.name]['inode'] += 1
            else: self.k.policies[self.e.spec.name]['sha256'] = 'f' * 64
            with self.subTest(kind=kind), self.assertRaisesRegex(RuntimeError, 'ACTIVE_PROFILE_CHANGED'): self.cloak('product').start()
            self.assertNotIn(('add', P.PROFILE), self.k.calls)
    def test_wrong_order_duplicate_role_and_multi_revision_load_are_refused(self):
        self.e.start()
        with self.assertRaisesRegex(RuntimeError, 'OUT_OF_ORDER'): self.cloak('shared').start()
        self.k.jump = True; cloak = self.cloak('product')
        with self.assertRaisesRegex(RuntimeError, 'REVISION_CHANGED'): cloak.start()
        with self.assertRaisesRegex(RuntimeError, 'OWNERSHIP_UNKNOWN'): cloak.cleanup()
        self.assertNotIn(('remove', P.PROFILE), self.k.calls)
    def test_active_process_refusal_does_not_start_a_remove_transaction(self):
        self.e.start(); cloak = self.cloak('product'); cloak.start(); cloak.observe(22, '300'); self.k.attached.add(22)
        with self.assertRaisesRegex(RuntimeError, 'RUNNING'): cloak.cleanup()
        self.assertIsNone(self.authority.pending); self.k.attached.clear(); cloak.cleanup()
        self.authority.aborting = True; self.e.cleanup()
        self.assertEqual(self.authority.report()['status'], 'FAIL_POLICY_REVISION_LEDGER')
        self.assertFalse(self.k.files)
    def test_aggregate_rejects_missing_entries_hash_tampering_and_rewritten_active_identity(self):
        report = self.completed()
        for mutation in ('missing', 'hash', 'role', 'revision'):
            changed = copy.deepcopy(report)
            if mutation == 'missing': changed['ledger']['entries'].pop()
            elif mutation == 'hash': changed['ledger']['entries'][1]['sha256'] = 'f' * 64
            elif mutation == 'role': changed['ledger']['entries'][1]['role'] = 'shared'
            else: changed['ledger']['finalRevision'] += 1
            with self.subTest(mutation=mutation), self.assertRaises(RuntimeError): M.validate_ledger(changed, UUID)


class MatrixBoundaries(unittest.TestCase):
    def execution_controller(self):
        controller = self.cleanup_controller()
        controller.v = SimpleNamespace(output=Path('/task/mounted-smoke.json'), verify_mount=Mock(),
            candidate={'engineReceiptSha256': 'a' * 64}, task_id=UUID)
        controller.strategy = 'scoped-apparmor'; controller.policy = None; controller.base_request = {}
        controller.engine_source = Path('/source'); controller.preflight_path = Path('/preflight'); controller.directory = Path('/task/matrices')
        controller.before = {'sourceSha256': {name: 'b' * 64 for name in M.SOURCE_FILES}}
        controller.report.update(status='FAIL_MOUNTED_APPIMAGE_PRODUCT_MATRICES', mountedTwoBrowserAcceptance=False)
        controller.run_suite = Mock(side_effect=RuntimeError('primary product failure'))
        return controller

    def test_failed_suite_stops_next_suite_and_failed_close_keeps_final_policy_receipt(self):
        controller = self.execution_controller(); policy = Mock()
        policy.worker = {'pid': 45, 'start': '5678', 'uid': 0}; policy.close_errors = []
        policy.finished = {'status': 'FAIL_MOUNTED_MATRIX_POLICY', 'workerExitCode': 2, 'workerIdentity': policy.worker,
            'controllerCleanupErrors': [], 'cleanupErrors': [], 'ledger': {'activeRoles': [], 'pending': None, 'entries': []},
            'cleanup': {'electron': {'confirmed': True}}, 'reasonCode': 'MATRIX_POLICY_INPUT_CLOSED'}
        policy.close.side_effect = RuntimeError('owned worker close error')
        with patch.object(M.S, 'digest', return_value='c' * 64), patch.object(M.POLICY, 'Controller', return_value=policy):
            result = controller.execute()
        controller.run_suite.assert_called_once_with('product'); policy.close.assert_called_once_with(complete=False)
        self.assertEqual(result['error']['message'], 'primary product failure')
        self.assertEqual(result['policy']['reasonCode'], 'MATRIX_POLICY_INPUT_CLOSED')
        self.assertTrue(result['policyCleanupConfirmed']); self.assertFalse(result['cleanupConfirmed'])
        self.assertFalse(result['mountedTwoBrowserAcceptance']); controller.persist.assert_called_once()

    def test_policy_start_failure_never_claims_native_userns_or_hides_partial_final_receipt(self):
        for kind in ('spawn', 'malformed-final'):
            controller = self.execution_controller(); policy = Mock()
            policy.worker = None; policy.close_errors = []; policy.finished = {'status': 'FAIL', 'workerExitCode': 2}
            policy.start.side_effect = RuntimeError('policy start failed')
            factory = Mock(side_effect=OSError('spawn failed')) if kind == 'spawn' else Mock(return_value=policy)
            with patch.object(M.S, 'digest', return_value='c' * 64), patch.object(M.POLICY, 'Controller', factory):
                result = controller.execute()
            controller.run_suite.assert_not_called(); controller.persist.assert_called_once()
            self.assertFalse(result['policyCleanupConfirmed']); self.assertFalse(result['cleanupConfirmed'])
            self.assertNotEqual(result['policy']['status'], 'PASS_NATIVE_USERNS_NO_POLICY_MUTATIONS')

    def coordinator(self, replies):
        controller = M.POLICY.Controller.__new__(M.POLICY.Controller)
        controller.finished = None; controller.seq = 0; controller.worker = {'pid': 45, 'start': '5678', 'uid': 0}
        controller.close_errors = []; controller.protocol = io.StringIO(); controller.errors = io.BytesIO()
        controller.child = Mock(stdin=io.BytesIO(), stdout=io.BytesIO())
        controller.child.poll.return_value = 2
        controller.reader = Mock(); controller.reader.receive.side_effect = replies
        return controller

    def test_coordinator_eof_is_immediate_and_all_handles_close(self):
        controller = self.coordinator([{'op': 'eof'}])
        with self.assertRaisesRegex(RuntimeError, 'EOF_WITHOUT_FINAL_RECEIPT'): controller.close()
        self.assertEqual(controller.reader.receive.call_count, 1)
        controller.child.wait.assert_called_once_with(timeout=10)
        self.assertTrue(controller.protocol.closed and controller.errors.closed and controller.child.stdout.closed)

    def test_coordinator_delayed_replies_share_one_absolute_close_deadline(self):
        final = {'event': 'finished', 'workerIdentity': {'pid': 45, 'start': '5678', 'uid': 0}, 'status': 'FAIL'}
        controller = self.coordinator([{'event': 'reply'}, {'event': 'reply'}, final])
        with patch.object(M.POLICY.time, 'monotonic', return_value=100): result = controller.close()
        self.assertEqual([call.args[0] for call in controller.reader.receive.call_args_list], [160, 160, 160])
        self.assertEqual(result['workerExitCode'], 2); self.assertEqual(result['controllerCleanupErrors'], [])

    def test_coordinator_retains_original_error_and_final_receipt_on_worker_wait_failure(self):
        final = {'event': 'finished', 'workerIdentity': {'pid': 45, 'start': '9999', 'uid': 0}, 'status': 'FAIL'}
        controller = self.coordinator([final]); controller.child.poll.return_value = None
        controller.child.wait.side_effect = subprocess.TimeoutExpired('owned-worker', 10)
        with self.assertRaisesRegex(RuntimeError, 'FINAL_IDENTITY_MISMATCH'): controller.close()
        self.assertEqual(controller.finished['workerIdentity']['start'], '9999')
        self.assertIsNone(controller.finished['workerExitCode'])
        self.assertEqual(controller.close_errors[0]['stage'], 'worker')
        self.assertTrue(controller.protocol.closed and controller.child.stdout.closed)

    def cleanup_controller(self):
        controller = M.MatrixController.__new__(M.MatrixController)
        controller.suites = {'product': {'actors': [], 'harness': {'pid': 22}}}
        controller.report = {'cleanupErrors': []}; controller.persist = Mock()
        controller.cleanup_actors = Mock(return_value={'confirmed': True, 'forced': False})
        return controller

    def test_cleanup_attempts_are_independent_and_original_suite_error_survives(self):
        controller = self.cleanup_controller(); child = controller.child = Mock()
        child.poll.return_value = None
        child.terminate.side_effect = OSError('termination unavailable')
        def killed(): child.poll.return_value = -9
        child.kill.side_effect = killed
        resource = Mock(); resource.close.side_effect = OSError('resource close failed')
        with self.assertRaisesRegex(RuntimeError, 'primary matrix failure'):
            try: raise RuntimeError('primary matrix failure')
            finally: controller.cleanup_suite('product', [('channel', resource)])
        child.kill.assert_called_once(); controller.cleanup_actors.assert_called_once(); controller.persist.assert_called_once()
        self.assertTrue(controller.suites['product']['harnessStopped'])
        self.assertEqual(len(controller.report['cleanupErrors']), 2)

    def test_unconfirmed_harness_exit_blocks_actor_cleanup_and_retains_actor_receipts(self):
        controller = self.cleanup_controller(); child = controller.child = Mock()
        child.poll.return_value = None; child.wait.side_effect = subprocess.TimeoutExpired('harness', 10)
        controller.cleanup_suite('product', [])
        controller.cleanup_actors.assert_not_called(); controller.persist.assert_called_once()
        self.assertIs(controller.child, child); self.assertFalse(controller.suites['product']['harnessStopped'])
        self.assertIn('MATRIX_HARNESS_STOP_UNCONFIRMED', str(controller.report['cleanupErrors']))

    def test_smoke_limits_unchanged_and_dual_limits_account_for_each_added_phase_and_cleanup(self):
        budget = M.BUDGET
        self.assertEqual(budget.mode({}), 'smoke')
        self.assertEqual(budget.limits('smoke')['stageSeconds'], 420)
        self.assertEqual(budget.limits('smoke')['sessionSeconds'], 4200)
        self.assertEqual(budget.limits('smoke')['jobMinutes'], 95)
        extra = 2 * (900 + 120) + 90 + 70
        self.assertEqual(budget.MATRIX_EXTENSION_SECONDS, extra)
        self.assertEqual(budget.limits('dual-browser')['stageSeconds'], 420 + extra)
        self.assertEqual(budget.limits('dual-browser')['sessionSeconds'], 4200 + extra)
        self.assertEqual(budget.limits('dual-browser')['jobMinutes'], 132)
        with self.assertRaises(ValueError): budget.mode({'XRAY_M5_APPIMAGE_MODE': 'auto'})
    def test_explicit_profile_specs_do_not_rebind_canonical_global_state(self):
        original = P.PROFILE
        ops = P.NativeOps.__new__(P.NativeOps)
        ops._profile_spec = P.ProfileSpec(M.S.profile_name(UUID), lambda path: M.S.policy_text(UUID, path))
        self.assertEqual(ops.profile_spec.name, M.S.profile_name(UUID)); self.assertEqual(P.PROFILE, original)
        with self.assertRaises(RuntimeError): P.ProfileSpec('../external', lambda _: 'untrusted')


class MatrixArtifactBindings(unittest.TestCase):
    def test_raw_session_and_child_hashes_are_required_even_when_summary_claims_pass(self):
        identity = {'platformKey': 'linux-x64', 'sourceCommit': 's' * 40, 'runId': '1', 'runAttempt': '1', 'sessionId': 'session'}
        mounted = {'taskRunId': UUID, 'artifactSha256': 'd' * 64, 'mountIdentity': {'id': 22, 'mountpoint': '<repo>/挂载 路径/.mount_a'}}
        frozen = {name: 'a' * 64 for name in M.SOURCE_FILES}
        report = {**identity, **mounted, 'status': 'PASS_MOUNTED_APPIMAGE_PRODUCT_MATRICES', 'candidateSha256': 'c' * 64,
            'sourceSha256': frozen, 'mountedTwoBrowserAcceptance': True, 'ordinaryMatrixPassed': True, 'sharedMatrixPassed': True,
            'cleanupConfirmed': True, 'policyCleanupConfirmed': True, 'cleanupErrors': [], 'uiRendererSandboxAccepted': False,
            'strategy': 'native-userns', 'policyMutations': 0, 'suites': {},
            'policy': {'status': 'PASS_NATIVE_USERNS_NO_POLICY_MUTATIONS', 'workerStarted': False, 'entries': []}}
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            for name, count, launches, run in [('product', 22, 2, UUID), ('shared', 9, 1, '67a4a242-1573-4725-92aa-a48f7d29f16c')]:
                child_dir = directory / 'matrices' / name; child_dir.mkdir(parents=True)
                session = {**identity, **mounted, 'suite': name, 'candidateSha256': 'c' * 64, 'executable': '挂载 路径/.mount_a/electron'}
                session_path = child_dir / 'session.json'; session_path.write_bytes(json.dumps(session).encode())
                child = {'result': 'PASS', 'checks': list(range(count)), 'cleanupErrors': [], 'platformKey': 'linux-x64',
                    'mountedSession': {**session, 'receiptSha256': M.S.digest(session_path)},
                    'linuxSandbox': {'strategy': 'native-userns', 'applications': [], 'mains': []}}
                child_path = child_dir / (name + '.json'); child_path.write_bytes(json.dumps(child).encode())
                report['suites'][name] = {'status': 'PASS', 'checks': count, 'applicationLaunches': launches,
                    'cleanup': {'confirmed': True, 'forced': False}, 'report': child_path.relative_to(directory).as_posix(),
                    'sha256': M.S.digest(child_path), 'userData': 'apps/desktop/release/network-acceptance/runs/' + run + '/userData'}
            M.validate_report(report, mounted, identity, 'c' * 64, frozen, directory)
            child_path = directory / report['suites']['product']['report']; original = child_path.read_bytes()
            changed = json.loads(original); changed['mountedSession']['mountIdentity'] = {'id': 23}
            child_path.write_bytes(json.dumps(changed).encode()); report['suites']['product']['sha256'] = M.S.digest(child_path)
            with self.assertRaisesRegex(RuntimeError, 'CHILD_SESSION_BINDING'): M.validate_report(report, mounted, identity, 'c' * 64, frozen, directory)
            child_path.write_bytes(original); report['suites']['product']['sha256'] = M.S.digest(child_path)
            session_path = child_path.parent / 'session.json'; session_path.write_bytes(b'{}')
            with self.assertRaisesRegex(RuntimeError, 'SESSION_RECEIPT_CHANGED'): M.validate_report(report, mounted, identity, 'c' * 64, frozen, directory)


if __name__ == '__main__': unittest.main()
