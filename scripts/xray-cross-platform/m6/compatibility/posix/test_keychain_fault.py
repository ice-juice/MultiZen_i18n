"""Synthetic barrier decisions only; no native signals, Keychain or application access."""
import copy
import hashlib
import io
import importlib.util
import json
import plistlib
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace
import unittest
import zipfile
from unittest.mock import Mock, patch

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('fault_checkpoint', HERE / 'keychain-fault-checkpoint.py')
fault = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fault)
lease_spec = importlib.util.spec_from_file_location('fault_integrated_lease', HERE / 'mac-keychain-lease.py')
lease_module = importlib.util.module_from_spec(lease_spec)
lease_spec.loader.exec_module(lease_module)
archive_spec = importlib.util.spec_from_file_location('fault_archive', HERE / 'keychain-fault-archive.py')
archive_module = importlib.util.module_from_spec(archive_spec)
archive_spec.loader.exec_module(archive_module)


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
              'label': 'm6-keychain-' + execution,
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


def worker_fixture():
    f = fixture('KF02-worker-native-ready')
    f.config.update(uid=501, nodeExecutable='/synthetic/node')
    def actor(pid, ppid, pgid, children, executable):
        return {'status': 'running', 'pid': pid, 'ppid': ppid, 'pgid': pgid, 'uid': 501,
                'start': str(pid * 10), 'executable': executable, 'children': children}
    f.worker = actor(40, 20, 40, [50], '/synthetic/node')
    application = actor(50, 40, 50, [60], '/synthetic/A')
    renderer = actor(60, 50, 50, [], '/synthetic/A-helper')
    for value in (f.worker, application, renderer):
        f.live[value['pid']] = copy.deepcopy(value)
        f.journal['actors'][fault.actor_key(value)] = copy.deepcopy(value)
    f.journal['ownedGroups'] = [40]
    f.durable(f.lease.journal_path, f.journal)
    return f


