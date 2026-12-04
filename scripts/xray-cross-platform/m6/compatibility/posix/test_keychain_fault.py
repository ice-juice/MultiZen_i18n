"""Synthetic barrier decisions only; no native signals, Keychain or application access."""
import copy
import hashlib
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('fault_checkpoint', HERE / 'keychain-fault-checkpoint.py')
fault = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fault)
lease_spec = importlib.util.spec_from_file_location('fault_integrated_lease', HERE / 'mac-keychain-lease.py')
lease_module = importlib.util.module_from_spec(lease_spec)
lease_spec.loader.exec_module(lease_module)


def fixture(case_id='KF03-guardian-before-worker'):
    execution = '12345678-1234-4123-8123-123456789abc'
    phase, victims = fault.CASES[case_id]
    cfg = {'schemaVersion': 1, 'scenario': 'm6-macos-keychain-recovery-faults-v1', 'caseId': case_id,
           'executionId': execution, 'nonce': 'a' * 64, 'admissionSha256': 'b' * 64, 'nodeSha256': 'c' * 64,
           'checkpoint': phase, 'victims': victims, 'checkpointTimeoutMs': 30000,
           'expectedOutcome': 'RESTORATION_VERIFIED', 'businessAllowed': False,
           'twoArchitectureK2aVerified': True, 'currentJobK2aVerified': True}
    run = HERE / '.runtime/keychain-fault/darwin-x64' / case_id / execution
    config = {'fault': cfg, 'context': {'platformKey': 'darwin-x64'}, 'runDirectory': str(run),
              'keychainPath': str(run / 'private.keychain-db'), 'configSha256ForHooks': 'd' * 64,
              'output': str(HERE / 'evidence/keychain-fault/darwin-x64' / case_id / execution / 'fixture.json')}
    actor = lambda pid: {'status': 'running', 'pid': pid, 'ppid': 10, 'pgid': pid, 'uid': 501,
                         'start': str(pid * 10), 'executable': '/synthetic/python', 'children': []}
    owner, guardian = actor(20), actor(30)
    journal = {'owner': owner, 'guardian': guardian, 'actors': {}, 'completed': ['create', 'select-search'],
               'privateIdentity': {'path': config['keychainPath'], 'dev': '1', 'ino': '2'}, 'intent': None}
    files, live, clock = {}, {20: owner, 30: guardian}, [0.0]
    def durable(path, value):
        files[path] = json.dumps(value, sort_keys=True, separators=(',', ':')).encode() + b'\n'
    journal_path = run / 'journal.json'
    durable(journal_path, journal)
    lease = SimpleNamespace(config=config, run=run, journal_path=journal_path,
                            helper_call=lambda _op, argument: copy.deepcopy(live.get(argument, {'status': 'absent', 'pid': argument})),
                            guardian_process=SimpleNamespace(poll=Mock(return_value=None)),
                            require_guardian=Mock(side_effect=RuntimeError('GUARDIAN_LOST_BEFORE_SIDE_EFFECT')))
    def ack(mutate=lambda row: None):
        checkpoint_bytes = files[run / 'fault-checkpoint-ready.json']
        checkpoint = json.loads(checkpoint_bytes)
        rows = [{'role': role, 'actor': checkpoint['actors'][role], 'signal': 'SIGKILL', 'sent': True} for role in victims]
        for row in rows:
            live.pop(row['actor']['pid'], None)
        durable(run / 'fault-injection.json', {'injections': rows})
        value = {'schemaVersion': 1, 'kind': 'M6_KEYCHAIN_FAULT_RELEASE',
                 **{key: checkpoint[key] for key in ('caseId', 'executionId', 'nonce', 'checkpoint', 'sequence', 'journalSha256')},
                 'checkpointSha256': hashlib.sha256(checkpoint_bytes).hexdigest(),
                 'injectionSha256': hashlib.sha256(files[run / 'fault-injection.json']).hexdigest(), 'action': 'INJECTION_CONFIRMED'}
        mutate(value)
        durable(run / 'fault-release.json', value)
    def wait(value):
        clock[0] += value
    return SimpleNamespace(lease=lease, config=config, journal=journal, files=files, live=live,
                           durable=durable, ack=ack, clock=clock, wait=wait)


