"""Bounded identity-chain decisions; POSIX FD tests are not Keychain acceptance."""
import copy
import hashlib
import importlib.util
import os
from pathlib import Path
import plistlib
import stat
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

SPEC = importlib.util.spec_from_file_location('identity_chain_lease', Path(__file__).with_name('mac-keychain-lease.py'))
L = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(L)


class ChainFixture:
    def __init__(self, run):
        self.run = run
        self.config = {'keychainPath': str(run / 'private.keychain-db'), 'uid': 501,
                       'label': 'm6-keychain-123e4567-e89b-42d3-a456-426614174000',
                       'configSha256ForHooks': 'a' * 64, 'helperSha256': 'b' * 64}
        self.initial = {'path': self.config['keychainPath'], 'apiPath': self.config['keychainPath'],
                        'dev': '1', 'ino': '10', 'uid': 501, 'mode': 0o644, 'nlink': 1}
        self.item = {'service': 'MultiZen Safe Storage', 'account': 'MultiZen Key', 'label': self.config['label'],
                     'itemCount': 1, 'legacyItemCount': 0, 'persistentReferenceSha256': 'c' * 64,
                     'acl': {'owner': {'delegate': False, 'subject': {'kind': 'PROMPT'}},
                             'entries': [{'delegate': False, 'authorizations': ['DECRYPT'], 'subject': {'kind': 'THRESHOLD'}}]}}
        self.partitions = ['cdhash:' + digit * 40 for digit in '123']
        self.item['acl']['entries'].append({'delegate': False, 'authorizations': ['PARTITION_ID'],
            'subject': {'kind': 'PARTITION', 'payload': {'Partitions': self.partitions}}})
        self.records = []
        (run / 'keychain-create-intent.plist').write_bytes(plistlib.dumps(L.transition_binding(self.config, 'M6_PRIVATE_KEYCHAIN_CREATE_INTENT')))
        (run / 'created-keychain.plist').write_bytes(plistlib.dumps({**L.transition_binding(self.config, 'M6_PRIVATE_KEYCHAIN_CREATED_IDENTITY'),
            'apiReturnedSuccess': True, 'identity': self.initial}))

    def append(self):
        step = len(self.records) + 1
        previous = self.records[-1][1]['identity'] if self.records else {**self.initial, 'mode': 0o600}
        item = copy.deepcopy(self.records[-1][1]['itemAfter'] if self.records else self.item)
        start = {**L.transition_binding(self.config, 'M6_PRIVATE_KEYCHAIN_TRANSITION_INTENT'),
                 'step': step, 'operation': L.TRANSITION_OPERATIONS[step - 1], 'previousIdentity': previous}
        if step == 1:
            start['expectedAcl'] = copy.deepcopy(item['acl'])
        else:
            start['itemBefore'] = copy.deepcopy(item)
        if step == 3:
            start['expectedPartitions'] = self.partitions
        finish = {**L.transition_binding(self.config, 'M6_PRIVATE_KEYCHAIN_TRANSITION_COMPLETE'),
                  'step': step, 'operation': L.TRANSITION_OPERATIONS[step - 1], 'previousIdentity': previous,
                  'identity': {**previous, 'ino': str(10 + step)}, 'apiSucceeded': True,
                  'semanticChecksPassed': True, 'previousFileState': 'unlinked', 'itemAfter': item}
        if step == 2:
            finish['settingsAfter'] = {'noTimeout': True, 'lockOnSleep': False}
        self.records.append((start, finish))
        self.write()

    def write(self):
        parent = self.run / 'created-keychain.plist'
        for step, (start, finish) in enumerate(self.records, 1):
            start['previousRecordSha256'] = finish['previousRecordSha256'] = hashlib.sha256(parent.read_bytes()).hexdigest()
            start_path = self.run / L.transition_name(step)
            start_path.write_bytes(plistlib.dumps(start))
            finish['intentSha256'] = hashlib.sha256(start_path.read_bytes()).hexdigest()
            parent = self.run / L.transition_name(step, True)
            parent.write_bytes(plistlib.dumps(finish))