class FixedBarriers(unittest.TestCase):
    def test_actual_fresh_config_labels_pass_existing_partition_validator_without_native_actions(self):
        root = HERE.parents[4]
        node = root / 'scripts/xray-cross-platform/m0/platform-acceptance/.runtime/node-v22.23.5-win-x64/node.exe'
        command = str(node) if node.exists() else 'node'
        script = """import {freshFaultConfig} from './scripts/xray-cross-platform/m6/compatibility/posix/keychain-fault-ci.mjs';
import {normalK2aRaw,context} from './scripts/xray-cross-platform/m6/compatibility/posix/keychain-fault-test-fixture.mjs';
import {CASES} from './scripts/xray-cross-platform/m6/compatibility/posix/keychain-fault-contract.mjs';
const current=normalK2aRaw('darwin-x64',context.runId,context.runAttempt).graph;
const admitted={current,pair:{targets:{'darwin-x64':{},'darwin-arm64':{}}},manifestSha256:'a'.repeat(64),nodeSha256:'b'.repeat(64)};
console.log(JSON.stringify(Object.keys(CASES).map(id=>freshFaultConfig(admitted,context,id))));"""
        values = json.loads(subprocess.check_output([command, '--input-type=module', '-e', script], cwd=root, timeout=20))
        spec = importlib.util.spec_from_file_location('fault_partition_contract', HERE / 'mac-keychain-partition-pty.py')
        module = importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules, {'termios': SimpleNamespace()}):
            spec.loader.exec_module(module)
        for config in values:
            self.assertEqual(config['label'], 'm6-keychain-' + config['fault']['executionId'])
            with patch.object(module.os, 'uname', return_value=SimpleNamespace(sysname='Darwin'), create=True), \
                 patch.object(module.os, 'openpty', side_effect=RuntimeError('REACHED_FIXED_PTY_BOUNDARY'), create=True), \
                 patch.object(module.os, 'fork', side_effect=AssertionError('must never fork'), create=True):
                with self.assertRaisesRegex(RuntimeError, 'REACHED_FIXED_PTY_BOUNDARY'):
                    module.set_partitions(config['keychainPath'], config['label'], ['1' * 40, '2' * 40, '3' * 40], bytearray(b'x' * 32), Mock())
                with self.assertRaisesRegex(RuntimeError, 'PARTITION_TARGET_REFUSED'):
                    module.set_partitions(config['keychainPath'], 'm6-keychain-fault-' + config['fault']['executionId'], ['1' * 40, '2' * 40, '3' * 40], bytearray(b'x' * 32), Mock())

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
                               worker=getattr(f, 'worker', None),
                               clock=lambda: f.clock[0], wait=wait, read_bytes=lambda path: f.files[path])

    def test_separate_live_electron_group_is_registered_durably_only_after_stable_exact_tree(self):
        f = worker_fixture()
        def inject(value):
            f.wait(value)
            f.ack()
        with self.assertRaisesRegex(RuntimeError, 'FAULT_INJECTION_CONFIRMED_KF02'):
            self.run_barrier(f, inject)
        self.assertEqual(f.journal['ownedGroups'], [40, 50])
        raw = f.files[f.lease.journal_path]
        checkpoint = json.loads(f.files[f.lease.run / 'fault-checkpoint-ready.json'])
        self.assertEqual(checkpoint['journalSha256'], hashlib.sha256(raw).hexdigest())
        self.assertEqual(json.loads(raw), f.journal)
        self.assertEqual({x['pid'] for x in checkpoint['workerActors']}, {50, 60})

    def test_group_adoption_refuses_foreign_leader_parent_uid_unknown_or_duplicate_tree(self):
        def change(f, pid, **values):
            f.live[pid].update(values)
            f.journal['actors'][fault.actor_key(f.live[pid])].update(values)
        mutations = [lambda f: change(f, 50, pgid=99), lambda f: change(f, 60, ppid=30),
                     lambda f: change(f, 60, uid=502), lambda f: change(f, 50, children=[60, 60]),
                     lambda f: change(f, 60, children=[40]), lambda f: change(f, 50, children=[61]),
                     lambda f: f.live[60].update(status='unknown'),
                     lambda f: f.journal['actors'].pop('60:600'),
                     lambda f: f.live[60].update(start='601'),
                     lambda f: f.live[60].update(executable='/foreign/image')]
        for mutate in mutations:
            with self.subTest(mutation=mutations.index(mutate)):
                f = worker_fixture()
                mutate(f)
                with self.assertRaises((RuntimeError, KeyError)):
                    self.run_barrier(f, f.wait)
                self.assertEqual(f.journal['ownedGroups'], [40])
                self.assertNotIn(f.lease.run / 'fault-checkpoint-ready.json', f.files)

    def test_last_root_children_change_and_second_walk_change_refuse_before_group_registration(self):
        for root_change in (True, False):
            f = worker_fixture()
            inspect, counts = f.lease.helper_call, {}
            def changed(op, argument):
                value = inspect(op, argument=argument)
                counts[argument] = counts.get(argument, 0) + 1
                if root_change and argument == 40 and counts[argument] == 3:
                    value['children'] = []
                if not root_change and argument == 50 and counts[argument] == 2:
                    value['children'] = []
                return value
            f.lease.helper_call = changed
            with self.assertRaisesRegex(RuntimeError, 'FAULT_WORKER_TREE_NOT_STABLE'):
                self.run_barrier(f, f.wait)
            self.assertEqual(f.journal['ownedGroups'], [40])
            self.assertNotIn(f.lease.run / 'fault-checkpoint-ready.json', f.files)

    def test_worker_tree_bound_refuses_unbounded_registered_children(self):
        f = worker_fixture()
        f.live[50]['children'] = list(range(100, 229))
        f.journal['actors']['50:500']['children'] = f.live[50]['children'][:]
        for pid in f.live[50]['children']:
            value = {**f.live[60], 'pid': pid, 'start': str(pid * 10)}
            f.live[pid] = value
            f.journal['actors'][fault.actor_key(value)] = copy.deepcopy(value)
        with self.assertRaisesRegex(RuntimeError, 'FAULT_WORKER_TREE_LIMIT'):
            self.run_barrier(f, f.wait)
        self.assertEqual(f.journal['ownedGroups'], [40])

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