class FixedBarriers(unittest.TestCase):
    def test_guardian_liveness_gate_stops_new_helper_and_worker_before_side_effects(self):
        instance = lease_module.Lease.__new__(lease_module.Lease)
        instance.guardian_required, instance.restoring = True, False
        instance.tracking = {'guardian': {'pid': 30}}
        instance.same_actor = Mock(return_value=False)
        with patch.object(lease_module.subprocess, 'Popen', side_effect=AssertionError('no new launch')):
            with self.assertRaisesRegex(RuntimeError, 'GUARDIAN_LOST_BEFORE_SIDE_EFFECT'):
                instance.helper_call('create')
            with self.assertRaisesRegex(RuntimeError, 'GUARDIAN_LOST_BEFORE_SIDE_EFFECT'):
                instance.start_worker('probe', {}, 'A', 0)
        instance.same_actor.reset_mock()
        instance.restoring = True
        instance.require_guardian()
        instance.same_actor.assert_not_called()

    def test_fault_cannot_enter_business_or_acquire_account_lock(self):
        with patch.dict('sys.modules', {'fcntl': SimpleNamespace()}), \
             patch.object(lease_module, 'Lease', return_value=SimpleNamespace(config={'fault': {}})), \
             patch.object(lease_module.os, 'open', side_effect=AssertionError('no account lock')):
            with self.assertRaisesRegex(RuntimeError, 'FAULT_BUSINESS_REFUSED'):
                lease_module.execute('/synthetic/config.json', 'business')

    def test_ordinary_path_has_no_file_or_native_actions(self):
        lease = SimpleNamespace(config={})
        with patch.object(Path, 'exists', side_effect=AssertionError('must not inspect disk')):
            self.assertFalse(fault.pause(lease, 'sealed.ready.before-worker', {}, Mock(side_effect=AssertionError())))

    def test_fixed_configs_reject_other_paths_roles_expectations_and_business(self):
        for case_id in fault.CASES:
            f = fixture(case_id)
            self.assertEqual(fault.validate(f.config, HERE)['caseId'], case_id)
        for change in [lambda c: c.update(runDirectory='/tmp/other'), lambda c: c['fault'].update(victims=['shell']),
                       lambda c: c['fault'].update(businessAllowed=True), lambda c: c['fault'].update(checkpointTimeoutMs=999999),
                       lambda c: c['fault'].update(currentJobK2aVerified=False), lambda c: c['fault'].update(expectedOutcome='UNKNOWN')]:
            f = fixture()
            change(f.config)
            with self.assertRaises(RuntimeError):
                fault.validate(f.config, HERE)

    def run_barrier(self, f, wait):
        with patch.object(Path, 'exists', lambda path: path in f.files):
            return fault.pause(f.lease, f.config['fault']['checkpoint'], f.journal, f.durable,
                               clock=lambda: f.clock[0], wait=wait, read_bytes=lambda path: f.files[path])

    def test_guardian_loss_release_checks_liveness_before_any_new_side_effect(self):
        f = fixture()
        def inject(value):
            f.wait(value)
            f.ack()
        with self.assertRaisesRegex(RuntimeError, 'GUARDIAN_LOST_BEFORE_SIDE_EFFECT'):
            self.run_barrier(f, inject)
        f.lease.require_guardian.assert_called_once()
        self.assertTrue(f.lease.guardian_process.poll.called)
        self.assertIn(f.lease.run / 'fault-release-consumed.json', f.files)

    def test_wrong_nonce_sequence_or_injection_digest_never_releases(self):
        for change in [lambda a: a.update(nonce='0' * 64), lambda a: a.update(sequence=2),
                       lambda a: a.update(injectionSha256='0' * 64), lambda a: a.update(action='PROCEED')]:
            f = fixture()
            def inject(value):
                f.wait(value)
                f.ack(change)
            with self.assertRaises(RuntimeError):
                self.run_barrier(f, inject)
            f.lease.require_guardian.assert_not_called()
            self.assertNotIn(f.lease.run / 'fault-release-consumed.json', f.files)

    def test_missing_ack_has_absolute_deadline_and_duplicate_checkpoint_is_rejected(self):
        f = fixture()
        with self.assertRaisesRegex(RuntimeError, 'CHECKPOINT_TIMEOUT'):
            self.run_barrier(f, f.wait)
        self.assertLessEqual(f.clock[0], 30.05)
        with self.assertRaisesRegex(RuntimeError, 'CHECKPOINT_REPLAY'):
            self.run_barrier(f, f.wait)

    def test_unknown_creation_or_unregistered_actor_never_publishes_checkpoint(self):
        for key, value in [('privateIdentity', None), ('workerLaunchPending', {'pid': 40}), ('intent', 'create')]:
            f = fixture()
            f.journal[key] = value
            with self.assertRaises(RuntimeError):
                self.run_barrier(f, f.wait)
            self.assertNotIn(f.lease.run / 'fault-checkpoint-ready.json', f.files)


if __name__ == '__main__':
    unittest.main()