class ChainDecisions(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.fixture = ChainFixture(Path(temp.name).resolve())
        # Production chain decisions are real; native private-file reads are
        # separately covered by descriptor tests and the existing lease suite.
        self.reader = patch.object(L, 'read_creation_marker', side_effect=lambda p: plistlib.loads(p.read_bytes()))
        self.hasher = patch.object(L, 'marker_hash', side_effect=lambda p: hashlib.sha256(p.read_bytes()).hexdigest())
        self.reader.start(); self.hasher.start()
        self.addCleanup(self.reader.stop); self.addCleanup(self.hasher.stop)

    def resolve(self):
        f = self.fixture
        return L.transition_chain(f.config, f.run, f.initial)

    def complete(self):
        for _ in range(3):
            self.fixture.append()

    def test_fixed_three_stage_chain_preserves_initial_identity_and_uses_latest_completion(self):
        f = self.fixture
        original = (f.run / 'created-keychain.plist').read_bytes()
        for count in range(4):
            result = self.resolve()
            self.assertEqual(result['count'], count)
            self.assertEqual(result['identity']['ino'], str(10 + count))
            if count < 3:
                f.append()
        self.assertEqual((f.run / 'created-keychain.plist').read_bytes(), original)
        self.assertEqual(L.creation_record(f.config, f.run), result['identity'])

    def test_completed_journal_must_match_latest_identity_not_original_inode(self):
        self.complete(); f = self.fixture
        latest = {k: v for k, v in self.resolve()['identity'].items() if k != 'nlink'}
        L.creation_record(f.config, f.run, latest)
        with self.assertRaisesRegex(RuntimeError, 'CREATION_JOURNAL_IDENTITY_CHANGED'):
            L.creation_record(f.config, f.run, {**latest, 'ino': f.initial['ino']})
        self.assertEqual(L.creation_record(f.config, f.run, {**latest, 'ino': f.initial['ino']}, allow_journal_ancestor=True)['ino'], '13')
        with self.assertRaisesRegex(RuntimeError, 'CREATION_JOURNAL_IDENTITY_CHANGED'):
            L.creation_record(f.config, f.run, {**latest, 'ino': '999'}, allow_journal_ancestor=True)

    def test_pending_intent_or_missing_predecessor_completion_remains_unknown(self):
        for step in (1, 2, 3):
            with self.subTest(step=step):
                f = self.fixture
                while len(f.records) < step:
                    f.append()
                path = f.run / L.transition_name(step, True)
                original = path.read_bytes(); path.unlink()
                with self.assertRaisesRegex(RuntimeError, 'PRIVATE_TRANSITION_DURABILITY_GAP_UNKNOWN'):
                    self.resolve()
                path.write_bytes(original)
        (f.run / L.transition_name(1)).unlink()
        (f.run / L.transition_name(1, True)).unlink()
        with self.assertRaisesRegex(RuntimeError, 'PRIVATE_TRANSITION_DURABILITY_GAP_UNKNOWN'):
            self.resolve()

    def test_wrong_config_helper_binding_operation_step_or_parent_is_rejected(self):
        self.complete(); f = self.fixture
        for key, value in [('configSha256', 'f' * 64), ('helperSha256', 'f' * 64), ('step', 3),
                           ('step', True), ('operation', 'arbitrary-command'), ('uid', 502),
                           ('keychainPath', '/foreign'), ('previousRecordSha256', '0' * 64)]:
            with self.subTest(key=key, value=value):
                path = f.run / L.transition_name(2)
                original = path.read_bytes()
                obj = plistlib.loads(original); obj[key] = value; path.write_bytes(plistlib.dumps(obj))
                with self.assertRaisesRegex(RuntimeError, 'TRANSITION_CHAIN_CHANGED'):
                    self.resolve()
                path.write_bytes(original)

    def test_rehashed_false_completion_and_inode_link_disposition_are_rejected(self):
        self.complete(); f = self.fixture
        for key, value in [('apiSucceeded', False), ('semanticChecksPassed', False), ('intentSha256', '0' * 64),
                           ('previousFileState', 'same-inode')]:
            with self.subTest(key=key):
                path = f.run / L.transition_name(3, True)
                original = path.read_bytes(); obj = plistlib.loads(original); obj[key] = value
                path.write_bytes(plistlib.dumps(obj))
                with self.assertRaisesRegex(RuntimeError, 'TRANSITION_COMPLETION_UNVERIFIED|TRANSITION_OLD_FILE_STATE'):
                    self.resolve()
                path.write_bytes(original)

    def test_coherently_rehashed_wrong_successor_device_uid_path_mode_or_link_count_is_rejected(self):
        self.complete(); f = self.fixture
        for key, value in [('dev', '2'), ('uid', 502), ('path', '/foreign'), ('apiPath', '/foreign'),
                           ('mode', 0o644), ('mode', 0o4600), ('nlink', 2), ('ino', 'invalid')]:
            with self.subTest(key=key):
                old = f.records[2][1]['identity'][key]
                f.records[2][1]['identity'][key] = value; f.write()
                with self.assertRaisesRegex(RuntimeError, 'TRANSITION_NEW_FILE_IDENTITY'):
                    self.resolve()
                f.records[2][1]['identity'][key] = old; f.write()

    def test_rehashed_wrong_item_reference_acl_label_or_timeout_is_rejected(self):
        self.complete(); f = self.fixture
        mutations = [(0, lambda row: row['itemAfter']['acl']['entries'][0].update(authorizations=['ANY'])),
                     (1, lambda row: row['itemAfter'].update(persistentReferenceSha256='d' * 64)),
                     (1, lambda row: row['settingsAfter'].update(noTimeout=False)),
                     (2, lambda row: row['itemAfter'].update(label='foreign')),
                     (2, lambda row: row['itemAfter']['acl']['entries'][1]['subject']['payload']['Partitions'].append('apple-tool:'))]
        for step, mutate in mutations:
            with self.subTest(step=step):
                original = copy.deepcopy(f.records)
                mutate(f.records[step][1]); f.write()
                with self.assertRaises(RuntimeError):
                    self.resolve()
                f.records = original; f.write()

    def test_missing_seed_partition_is_rejected_even_when_expected_acl_is_rehashed_to_match(self):
        f=self.fixture;f.append()
        f.records[0][0]['expectedAcl']['entries'].pop()
        f.records[0][1]['itemAfter']['acl']['entries'].pop();f.write()
        with self.assertRaisesRegex(RuntimeError,'CREATED_EXACT_PARTITION_ENTRY_REQUIRED'):
            self.resolve()

    def test_unknown_file_is_not_deleted_even_with_an_otherwise_valid_chain(self):
        self.complete(); f = self.fixture
        path = Path(f.config['keychainPath']); path.write_bytes(b'foreign')
        instance = L.Lease.__new__(L.Lease); instance.run = f.run; instance.config = f.config
        instance.helper_call = Mock(); instance.journal_path = f.run / 'journal.json'
        with self.assertRaisesRegex(RuntimeError, 'PRIVATE_DELETE_IDENTITY_UNKNOWN'):
            instance.delete_created({'original': {}}, {})
        instance.helper_call.assert_not_called()
        self.assertEqual(path.read_bytes(), b'foreign')

    def test_create_accepts_only_original_or_exact_tail_append(self):
        f = self.fixture; f.append(); f.append()
        private = Path(f.config['keychainPath'])
        login = {'path': '/login', 'dev': '1', 'ino': '2'}
        original = {'userDefault': login, 'effectiveDefault': login, 'user': [login], 'effective': [login],
                    'common': [], 'system': [], 'dynamic': []}
        private_id = {k: v for k, v in self.resolve()['identity'].items() if k != 'nlink'}
        appended = {**original, 'user': [login, private_id], 'effective': [login, private_id]}
        expected = L.state_paths(appended)
        permissions = {'status': 'PASS_EXACT_CREATED_KEYCHAIN_PERMISSIONS', 'createdIdentity': f.initial,
                       'observedMode': 0o644, 'securedMode': 0o600,
                       'keychain': {k: 0o600 if k == 'mode' else v for k, v in f.initial.items() if k != 'nlink'}}
        for after, passes in [(original, True), (appended, True),
                              ({**appended, 'user': [private_id, login]}, False),
                              ({**appended, 'effectiveDefault': private_id}, False)]:
            instance = L.Lease.__new__(L.Lease); instance.run=f.run; instance.config=f.config
            instance.journal_path=f.run/'journal.json'
            instance.helper_call=Mock(side_effect=[original, {'snapshot': after, 'keychain': private_id, 'creationPermissions': permissions}])
            journal={'original': original, 'allowedStates': [L.state_paths(original)], 'completed': []}
            with patch.object(L, 'verify_created_file'), patch.object(L, 'durable'):
                if passes:
                    instance.mutate('create', journal, expected)
                    self.assertEqual(journal['privateIdentity'], private_id)
                else:
                    with self.assertRaises(RuntimeError):
                        instance.mutate('create', journal, expected)

    def partition_run(self, failure=None):
        f=self.fixture;f.append();f.append()
        private=Path(f.config['keychainPath']);private.write_bytes(b'inert')
        before=copy.deepcopy(f.records[-1][1]['identity']);after={**before,'ino':'13'}
        before_item=copy.deepcopy(f.records[-1][1]['itemAfter']);after_item=copy.deepcopy(before_item)
        if failure=='missing-after-entry':after_item['acl']['entries'].pop()
        observed={'current':before,'oldLinks':1};closed=[];events=[]
        def info(identity,links=1):
            return SimpleNamespace(st_dev=int(identity['dev']),st_ino=int(identity['ino']),st_uid=identity['uid'],
                                   st_mode=stat.S_IFREG|identity['mode'],st_nlink=links)
        def proof(item,identity):return {**item,'keychain':{k:v for k,v in identity.items() if k!='nlink'}}
        instance=L.Lease.__new__(L.Lease);instance.config=f.config;instance.run=f.run;instance.journal_path=f.run/'journal.json'
        instance.require_guardian=Mock();instance.verify=Mock()
        instance.config['pythonIdentity']={'runtime':{'path':'/actual/python'}}
        instance.python_barrier=Mock(return_value={'pid':123,'start':'123456','uid':501,'ppid':1,'pgid':123,'executable':'/actual/python'})
        instance.helper_call=Mock(side_effect=lambda operation: proof(before_item,before) if len(events)==0 else proof(after_item,observed['current']))
        journal={'privateIdentity':proof(before_item,before)['keychain'],'completed':[],'actors':{}}
        def command(path,label,hashes,password,register):
            self.assertNotIn(900,closed);self.assertTrue((f.run/L.transition_name(3)).exists())
            register(123);events.append('child-reaped')
            observed.update(current=after,oldLinks=0)
            if failure=='child-after-write':raise RuntimeError('PARTITION_COMMAND_FAILED_1')
            if failure=='wrong-uid':observed['current']={**after,'uid':502}
            return {'status':'PASS_EXACT_PARTITION_COMMAND','exitCode':0,'target':path}
        def write_marker(path,value):
            self.assertNotIn(900,closed)
            if failure=='completion-write' and path.name.endswith('-complete.plist'):
                raise RuntimeError('TRANSITION_DURABILITY_FAILURE')
            with path.open('xb') as stream:stream.write(plistlib.dumps(value))
        original_lstat=Path.lstat
        patches=(patch.object(L.os,'O_NOFOLLOW',0x20000,create=True),patch.object(L.os,'open',side_effect=[900,901]),
                 patch.object(L.os,'close',side_effect=closed.append),
                 patch.object(L.os,'fstat',side_effect=lambda fd:info(before,observed['oldLinks']) if fd==900 else info(observed['current'])),
                 patch.object(Path,'lstat',lambda p,*a,**k:info(observed['current']) if p==private else original_lstat(p,*a,**k)),
                 patch.object(L,'write_transition_marker',side_effect=write_marker),patch.object(L,'durable'))
        from contextlib import ExitStack
        with ExitStack() as stack:
            for p in patches:stack.enter_context(p)
            if failure:
                with self.assertRaises(RuntimeError):
                    instance.configure_partitions(journal,[{'cdhash':p[7:]} for p in f.partitions],bytearray(b'inert'),SimpleNamespace(set_partitions=command))
            else:
                instance.configure_partitions(journal,[{'cdhash':p[7:]} for p in f.partitions],bytearray(b'inert'),SimpleNamespace(set_partitions=command))
        self.assertIn(900,closed)
        if failure:
            self.assertFalse((f.run/L.transition_name(3,True)).exists())
            self.assertEqual(journal['privateIdentity']['ino'],'12')
            with self.assertRaisesRegex(RuntimeError,'PRIVATE_TRANSITION_DURABILITY_GAP_UNKNOWN'):
                self.resolve()
        else:
            self.assertEqual(closed,[901,900]);self.assertEqual(journal['privateIdentity']['ino'],'13')
            self.assertEqual(self.resolve()['count'],3)
            self.assertEqual(instance.partition_observation['phase'],'complete')
            self.assertEqual(instance.partition_observation['commandExitCode'],0)
            self.assertEqual(instance.partition_observation['before']['partitionEntries'],1)
            self.assertEqual(instance.partition_observation['after']['partitionEntries'],1)
            instance.verify.assert_called_once_with('partition-transition',f.run/'partition-transition-audit.json')

    def test_partition_holds_old_descriptor_through_reaped_child_audit_and_completion(self):
        self.partition_run()

    def test_failed_partition_after_write_cannot_adopt_successor(self):
        self.partition_run('child-after-write')

    def test_partition_wrong_successor_uid_remains_unknown(self):
        self.partition_run('wrong-uid')

    def test_partition_completion_failure_keeps_intent_and_old_journal(self):
        self.partition_run('completion-write')

    def test_command_success_without_partition_does_not_complete_transition(self):
        self.partition_run('missing-after-entry')

    def test_both_sides_require_exact_partitions_and_only_integrity_bookkeeping_may_change(self):
        f=self.fixture;before=copy.deepcopy(f.item);after=copy.deepcopy(before)
        after['acl']['entries'].reverse()
        after['acl']['entries'].append({'delegate':False,'authorizations':['INTEGRITY'],'subject':{'kind':'INTEGRITY'}})
        L.validate_partition_continuity(before,after,f.partitions)
        for side in ('before','after'):
            for mutation in ('missing','broad','missing-cdhash','duplicate-cdhash','decrypt-changed','owner-changed'):
                left,right=copy.deepcopy(before),copy.deepcopy(before)
                changed=left if side=='before' else right
                if mutation=='missing':changed['acl']['entries'].pop()
                elif mutation=='broad':changed['acl']['entries'][1]['subject']['payload']['Partitions'].append('apple-tool:')
                elif mutation=='missing-cdhash':changed['acl']['entries'][1]['subject']['payload']['Partitions'].pop()
                elif mutation=='duplicate-cdhash':changed['acl']['entries'][1]['subject']['payload']['Partitions'][1]=f.partitions[0]
                elif mutation=='decrypt-changed':changed['acl']['entries'][0]['subject']['kind']='ANY'
                else:changed['acl']['owner']['delegate']=True
                with self.subTest(side=side,mutation=mutation),self.assertRaises(RuntimeError):
                    L.validate_partition_continuity(left,right,f.partitions)


class DescriptorContinuity(unittest.TestCase):
    def test_transition_writer_never_overwrites_records_and_rejects_oversize_before_open(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'complete.plist';path.write_bytes(b'original receipt')
            with patch.object(L.os,'O_NOFOLLOW',getattr(os,'O_NOFOLLOW',0),create=True):
                with self.assertRaises(FileExistsError):L.write_transition_marker(path,{'schemaVersion':1})
            self.assertEqual(path.read_bytes(),b'original receipt')
            with patch.object(L.os,'open') as opening:
                with self.assertRaisesRegex(RuntimeError,'TRANSITION_MARKER_LIMIT'):
                    L.write_transition_marker(path,{'tooLarge':'x'*16384})
                opening.assert_not_called()

    def test_replacement_requires_detached_old_inode_and_exact_private_successor(self):
        before={'path':'/owned/kc','apiPath':'/owned/kc','dev':'1','ino':'10','uid':501,'mode':0o600,'nlink':1}
        old=dict(st_dev=1,st_ino=10,st_uid=501,st_mode=stat.S_IFREG|0o600,st_nlink=0)
        after={**before,'ino':'11'}
        self.assertEqual(L.transition_file_state(before,SimpleNamespace(**old),after),'unlinked')
        for key,value in [('st_nlink',1),('st_uid',502),('st_dev',2),('st_ino',99),('st_mode',stat.S_IFLNK|0o600)]:
            with self.subTest(key=key), self.assertRaises(RuntimeError):
                L.transition_file_state(before,SimpleNamespace(**{**old,key:value}),after)
        self.assertEqual(L.transition_file_state(before,SimpleNamespace(**{**old,'st_nlink':1}),before),'same-inode')

    def test_real_replaced_file_cannot_inherit_a_recorded_inode(self):
        with tempfile.TemporaryDirectory() as tmp:
            private=Path(tmp).resolve()/'private.keychain-db';private.write_bytes(b'owned')
            info=private.stat();identity={'path':str(private),'apiPath':str(private),'dev':str(info.st_dev),'ino':str(info.st_ino),
                'uid':info.st_uid,'mode':stat.S_IMODE(info.st_mode),'nlink':info.st_nlink}
            successor=private.with_name('replacement');successor.write_bytes(b'unknown');os.replace(successor,private)
            self.assertNotEqual(private.stat().st_ino,info.st_ino)
            with self.assertRaisesRegex(RuntimeError,'PRIVATE_DELETE_IDENTITY_UNKNOWN'):
                L.verify_created_file(private,identity,info.st_uid)
            self.assertEqual(private.read_bytes(),b'unknown')

    @unittest.skipUnless(os.name=='posix','requires POSIX unlink/open descriptor semantics')
    def test_real_posix_atomic_replacement_leaves_the_held_predecessor_unlinked(self):
        with tempfile.TemporaryDirectory() as tmp:
            private=Path(tmp).resolve()/'private.keychain-db';private.write_bytes(b'owned');private.chmod(0o600)
            before=L.stat_identity(private,private.stat());fd=os.open(private,os.O_RDONLY|os.O_NOFOLLOW)
            try:
                successor=private.with_name('replacement');successor.write_bytes(b'controlled write');successor.chmod(0o600)
                os.replace(successor,private);after=L.stat_identity(private,private.stat())
                self.assertEqual(L.transition_file_state(before,os.fstat(fd),after),'unlinked')
                self.assertEqual(os.read(fd,32),b'owned')
                with self.assertRaisesRegex(RuntimeError,'PRIVATE_DELETE_IDENTITY_UNKNOWN'):
                    L.verify_created_file(private,before,os.getuid())
            finally:os.close(fd)


if __name__ == '__main__':
    unittest.main()