class MetadataArchive(unittest.TestCase):
    def raw(self):
        config = {'uid': 501, 'keychainPath': '/fixed/private.keychain-db', 'label': 'm6-keychain-12345678-1234-4123-8123-123456789abc',
                  'helperSha256': 'a' * 64, 'configSha256ForHooks': 'b' * 64}
        binding = {'schemaVersion': 1, 'uid': 501, 'keychainPath': config['keychainPath'], 'helperSha256': config['helperSha256'], 'configSha256': config['configSha256ForHooks']}
        identity = {'path': config['keychainPath'], 'apiPath': config['keychainPath'], 'uid': 501, 'dev': '1', 'ino': '2', 'nlink': 1, 'mode': 420}
        permissions = {'status': 'PASS_EXACT_CREATED_KEYCHAIN_PERMISSIONS', 'createdIdentity': identity, 'observedMode': 420, 'securedMode': 384}
        raw = {name: b'{}' for name in archive_module.FILES}
        raw.update({'config.json': json.dumps(config).encode(), 'config.plist': plistlib.dumps(config),
                    'fixture.json': json.dumps({'creationPermissions': permissions}).encode(),
                    'keychain-create-intent.plist': plistlib.dumps({**binding, 'kind': 'M6_PRIVATE_KEYCHAIN_CREATE_INTENT'}),
                    'created-keychain.plist': plistlib.dumps({**binding, 'kind': 'M6_PRIVATE_KEYCHAIN_CREATED_IDENTITY', 'apiReturnedSuccess': True, 'identity': identity})})
        initial_item = {'service': 'MultiZen Safe Storage', 'account': 'MultiZen Key', 'label': config['label'], 'itemCount': 1, 'legacyItemCount': 0,
                        'persistentReferenceSha256': 'c' * 64, 'acl': {'owner': {'delegate': False, 'subject': {'kind': 'PROMPT'}},
                        'entries': [{'delegate': False, 'authorizations': ['DECRYPT'], 'subject': {'kind': 'THRESHOLD'}}]}}
        partitions = ['cdhash:' + digit * 40 for digit in '123']
        initial_item['acl']['entries'].append({'delegate': False, 'authorizations': ['PARTITION_ID'], 'subject': {'kind': 'PARTITION', 'payload': {'Partitions': partitions}}})
        previous, item, parent = {**identity, 'mode': 0o600}, initial_item, 'created-keychain.plist'
        for step, operation in enumerate(lease_module.TRANSITION_OPERATIONS, 1):
            common = {**binding, 'step': step, 'operation': operation, 'previousRecordSha256': hashlib.sha256(raw[parent]).hexdigest(), 'previousIdentity': previous}
            start = {**common, 'kind': 'M6_PRIVATE_KEYCHAIN_TRANSITION_INTENT', **({'expectedAcl': item['acl']} if step == 1 else {'itemBefore': item})}
            if step == 3:
                start['expectedPartitions'] = partitions
            start_name, finish_name = lease_module.transition_name(step), lease_module.transition_name(step, True)
            raw[start_name] = plistlib.dumps(start)
            observed = copy.deepcopy(item)
            after = {**previous, 'ino': str(2 + step)}
            finish = {**common, 'kind': 'M6_PRIVATE_KEYCHAIN_TRANSITION_COMPLETE', 'intentSha256': hashlib.sha256(raw[start_name]).hexdigest(),
                      'identity': after, 'apiSucceeded': True, 'semanticChecksPassed': True, 'previousFileState': 'unlinked', 'itemAfter': observed}
            if step == 2:
                finish['settingsAfter'] = {'noTimeout': True, 'lockOnSleep': False}
            raw[finish_name] = plistlib.dumps(finish)
            previous, item, parent = after, observed, finish_name
        raw['fixture.json'] = json.dumps({'creationPermissions': permissions, 'identities': [{'cdhash': digit * 40} for digit in '123'],
                                         'sealedAudit': {**item, 'keychain': {key: value for key, value in previous.items() if key != 'nlink'}}}).encode()
        raw['proof.json'] = json.dumps({'originals': {name: hashlib.sha256(raw[name]).hexdigest() for name in archive_module.FILES}}).encode()
        return raw

    def archive(self, raw, rename=lambda name: name, symlink=None):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, 'w', zipfile.ZIP_DEFLATED) as archive:
            for name, data in raw.items():
                entry = zipfile.ZipInfo(rename(name))
                entry.external_attr = ((0o120777 if name == symlink else 0o100600) << 16)
                archive.writestr(entry, data)
        return buffer.getvalue()

    def test_fixed_archive_roundtrip_checks_originals_and_plist_semantics(self):
        raw = self.raw()
        self.assertEqual(archive_module.decode_archive(self.archive(raw)), raw)

    def test_creation_without_exact_seeded_partition_rejects_before_later_transitions(self):
        for missing in (True, False):
            raw = self.raw()
            intent_name, complete_name = lease_module.transition_name(1), lease_module.transition_name(1, True)
            intent, complete = plistlib.loads(raw[intent_name]), plistlib.loads(raw[complete_name])
            for acl in (intent['expectedAcl'], complete['itemAfter']['acl']):
                if missing:
                    acl['entries'] = [entry for entry in acl['entries'] if entry['authorizations'] != ['PARTITION_ID']]
                else:
                    next(entry for entry in acl['entries'] if entry['authorizations'] == ['PARTITION_ID'])['subject']['payload']['Partitions'][0] = 'apple:'
            raw[intent_name] = plistlib.dumps(intent)
            complete['intentSha256'] = hashlib.sha256(raw[intent_name]).hexdigest()
            raw[complete_name] = plistlib.dumps(complete)
            with self.assertRaisesRegex((ValueError, RuntimeError), 'CREATED_ITEM_EXACT_SEEDED_ENTRIES|PARTITION_VALUE_CHANGED'):
                archive_module.validate_plists(raw)

    def test_path_escape_extra_keychain_symlink_and_rehashed_binding_reject(self):
        raw = self.raw()
        for data in [self.archive(raw, rename=lambda name: '../' + name), self.archive(raw, symlink='config.json'),
                     self.archive({**raw, 'private.keychain-db': b'secret bytes'}), self.archive({**raw, 'fixture.json': b'changed'})]:
            with self.assertRaises((ValueError, KeyError)):
                archive_module.decode_archive(data)
        changed = plistlib.loads(raw['created-keychain.plist'])
        changed['uid'] = 502
        raw['created-keychain.plist'] = plistlib.dumps(changed)
        raw['proof.json'] = json.dumps({'originals': {name: hashlib.sha256(raw[name]).hexdigest() for name in archive_module.FILES}}).encode()
        with self.assertRaisesRegex(ValueError, 'MARKER_BINDING'):
            archive_module.decode_archive(self.archive(raw))


if __name__ == '__main__':
    unittest.main()
