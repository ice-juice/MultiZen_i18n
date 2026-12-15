"""Safety decisions only; Windows tests cannot establish native Keychain behavior."""
import copy
import errno
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('keychain_lease', Path(__file__).with_name('mac-keychain-lease.py'))
lease = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lease)
child_spec = importlib.util.spec_from_file_location('keychain_child', Path(__file__).with_name('mac-keychain-child.py'))
child_module = importlib.util.module_from_spec(child_spec)
child_spec.loader.exec_module(child_module)


class OwnerDeath(BaseException):
    """Simulated owner termination at a persisted boundary, not an OS/native claim."""


class BarrierPipe:
    def __init__(self, events):
        self.events = events
        self.sent = bytearray()
        self.closed = False

    def write(self, value):
        self.events.append('release')
        self.sent.extend(value)

    def flush(self):
        self.events.append('flush')

    def close(self):
        self.closed = True


def worker_harness():
    instance = lease.Lease.__new__(lease.Lease)
    instance.run = Path('/owned/run')
    instance.config_path = instance.run / 'config.json'
    instance.journal_path = instance.run / 'journal.json'
    instance.env = {}
    instance.config = {'pythonExecutable': os.path.realpath(sys.executable), 'nodeExecutable': os.path.realpath('node'),
                       'pythonIdentity': {'runtime': {'path': os.path.realpath('actual-python-image')}},
                       'uid': 501, 'projectRoot': '/owned/project', 'runDirectory': str(instance.run),
                       'roundtripOutput': '/owned/roundtrip.json', 'disabledOutput': '/owned/disabled.json'}
    actor = {'pid': 1234, 'start': '123456789', 'uid': 501, 'ppid': os.getpid(), 'pgid': 1234,
             'executable': instance.config['pythonIdentity']['runtime']['path'], 'status': 'running', 'children': []}
    instance.helper_call = Mock(return_value=copy.deepcopy(actor))
    instance.verify_python_binding = Mock(return_value=instance.config['pythonIdentity']['runtime']['path'])
    events = []
    child = SimpleNamespace(pid=1234, stdin=BarrierPipe(events), poll=Mock(return_value=None))
    return instance, actor, child, events


class LeaseDecisions(unittest.TestCase):
    def setUp(self):
        self.login = {'path': '/login.keychain-db', 'apiPath': '/login.keychain-db', 'dev': '1', 'ino': '2'}
        self.system = {'path': '/system.keychain', 'apiPath': '/system.keychain', 'dev': '1', 'ino': '3'}
        self.private = {'path': '/owned/private.keychain-db', 'apiPath': '/owned/private.keychain-db', 'dev': '1', 'ino': '4'}
        self.original = {'userDefault': self.login, 'effectiveDefault': self.login, 'user': [self.login],
                         'effective': [self.login, self.system], 'common': [self.system], 'system': [self.system], 'dynamic': []}
        self.selected = {**self.original, 'userDefault': self.private, 'effectiveDefault': self.private,
                         'user': [self.private], 'effective': [self.private, self.system]}
        self.allowed = [lease.state_paths(self.original), lease.state_paths(self.selected)]

    def test_exact_owned_transition(self):
        lease.owned_transition(self.original, self.selected, self.private['path'], self.allowed)
        lease.owned_transition(self.original, self.original, self.private['path'], self.allowed)

    def test_external_list_or_default_change_never_gets_overwritten(self):
        for field, value in [('user', [self.login, self.private]), ('userDefault', self.login), ('dynamic', [self.system])]:
            current = copy.deepcopy(self.selected)
            current[field] = value
            with self.assertRaises(RuntimeError):
                lease.owned_transition(self.original, current, self.private['path'], self.allowed)

    def test_replaced_original_file_is_not_same_restoration_target(self):
        current = copy.deepcopy(self.selected)
        current['common'][0]['ino'] = '999'
        with self.assertRaises(RuntimeError):
            lease.owned_transition(self.original, current, self.private['path'], self.allowed)

    def test_pid_reuse_and_live_exec_are_different_outcomes(self):
        instance = lease.Lease.__new__(lease.Lease)
        actor = {'pid': 123, 'start': '456', 'uid': 501, 'executable': '/owned/worker'}
        instance.helper_call = lambda *args, **kwargs: {'status': 'running', **actor, 'start': '999'}
        self.assertFalse(instance.same_actor(actor))
        instance.helper_call = lambda *args, **kwargs: {'status': 'running', **actor, 'executable': '/other'}
        with self.assertRaises(RuntimeError):
            instance.same_actor(actor)
        instance.helper_call = lambda *args, **kwargs: {'status': 'running', **actor}
        self.assertTrue(instance.same_actor(actor))
        transition = {**actor, 'allowedExecutables': ['/owned/worker', '/owned/exact-helper']}
        instance.helper_call = lambda *args, **kwargs: {'status': 'running', **actor, 'executable': '/owned/exact-helper'}
        self.assertTrue(instance.same_actor(transition))
        instance.helper_call = lambda *args, **kwargs: {'status': 'running', **actor, 'executable': '/other'}
        with self.assertRaises(RuntimeError):
            instance.same_actor(transition)

    def test_unregistered_launch_is_not_successful_cleanup(self):
        instance = lease.Lease.__new__(lease.Lease)
        with self.assertRaisesRegex(RuntimeError, 'UNREGISTERED_WORKER'):
            instance.stop_actors({'workerLaunchPending': {'pid': 123}, 'actors': {}}, True)
        for key in ('nativeHelperLaunchPending', 'partitionLaunchPending'):
            with self.assertRaisesRegex(RuntimeError, 'UNREGISTERED_NATIVE'):
                instance.stop_actors({key: True, 'actors': {}}, True)

    def test_worker_interruptions_preserve_durable_pending_before_any_release(self):
        for interruption in ('before_spawn', 'spawn_return', 'after_spawn', 'before_registration', 'registration_write_failed'):
            with self.subTest(interruption=interruption):
                instance, actor, child, events = worker_harness()
                journal, persisted = {'actors': {}}, {}
                writes = 0

                def save(_path, value):
                    nonlocal writes
                    writes += 1
                    if interruption == 'registration_write_failed' and writes == 3:
                        raise OwnerDeath()
                    persisted.clear()
                    persisted.update(copy.deepcopy(value))
                    events.append('persist-' + str(writes))
                    if (interruption == 'before_spawn' and writes == 1) or (interruption == 'after_spawn' and writes == 2):
                        raise OwnerDeath()

                def spawn(*_args, **_kwargs):
                    self.assertEqual(persisted['workerLaunchPending']['phase'], 'before-spawn')
                    events.append('spawn')
                    if interruption == 'spawn_return':
                        raise OwnerDeath()
                    return child

                if interruption == 'before_registration':
                    instance.helper_call.side_effect = OwnerDeath()
                with patch.object(lease, 'durable', side_effect=save), patch.object(lease.subprocess, 'Popen', side_effect=spawn):
                    with self.assertRaises(OwnerDeath):
                        instance.start_worker('probe', journal, 'A', 0)
                self.assertTrue(persisted['workerLaunchPending'])
                self.assertEqual(child.stdin.sent, b'')
                self.assertNotIn('release', events)
                with self.assertRaisesRegex(RuntimeError, 'UNREGISTERED_WORKER_IDENTITY_UNKNOWN'):
                    instance.stop_actors(persisted, True)

    def test_registration_is_durable_before_worker_release_for_every_fixed_worker(self):
        for name, role, sequence in [('probe', 'A', 0), ('probe', 'B', 1), ('probe', 'D', 2), ('probe', 'A', 3),
                                     ('roundtrip', None, 0), ('disabled', None, 0)]:
            with self.subTest(name=name, role=role, sequence=sequence):
                instance, actor, child, events = worker_harness()
                journal, persisted = {'actors': {}}, {}

                def save(_path, value):
                    persisted.clear()
                    persisted.update(copy.deepcopy(value))
                    events.append('registered' if value.get('workerLaunchPending') is None else 'intent')

                with patch.object(lease, 'durable', side_effect=save), patch.object(lease.subprocess, 'Popen', return_value=child) as spawn:
                    result, registered, _output, _timeout = instance.start_worker(name, journal, role, sequence)
                self.assertIs(result, child)
                self.assertEqual(events, ['intent', 'intent', 'registered', 'release', 'flush'])
                self.assertIsNone(persisted['workerLaunchPending'])
                self.assertEqual(persisted['actors']['1234:123456789'], registered)
                self.assertEqual(registered['allowedExecutables'], [instance.config['pythonIdentity']['runtime']['path'], instance.config['nodeExecutable']])
                self.assertEqual(registered['pgid'], child.pid)
                self.assertEqual(child.stdin.sent, b'1')
                self.assertTrue(child.stdin.closed)
                args = spawn.call_args.args[0]
                self.assertEqual(args[0], instance.config['pythonExecutable'])
                self.assertEqual(args[4], 'worker-' + name)
                self.assertEqual(spawn.call_args.kwargs['stdin'], lease.subprocess.PIPE)
                self.assertTrue(spawn.call_args.kwargs['start_new_session'])

    def test_interrupt_after_durable_registration_still_never_releases_unrecorded_worker(self):
        instance, actor, child, events = worker_harness()
        journal, persisted = {'actors': {}}, {}

        def save(_path, value):
            persisted.clear()
            persisted.update(copy.deepcopy(value))
            if value.get('workerLaunchPending') is None:
                raise OwnerDeath()

        with patch.object(lease, 'durable', side_effect=save), patch.object(lease.subprocess, 'Popen', return_value=child):
            with self.assertRaises(OwnerDeath):
                instance.start_worker('disabled', journal)
        self.assertIsNone(persisted['workerLaunchPending'])
        self.assertIn('1234:123456789', persisted['actors'])
        self.assertEqual(child.stdin.sent, b'')
        self.assertTrue(child.stdin.closed)

    def test_root_observer_accepts_only_fixed_python_to_node_exec_transition(self):
        instance, actor, child, events = worker_harness()
        initial = {**actor, 'allowedExecutables': [instance.config['pythonIdentity']['runtime']['path'], instance.config['nodeExecutable']],
                   'finalExecutable': instance.config['nodeExecutable'], 'execTransitionComplete': False}
        node = {**actor, 'executable': instance.config['nodeExecutable']}
        journal = {'actors': {}}
        instance.helper_call.return_value = node
        with patch.object(lease, 'durable'), patch.object(lease.os, 'getuid', return_value=501, create=True):
            instance.observe_tree(initial, journal)
            self.assertTrue(initial['execTransitionComplete'])
            self.assertEqual(journal['actors']['1234:123456789']['allowedExecutables'], [instance.config['nodeExecutable']])
            for changed in ({'executable': instance.config['pythonExecutable']}, {'executable': instance.config['pythonIdentity']['runtime']['path']}, {'executable': '/unbound'}, {'pgid': 9876}, {'start': 'reused'}):
                instance.helper_call.return_value = {**node, **changed}
                with self.assertRaisesRegex(RuntimeError, 'OWNED_PROCESS_IDENTITY_CHANGED'):
                    instance.observe_tree(initial, journal)

    def test_fixed_launcher_rejects_extra_commands_and_eof_never_executes_node(self):
        instance, _actor, _child, _events = worker_harness()
        for operation, extra in [('worker-shell', []), ('worker-disabled', ['--eval', '1']),
                                  ('worker-probe', ['A', '2']), ('worker-probe', ['B', '1', '/other-output'])]:
            with self.assertRaises(ValueError):
                child_module.worker_command(instance.config, operation, extra)
        with tempfile.TemporaryDirectory() as tmp:
            run = Path(tmp).resolve()
            (run / 'mac-keychain-fixture').write_bytes(b'inert test helper')
            config = {**instance.config, 'runDirectory': str(run),
                      'helperSha256': lease.hashlib.sha256(b'inert test helper').hexdigest()}
            path = run / 'config.json'
            path.write_text(json.dumps(config))
            with patch.object(child_module.os, 'read', return_value=b''), patch.object(child_module.os, 'execve', create=True) as execute:
                self.assertEqual(child_module.main([str(path), 'worker-roundtrip']), 4)
                execute.assert_not_called()

    def test_restore_lock_deadline_is_bounded_and_never_uses_blocking_flock(self):
        for failure in (BlockingIOError(errno.EWOULDBLOCK, 'held'), InterruptedError(errno.EINTR, 'signal')):
            with self.subTest(errno=failure.errno):
                now = [100.0]
                calls, sleeps = [], []

                def flock(fd, flags):
                    calls.append((fd, flags, now[0]))
                    raise failure

                def pause(seconds):
                    sleeps.append(seconds)
                    now[0] += seconds

                locking = SimpleNamespace(LOCK_EX=2, LOCK_NB=4, flock=flock)
                with self.assertRaisesRegex(RuntimeError, 'FAIL_CLEANUP_UNKNOWN_RESTORE_LOCK_TIMEOUT'):
                    lease.acquire_restore_lock(9, 100.12, locking, clock=lambda: now[0], pause=pause)
                self.assertTrue(all(fd == 9 and flags == 6 and when < 100.12 for fd, flags, when in calls))
                self.assertAlmostEqual(now[0], 100.12)
                self.assertTrue(all(0 < seconds <= 0.05 for seconds in sleeps))

    def test_restore_lock_can_succeed_before_deadline_and_does_not_swallow_other_errors(self):
        now = [0.0]
        flock = Mock(side_effect=[BlockingIOError(errno.EAGAIN, 'held'), None])
        locking = SimpleNamespace(LOCK_EX=2, LOCK_NB=4, flock=flock)
        lease.acquire_restore_lock(9, 1.0, locking, clock=lambda: now[0], pause=lambda seconds: now.__setitem__(0, now[0] + seconds))
        self.assertEqual(flock.call_count, 2)
        self.assertEqual(flock.call_args.args, (9, 6))
        locking.flock = Mock(side_effect=OSError(errno.EIO, 'unavailable'))
        with self.assertRaises(OSError):
            lease.acquire_restore_lock(9, 1.0, locking, clock=lambda: now[0])
        self.assertEqual(locking.flock.call_count, 1)

    def test_only_bound_launcher_to_stable_actual_python_image_is_accepted(self):
        instance, actor, _child, _events = worker_harness()
        entry = {**actor, 'executable': instance.config['pythonExecutable']}
        instance.helper_call.side_effect = [entry, actor, actor]
        with patch.object(lease.time, 'sleep'):
            result = instance.python_barrier(actor['pid'], 'TEST_BARRIER')
        self.assertEqual(result['executable'], instance.config['pythonIdentity']['runtime']['path'])
        self.assertNotEqual(result['executable'], instance.config['pythonExecutable'])
        self.assertEqual(instance.helper_call.call_count, 3)
        self.assertTrue(all(call.kwargs['process_timeout'] <= 2 for call in instance.helper_call.call_args_list))

    def test_unknown_reverse_exec_and_changed_identity_do_not_release_a_barrier(self):
        for change in [{'executable':'/same-prefix/unbound-python'}, {'pid':1235}, {'uid':502}, {'pgid':99}, {'start':'999'}]:
            instance, actor, _child, _events = worker_harness()
            instance.helper_call.side_effect=[actor,{**actor,**change}]
            with patch.object(lease.time,'sleep'), self.assertRaises(RuntimeError):
                instance.python_barrier(actor['pid'],'TEST_BARRIER')
        instance, actor, _child, _events = worker_harness()
        instance.helper_call.side_effect=[actor,{**actor,'executable':instance.config['pythonExecutable']}]
        with patch.object(lease.time,'sleep'), self.assertRaisesRegex(RuntimeError,'EXECUTABLE'):
            instance.python_barrier(actor['pid'],'TEST_BARRIER')

    def test_barrier_wait_includes_helper_time_in_one_absolute_deadline(self):
        instance, actor, _child, _events=worker_harness()
        with patch.object(lease.time,'monotonic',side_effect=[10,10.1,15.1]), self.assertRaisesRegex(RuntimeError,'DEADLINE_UNKNOWN'):
            instance.python_barrier(actor['pid'],'TEST_BARRIER')
        self.assertEqual(instance.helper_call.call_count,1)

    def test_unregistered_native_helper_gets_eof_but_pending_remains_unknown(self):
        with tempfile.TemporaryDirectory() as tmp:
            instance, _actor, child, events=worker_harness();instance.run=Path(tmp);instance.helper=instance.run/'helper'
            instance.helper.write_bytes(b'inert');instance.config['helperSha256']=lease.hashlib.sha256(b'inert').hexdigest()
            instance.config_path=instance.run/'config.json';(instance.run/'config.plist').write_bytes(b'inert plist')
            instance.tracking={'actors':{}};instance.journal_path=instance.run/'journal.json'
            child.communicate=Mock();instance.python_barrier=Mock(side_effect=RuntimeError('NATIVE_HELPER_BARRIER_EXECUTABLE'))
            saved=[]
            with (patch.object(lease,'read',return_value=instance.config),patch.object(lease.plistlib,'loads',return_value=instance.config),
                  patch.object(lease,'durable',side_effect=lambda p,v:saved.append(copy.deepcopy(v))),patch.object(lease.subprocess,'Popen',return_value=child)):
                with self.assertRaisesRegex(RuntimeError,'NATIVE_HELPER_BARRIER_EXECUTABLE'):
                    lease.Lease.helper_call(instance,'identities')
            self.assertTrue(child.stdin.closed);self.assertEqual(child.stdin.sent,b'');child.communicate.assert_not_called()
            self.assertEqual(saved[-1]['nativeHelperLaunchPending']['pid'],child.pid);self.assertEqual(saved[-1]['actors'],{})
            with self.assertRaisesRegex(RuntimeError,'UNREGISTERED_NATIVE_IDENTITY_UNKNOWN'):
                instance.stop_actors(saved[-1],True)

    def test_guardian_done_marker_does_not_hide_unknown_cleanup(self):
        with tempfile.TemporaryDirectory() as tmp:
            run=Path(tmp);(run/'done.json').write_text('{}')
            instance=SimpleNamespace(run=run,journal_path=run/'journal.json',python_actor={'pid':550},
                restore=Mock(side_effect=RuntimeError('UNREGISTERED_NATIVE_IDENTITY_UNKNOWN')))
            saved={}
            with (patch.object(lease,'Lease',return_value=instance),patch.object(lease,'read',return_value={'owner':{'pid':500}}),
                  patch.object(lease,'durable',side_effect=lambda p,v:saved.__setitem__(Path(p).name,copy.deepcopy(v)))):
                lease.guardian(run/'config.json')
            self.assertEqual(saved['guardian.json']['status'],'FAIL_CLEANUP_UNKNOWN')
            self.assertEqual(saved['guardian.json']['error'],'UNREGISTERED_NATIVE_IDENTITY_UNKNOWN')

    def test_failure_before_identities_never_claims_preprovisioning_or_native_gate(self):
        with tempfile.TemporaryDirectory() as tmp:
            run=Path(tmp);(run/'guardian-ready.json').write_text('{}');output=run/'fixture.json'
            actor={'pid':550,'start':'100','uid':501,'executable':'/actual/python'}
            instance=SimpleNamespace(run=run,config_path=run/'config.json',journal_path=run/'journal.json',env={},
                config={'context':{},'sourceSha256':{},'output':str(output),'pythonExecutable':'/entry/python'},python_actor=actor,
                helper_call=Mock(side_effect=[self.original,RuntimeError('NATIVE_HELPER_BARRIER_EXECUTABLE')]),
                verify_python_binding=Mock(),require_python_actor=Mock(),same_actor=Mock(return_value=True),
                restore=Mock(side_effect=RuntimeError('UNREGISTERED_NATIVE_IDENTITY_UNKNOWN')),
                last_observation={'operation':'snapshot','result':self.original},native_failure=None,contract_failure=None,failed_probe=None)
            guard=SimpleNamespace(pid=550,poll=lambda:None,wait=lambda timeout:None);saved={}
            def read_mock(path):
                return actor if Path(path).name=='guardian-ready.json' else {'status':'FAIL_CLEANUP_UNKNOWN','error':'UNREGISTERED_NATIVE_IDENTITY_UNKNOWN'}
            locking=SimpleNamespace(LOCK_EX=2,LOCK_NB=4,flock=Mock())
            with (patch.dict(sys.modules,{'fcntl':locking}),patch.dict(os.environ,{'HOME':str(run)}),
                  patch.object(lease,'Lease',return_value=instance),patch.object(lease,'read',side_effect=read_mock),
                  patch.object(lease,'durable',side_effect=lambda p,v:saved.__setitem__(Path(p).name,copy.deepcopy(v))),
                  patch.object(lease,'private_plist'),patch.object(lease.os,'open',return_value=99),patch.object(lease.os,'close'),
                  patch.object(lease.os,'O_NOFOLLOW',0x20000,create=True),
                  patch.object(lease.os,'fstat',return_value=SimpleNamespace(st_mode=lease.stat.S_IFREG|0o600,st_uid=501,st_nlink=1)),
                  patch.object(lease.os,'getuid',return_value=501,create=True),patch.object(lease.signal,'signal'),
                  patch.object(lease.subprocess,'Popen',return_value=guard)):
                with self.assertRaisesRegex(RuntimeError,'FIXTURE_FAILED'):lease.execute(run/'config.json','gate')
            report=saved['fixture.json'];self.assertFalse(report['preprovisionedBeforeBusiness']);self.assertFalse(report['nativeFixtureExecuted'])
            self.assertEqual(report['nativeGate'],{'status':'NOT_EXECUTED','probes':[]});self.assertEqual(report['status'],'FAIL')
            self.assertEqual(report['guardianEvidence']['status'],'FAIL_CLEANUP_UNKNOWN')
            self.assertIn('UNREGISTERED_NATIVE_IDENTITY_UNKNOWN',report['cleanupErrors']);self.assertNotIn('cleanup',report)


class NativeSettingsReadback(unittest.TestCase):
    """Real helper_call/audit decisions; subprocess results are simulated, not native evidence."""
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.run = Path(self.temp.name).resolve()
        self.instance = lease.Lease.__new__(lease.Lease)
        self.instance.run = self.run
        self.instance.helper = self.run / 'inert-helper'
        self.instance.helper.write_bytes(b'inert')
        self.instance.config_path = self.run / 'config.json'
        self.instance.config = {'keychainPath': '/owned/run[1]+/private.keychain-db', 'uid': 501,
                                'helperSha256': lease.hashlib.sha256(b'inert').hexdigest()}
        self.instance.config_path.write_text(json.dumps(self.instance.config))
        (self.run / 'config.plist').write_bytes(lease.plistlib.dumps(self.instance.config))
        self.instance.tracking = None
        self.instance.env = {}
        self.instance.require_guardian = Mock()
        self.instance.verify = Mock()
        self.instance.last_observation = None
        self.instance.native_failure = None
        self.instance.native_settings_observation = None
        self.prefix = 'Keychain "' + self.instance.config['keychainPath'] + '"'
        self.line = self.prefix + ' no-timeout'
        patcher = patch.object(lease.subprocess, 'run')
        self.command = patcher.start()
        self.addCleanup(patcher.stop)

    def output(self, stderr, code=0, stdout=b''):
        self.command.return_value = SimpleNamespace(stdout=stdout, stderr=stderr, returncode=code)

    def test_exact_public_stderr_format_is_read_through_the_fixed_command(self):
        raw = (self.line + '\n').encode()
        self.output(raw)
        result = self.instance.helper_call('settings')
        self.command.assert_called_once_with(['/usr/bin/security', 'show-keychain-info', self.instance.config['keychainPath']],
                                             input=None, stdout=lease.subprocess.PIPE, stderr=lease.subprocess.PIPE,
                                             env={}, timeout=20)
        self.assertEqual(result, {'noTimeout': True, 'lockOnSleep': False, 'exitCode': 0,
                                  'rawTextSha256': lease.hashlib.sha256(self.line.encode()).hexdigest()})
        observed = self.instance.native_settings_observation
        self.assertEqual(observed, {'exitCode': 0, 'stdoutBytes': 0, 'stderrBytes': len(raw),
                                    'stdoutSha256': lease.hashlib.sha256(b'').hexdigest(),
                                    'stderrSha256': lease.hashlib.sha256(raw).hexdigest(),
                                    'utf8Valid': True, 'expectedFormatMatched': True, 'knownText': self.line})

    def test_colon_flags_wrong_path_and_extra_content_never_become_valid_settings(self):
        for text in (self.prefix + ': no-timeout', self.prefix + ' lock-on-sleep no-timeout',
                     self.prefix + ' use-lock-interval no-timeout', self.prefix + ' timeout=60s',
                     self.prefix + ' unexpected no-timeout', 'Keychain "/other" no-timeout',
                     self.line.replace('[1]+', '1'), self.line + ' extra', ' ' + self.line,
                     self.line + '\nextra', self.line + '\n\n'):
            with self.subTest(text=text):
                self.output(text.encode())
                with self.assertRaisesRegex(RuntimeError, 'PRIVATE_TIMEOUT_SETTINGS_UNKNOWN'):
                    self.instance.helper_call('settings')
                self.assertFalse(self.instance.native_settings_observation['expectedFormatMatched'])
        self.output((self.line + '\n').encode(), stdout=b'unexpected stdout\n')
        with self.assertRaisesRegex(RuntimeError, 'PRIVATE_TIMEOUT_SETTINGS_UNKNOWN'):
            self.instance.helper_call('settings')

    def test_nonzero_exit_is_rejected_even_when_the_line_matches(self):
        self.output((self.line + '\n').encode(), code=17)
        with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_settings_17'):
            self.instance.helper_call('settings')
        self.assertEqual(self.instance.native_settings_observation['exitCode'], 17)
        self.assertTrue(self.instance.native_settings_observation['expectedFormatMatched'])
        self.assertEqual(self.instance.native_failure['operation'], 'settings')

    def test_unknown_or_invalid_output_records_hashes_without_raw_text(self):
        for raw in (b'\xff', b'unrecognized diagnostic', b'x' * 6000):
            with self.subTest(length=len(raw)):
                self.output(raw)
                with self.assertRaisesRegex(RuntimeError, 'PRIVATE_TIMEOUT_SETTINGS_UNKNOWN'):
                    self.instance.helper_call('settings')
                observed = self.instance.native_settings_observation
                self.assertNotIn('knownText', observed)
                self.assertEqual(observed['stderrBytes'], len(raw))
                self.assertEqual(observed['stderrSha256'], lease.hashlib.sha256(raw).hexdigest())
                self.assertEqual(observed['utf8Valid'], raw != b'\xff')

    def test_known_but_rejected_flags_are_diagnostic_only(self):
        for suffix in (' lock-on-sleep no-timeout', ' use-lock-interval no-timeout', ' timeout=60s'):
            text = self.prefix + suffix
            self.output((text + '\n').encode())
            with self.assertRaisesRegex(RuntimeError, 'PRIVATE_TIMEOUT_SETTINGS_UNKNOWN'):
                self.instance.helper_call('settings')
            self.assertEqual(self.instance.native_settings_observation['knownText'], text)
            self.assertFalse(self.instance.native_settings_observation['expectedFormatMatched'])

    def test_audit_attaches_verified_settings_after_the_c_json_observation(self):
        audit = {'keychain': {'path': self.instance.config['keychainPath']}, 'passwordDataRead': False}
        self.command.side_effect = [SimpleNamespace(stdout=json.dumps(audit).encode(), stderr=b'', returncode=0),
                                   SimpleNamespace(stdout=b'', stderr=(self.line + '\n').encode(), returncode=0)]
        with (patch.object(lease, 'creation_record', return_value=audit['keychain']),
              patch.object(lease, 'verify_created_file'), patch.object(lease, 'durable') as durable):
            result = self.instance.audit('sealed')
        self.assertTrue(result['nativeSettings']['noTimeout'])
        self.assertFalse(result['nativeSettings']['lockOnSleep'])
        durable.assert_called_once_with(self.run / 'audit-sealed.json', result)
        self.instance.verify.assert_called_once_with('seal', self.run / 'audit-sealed.json')

    def test_failed_settings_does_not_save_or_validate_a_sealed_audit(self):
        audit = {'keychain': {'path': self.instance.config['keychainPath']}}
        self.command.side_effect = [SimpleNamespace(stdout=json.dumps(audit).encode(), stderr=b'', returncode=0),
                                   SimpleNamespace(stdout=b'', stderr=(self.prefix + ': no-timeout\n').encode(), returncode=0)]
        with (patch.object(lease, 'creation_record', return_value=audit['keychain']),
              patch.object(lease, 'verify_created_file'), patch.object(lease, 'durable') as durable):
            with self.assertRaisesRegex(RuntimeError, 'PRIVATE_TIMEOUT_SETTINGS_UNKNOWN'):
                self.instance.audit('sealed')
        durable.assert_not_called()
        self.instance.verify.assert_not_called()
        self.assertEqual(self.instance.last_observation, {'operation': 'audit', 'result': audit})
        self.assertFalse(self.instance.native_settings_observation['expectedFormatMatched'])


class NativeProcessObservation(unittest.TestCase):
    """Real observation/reaping decisions with inert Popen and native-command boundaries."""
    def setUp(self):
        NativeSettingsReadback.setUp(self)
        self.actor = {'pid': 1234, 'start': '5678', 'uid': 501, 'ppid': 100, 'pgid': 1234,
                      'executable': '/owned/python'}
        self.child = SimpleNamespace(pid=1234, poll=Mock(side_effect=[None, 0]))
        self.instance.active_fault_child = self.child

    def failure(self, phase='bsd', error=errno.ESRCH, size=0, pid=1234, kill_error=0):
        label = 'PROCESS_IDENTITY_UNKNOWN' if phase == 'bsd' else 'PROCESS_PATH'
        raw = (f'KEYCHAIN_PROCESS_OBSERVATION:phase={phase} pid={pid} bytes={size} errno={error} expected=136 '
               f'killResult={0 if phase == "bsd" else -2} killErrno={kill_error}\nKEYCHAIN_FIXTURE:{label}:0\n').encode()
        return SimpleNamespace(stdout=b'', stderr=raw, returncode=1)

    def result(self, actor=None, absent=True, evidence=True):
        value = {'status': 'absent', 'pid': 1234} if absent else {'status': 'running', **(actor or self.actor)}
        raw = b'KEYCHAIN_PROCESS_OBSERVATION:phase=bsd pid=1234 bytes=0 errno=3 expected=136 killResult=-1 killErrno=3\n' if absent and evidence else b''
        return SimpleNamespace(stdout=json.dumps(value).encode(), stderr=raw, returncode=0)

    def observe(self, expected=None, **kwargs):
        return self.instance.observe_process(1234, 'test-owned-exit', self.actor if expected is None else expected, **kwargs)

    def test_exact_child_newly_reaped_allows_one_native_esrch_recheck(self):
        self.command.side_effect = [self.failure(), self.result()]
        with patch.object(lease.os, 'kill') as signal, patch.object(lease.os, 'waitpid', create=True) as wait:
            self.assertEqual(self.observe(), {'status': 'absent', 'pid': 1234})
        signal.assert_not_called();wait.assert_not_called()
        self.assertEqual(self.command.call_count, 2)
        self.assertEqual(self.child.poll.call_count, 2)
        rows = self.instance.process_rechecks[0]
        self.assertEqual(rows['first']['errorLabel'], 'PROCESS_IDENTITY_UNKNOWN')
        self.assertEqual(rows['first']['recheckAuthorizedBy'], {'slot': 'active_fault_child', 'pid': 1234, 'returnCode': 0})
        self.assertEqual(rows['second']['native']['killErrno'], errno.ESRCH)
        self.assertLessEqual(self.command.call_args.kwargs['timeout'], 1)

    def test_owned_exit_can_become_waitable_after_both_immediate_polls(self):
        self.child.poll.side_effect = [None, None, None, 0]
        self.command.side_effect = [self.failure(), self.result()]
        with patch.object(lease.time, 'sleep'), patch.object(lease.os, 'kill') as signal, patch.object(lease.os, 'waitpid', create=True) as wait:
            self.assertEqual(self.observe(), {'status': 'absent', 'pid': 1234})
        signal.assert_not_called();wait.assert_not_called()
        self.assertEqual(self.child.poll.call_count, 4);self.assertEqual(self.command.call_count, 2)
        pair = self.instance.process_rechecks[-1];record = pair['first']['ownedExitWait']
        self.assertEqual(pair['first']['ownedPopenPollsAfterFailure'][0]['returnCode'], None)
        self.assertEqual([row['returnCode'] for row in record['attempts']], [None, 0])
        self.assertTrue(record['exitObserved']);self.assertLessEqual(record['deadline'] - record['startedMonotonic'], 1)
        self.assertEqual(pair['deadline'], record['deadline']);self.assertLess(pair['completedMonotonic'], record['deadline'])

    def test_owned_exit_still_running_is_bounded_and_keeps_original_native_failure(self):
        self.child.poll.side_effect = None;self.child.poll.return_value = None
        self.command.side_effect = [self.failure()]
        with patch.object(lease.time, 'sleep'), patch.object(lease.os, 'kill') as signal:
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):self.observe()
        signal.assert_not_called();self.assertEqual(self.command.call_count, 1);self.assertEqual(self.child.poll.call_count, 7)
        record = self.instance.process_observations[0]['ownedExitWait']
        self.assertFalse(record['exitObserved']);self.assertEqual(record['failure'], 'OWNED_EXIT_NOT_CONFIRMED')
        self.assertEqual(self.instance.native_failure['diagnostic'], self.failure().stderr.decode())

    def test_owned_exit_wait_and_native_recheck_share_original_deadline(self):
        clock = [10.0]
        self.child.poll.side_effect = [None, None, None, 0]
        self.command.side_effect = [self.failure(), self.result()]
        with (patch.object(lease.time, 'monotonic', side_effect=lambda: clock[0]),
              patch.object(lease.time, 'sleep', side_effect=lambda duration: clock.__setitem__(0, clock[0] + duration))):
            self.assertEqual(self.observe(process_timeout=0.12)['status'], 'absent')
        pair = self.instance.process_rechecks[-1];record = pair['first']['ownedExitWait']
        self.assertAlmostEqual(record['deadline'], 10.12);self.assertAlmostEqual(pair['deadline'], 10.12)
        self.assertAlmostEqual(self.command.call_args_list[1].kwargs['timeout'], 10.12 - clock[0])
        self.assertLess(self.command.call_args_list[1].kwargs['timeout'], 0.05)

    def test_owned_exit_poll_refuses_changed_binding_pending_launch_and_poll_errors(self):
        original = copy.deepcopy(self.instance.config)
        changes = [lambda: setattr(self.instance, 'active_fault_child', SimpleNamespace(pid=1234, poll=Mock(return_value=0))),
                   lambda: setattr(self.child, 'pid', 5678), lambda: self.instance.helper.write_bytes(b'changed'),
                   lambda: self.instance.config_path.write_text('{}'), lambda: self.instance.config.update(uid=502),
                   lambda: setattr(self.instance, 'tracking', {'workerLaunchPending': {'pid': 99}})]
        for change in [*changes, None]:
            self.instance.active_fault_child = self.child;self.child.pid = 1234;self.instance.tracking = None
            self.instance.config = copy.deepcopy(original);self.instance.helper.write_bytes(b'inert')
            self.instance.config_path.write_text(json.dumps(original));self.instance.process_observations = []
            polls = [0]
            def poll():
                polls[0] += 1
                if polls[0] < 3:return None
                if change is None:raise OSError(errno.EPERM, 'denied')
                change();return 0
            self.child.poll.side_effect = poll;self.command.reset_mock();self.command.side_effect = [self.failure()]
            with patch.object(lease.time, 'sleep'), patch.object(lease.os, 'kill') as signal:
                with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):self.observe()
            signal.assert_not_called();self.assertEqual(self.command.call_count, 1)
            self.assertFalse(self.instance.process_observations[0]['ownedExitWait']['exitObserved'])

    def test_owned_exit_wait_requires_exact_original_native_error_packet(self):
        for failure in (self.failure('path'), self.failure(error=errno.EINTR),
                        SimpleNamespace(returncode=1, stdout=b'{}', stderr=self.failure().stderr),
                        SimpleNamespace(returncode=1, stdout=b'', stderr=b'extra\n' + self.failure().stderr)):
            self.child.poll.reset_mock();self.child.poll.side_effect = None;self.child.poll.return_value = None
            self.command.reset_mock();self.command.side_effect = [failure]
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):self.observe()
            self.assertEqual(self.command.call_count, 1);self.assertEqual(self.child.poll.call_count, 2)

    def test_path_exit_failure_requires_original_executable_even_with_a_declared_transition(self):
        self.command.side_effect = [self.failure('path'), self.result(absent=False)]
        self.assertEqual(self.observe()['start'], self.actor['start'])
        self.child.poll.reset_mock(side_effect=True);self.child.poll.side_effect = [None, 0]
        self.command.side_effect = [self.failure('path'), self.result({**self.actor, 'executable': '/owned/node'}, absent=False)]
        expected = {**self.actor, 'allowedExecutables': ['/owned/python', '/owned/node']}
        with self.assertRaisesRegex(RuntimeError, 'PROCESS_RECHECK_IDENTITY_CHANGED'):
            self.observe(expected)

    def test_permissions_positive_short_structure_or_other_errno_never_retry(self):
        for failure in (self.failure(error=errno.EPERM), self.failure(error=errno.EACCES),
                        self.failure(size=64), self.failure(error=errno.EINVAL), self.failure(kill_error=errno.EPERM)):
            self.child.poll.side_effect = [None, 0];self.command.reset_mock();self.command.side_effect = None;self.command.return_value = failure
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):
                self.observe()
            self.assertEqual(self.command.call_count, 1)

    def test_missing_ownership_expected_first_reap_or_launch_completion_never_retries(self):
        for variant in ('foreign-pid', 'no-expected', 'already-reaped', 'still-running', 'changed-handle', 'launch-pending'):
            with self.subTest(variant=variant):
                self.instance.active_fault_child = self.child;self.child.pid=1234;self.child.poll.side_effect=[None,0]
                self.instance.tracking=None;expected=self.actor
                self.command.reset_mock();self.command.side_effect=None;self.command.return_value=self.failure()
                if variant=='foreign-pid':self.child.pid=5678
                elif variant=='no-expected':expected={'pid':1234}
                elif variant=='already-reaped':self.child.poll.side_effect=[0,0]
                elif variant=='still-running':self.child.poll.side_effect=[None,None]
                elif variant=='launch-pending':self.instance.tracking={'workerLaunchPending':{'pid':1234}}
                else:
                    def replace(*_args, **_kwargs):
                        self.instance.active_fault_child=SimpleNamespace(pid=1234,poll=Mock(return_value=0))
                        return self.failure()
                    self.command.side_effect=replace
                with self.assertRaisesRegex(RuntimeError,'NATIVE_HELPER_FAILED_process_1'):self.observe(expected)
                self.assertEqual(self.command.call_count,1)
                if variant=='launch-pending':self.assertEqual(self.instance.tracking,{'workerLaunchPending':{'pid':1234}})

    def test_second_unknown_never_retries_again_or_claims_absent(self):
        self.command.side_effect=[self.failure(),self.failure()]
        with self.assertRaisesRegex(RuntimeError,'NATIVE_HELPER_FAILED_process_1'):self.observe()
        self.assertEqual(self.command.call_count,2)
        self.assertEqual([row['exitCode'] for row in self.instance.process_observations],[1,1])

    def test_reused_pid_or_changed_live_identity_is_not_accepted(self):
        for change in ({'start':'9999'},{'pid':5678},{'uid':502},{'ppid':999},{'pgid':999},{'executable':'/foreign'}):
            self.child.poll.side_effect=[None,0];self.command.side_effect=[self.failure(),self.result({**self.actor,**change},absent=False)]
            with self.assertRaisesRegex(RuntimeError,'PROCESS_RECHECK_IDENTITY_CHANGED'):self.observe()

    def test_absent_requires_native_esrch_proof(self):
        self.command.side_effect=[self.failure(),self.result(evidence=False)]
        with self.assertRaisesRegex(RuntimeError,'PROCESS_RECHECK_ABSENCE_UNPROVEN'):self.observe()

    def test_recheck_uses_original_deadline_and_never_resets_budget(self):
        self.command.side_effect=[self.failure(),self.result()]
        with patch.object(lease.time,'monotonic',side_effect=[10,10.1,10.4,10.5,10.55]):self.observe(process_timeout=0.6)
        self.assertAlmostEqual(self.command.call_args_list[0].kwargs['timeout'],0.5)
        self.assertAlmostEqual(self.command.call_args_list[1].kwargs['timeout'],0.1)
        self.child.poll.side_effect=[None,0];self.command.reset_mock();self.command.side_effect=[self.failure()]
        with patch.object(lease.time,'monotonic',side_effect=[10,10.1,10.2,10.7]):
            with self.assertRaisesRegex(RuntimeError,'PROCESS_OBSERVATION_DEADLINE_UNKNOWN'):self.observe(process_timeout=0.6)
        self.assertEqual(self.command.call_count,1)

    def test_late_native_return_and_malformed_expected_identity_remain_unknown(self):
        self.command.side_effect=[self.failure(),self.result()]
        with patch.object(lease.time,'monotonic',side_effect=[10,10.1,10.2,10.3,10.7]):
            with self.assertRaisesRegex(RuntimeError,'PROCESS_OBSERVATION_DEADLINE_UNKNOWN'):self.observe(process_timeout=0.6)
        self.child.poll.side_effect=[None,0];self.command.side_effect=[self.failure(),self.result()]
        with patch.object(lease.time,'monotonic',side_effect=[10,10.1,10.2,10.3,11.4]):
            with self.assertRaisesRegex(RuntimeError,'PROCESS_OBSERVATION_DEADLINE_UNKNOWN'):self.observe(process_timeout=20)
        for change in ({'start':''},{'start':'0'},{'uid':True},{'uid':0},{'pid':'1234'},{'ppid':0},{'executable':''}):
            self.child.poll.side_effect=[None,0];self.command.reset_mock();self.command.side_effect=[self.failure()]
            with self.assertRaisesRegex(RuntimeError,'NATIVE_HELPER_FAILED_process_1'):self.observe({**self.actor,**change})
            self.assertEqual(self.command.call_count,1)

    def test_cleanup_never_converts_identity_failure_with_successful_kill_zero_to_absence(self):
        exact = '\n'.join([
            'KEYCHAIN_PROCESS_OBSERVATION:phase=bsd pid=1234 bytes=0 errno=3 expected=136 killResult=0 killErrno=0',
            'KEYCHAIN_FIXTURE:PROCESS_IDENTITY_UNKNOWN:0'])
        self.instance.native_failure = {'operation': 'process', 'exitCode': 1, 'diagnostic': exact}
        with patch.object(self.instance, 'observe_process', side_effect=RuntimeError('NATIVE_HELPER_FAILED_process_1')):
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):
                self.instance.same_actor(self.actor)
        self.instance.native_failure = {'operation': 'process', 'exitCode': 1,
            'diagnostic': 'KEYCHAIN_PROCESS_OBSERVATION:phase=bsd pid=1234 bytes=0 errno=1 expected=136 killResult=0 killErrno=0\nKEYCHAIN_FIXTURE:PROCESS_IDENTITY_UNKNOWN:0'}
        with patch.object(self.instance, 'observe_process', side_effect=RuntimeError('NATIVE_HELPER_FAILED_process_1')):
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):
                self.instance.same_actor(self.actor)

    def test_stop_polls_only_held_handles_and_preserves_unregistered_intent(self):
        self.child.poll.side_effect=None;self.child.poll.return_value=0
        guardian=SimpleNamespace(pid=2222,poll=Mock(return_value=None));self.instance.guardian_process=guardian
        journal={'workerLaunchPending':{'pid':1234},'actors':{'9999:1':{'pid':9999}}};saved=copy.deepcopy(journal)
        with self.assertRaisesRegex(RuntimeError,'UNREGISTERED_WORKER_IDENTITY_UNKNOWN'):self.instance.stop_actors(journal,True)
        self.assertEqual(journal,saved);self.child.poll.assert_called_once();guardian.poll.assert_called_once()
        self.command.assert_not_called()

    def test_native_probe_reaps_its_exact_child_if_kqueue_creation_fails(self):
        spec = importlib.util.spec_from_file_location('process_lifecycle_probe', Path(__file__).with_name('mac-process-lifecycle-probe.py'))
        probe = importlib.util.module_from_spec(spec);spec.loader.exec_module(probe)
        child = SimpleNamespace(pid=1234,stdin=io.BytesIO(),stdout=io.BytesIO(),wait=Mock(return_value=37),kill=Mock())
        with (patch.object(probe.sys,'platform','darwin'),patch.object(probe.os,'getuid',return_value=501,create=True),
              patch.object(probe.os,'geteuid',return_value=501,create=True),patch.object(probe.subprocess,'Popen',return_value=child),
              patch.object(probe.select,'kqueue',side_effect=OSError('unavailable'),create=True)):
            with self.assertRaisesRegex(OSError,'unavailable'):probe.probe(self.instance.helper)
        self.assertTrue(child.stdin.closed);self.assertTrue(child.stdout.closed)
        child.wait.assert_called_once_with(timeout=3);child.kill.assert_not_called()


class RegisteredDescendantObservation(unittest.TestCase):
    """Real lease read-only decisions; all process observations are simulated."""
    def setUp(self):
        NativeSettingsReadback.setUp(self)
        self.root = {'status': 'running', 'pid': 100, 'ppid': 50, 'pgid': 100, 'uid': 501,
                     'start': '1000', 'executable': '/owned/node', 'children': [200]}
        self.parent = {**self.root, 'pid': 200, 'ppid': 100, 'pgid': 200, 'start': '2000',
                       'executable': '/owned/application', 'children': [1234]}
        self.actor = {**self.parent, 'pid': 1234, 'ppid': 200, 'start': '5678', 'executable': '/owned/renderer', 'children': []}
        self.chain = [self.root, self.parent]
        self.journal = {'actors': {str(x['pid']) + ':' + x['start']: copy.deepcopy(x) for x in [*self.chain, self.actor]},
                        'ownedGroups': [100, 200], 'intent': None}
        self.instance.journal_path = self.run / 'journal.json'
        self.instance.tracking = self.journal
        self.save()
        self.instance.active_fault_child = SimpleNamespace(pid=100, poll=Mock(return_value=None))

    def save(self):
        self.instance.journal_path.write_text(json.dumps(self.journal))

    def failure(self, **values):
        return NativeProcessObservation.failure(self, **values)

    def live(self, actor):
        return SimpleNamespace(returncode=0, stdout=json.dumps(actor).encode(), stderr=b'')

    def absent(self, evidence=True):
        return NativeProcessObservation.result(self, evidence=evidence)

    def observe(self, **values):
        return self.instance.observe_process(1234, 'observe-tree', self.actor, parent_chain=self.chain, **values)

    def responses(self, running=False):
        parent = self.parent if running else {**self.parent, 'children': []}
        return [self.failure(), self.live(parent), self.live(self.actor) if running else self.absent(), self.live(parent)]

    def cleanup_observe(self, phase='pre-signal-SIGKILL'):
        self.instance.cleanup_process_context = {'phase': phase, 'actor': copy.deepcopy(self.actor)}
        return self.instance.same_actor(self.actor)

    def test_cleanup_rechecks_archived_contradictory_esrch_without_signalling_or_assuming_absence(self):
        parent = {**self.parent, 'ppid': 1, 'children': []}
        self.command.side_effect = [self.failure(), self.live(parent), self.absent(), self.live(parent)]
        with patch.object(lease.os, 'kill', side_effect=AssertionError('no signal before fresh identity')):
            self.assertFalse(self.cleanup_observe())
        row = self.instance.process_rechecks[-1]
        self.assertEqual(row['kind'], 'registered-cleanup-descendant');self.assertTrue(row['resolved'])
        self.assertEqual(row['first']['phase'], 'same-actor');self.assertEqual(row['first']['native']['killResult'], 0)
        self.assertEqual(row['second']['native']['killResult'], -1)
        self.assertEqual([int(call.args[0][-1]) for call in self.command.call_args_list], [1234, 200, 1234, 200])
        self.assertLessEqual(row['deadline'] - row['startedMonotonic'], lease.DESCENDANT_RECHECK_SECONDS)

    def test_cleanup_live_adopted_actor_requires_original_parent_native_absence_on_both_sides(self):
        parent_absent = SimpleNamespace(returncode=0, stdout=b'{"status":"absent","pid":200}',
            stderr=b'KEYCHAIN_PROCESS_OBSERVATION:phase=bsd pid=200 bytes=0 errno=3 expected=136 killResult=-1 killErrno=3\n')
        self.command.side_effect = [self.failure(), parent_absent, self.live({**self.actor, 'ppid': 1}), parent_absent]
        self.assertTrue(self.cleanup_observe())
        for before, after in [(self.live(self.parent), parent_absent), (parent_absent, self.live(self.parent))]:
            self.command.side_effect = [self.failure(), before, self.live({**self.actor, 'ppid': 1}), after]
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):self.cleanup_observe()
            self.assertEqual(self.instance.process_rechecks[-1]['failure'], 'DESCENDANT_REPARENTING_UNPROVEN')

    def test_cleanup_unknown_reuse_parent_contradiction_and_unproven_absence_stay_failed(self):
        values = [self.responses(), self.responses(), self.responses(True), self.responses(True)]
        values[0][2] = self.absent(False)
        values[1][3] = self.live(self.parent)
        values[2][2] = self.live({**self.actor, 'start': '9999'})
        values[3][1] = self.live({**self.parent, 'executable': '/foreign'})
        values.append([self.failure(), self.live(self.parent), *[self.failure()] * lease.DESCENDANT_RECHECK_ATTEMPTS])
        for responses in values:
            self.command.reset_mock();self.command.side_effect = responses
            with patch.object(lease.os, 'kill', side_effect=AssertionError('unknown must not signal')):
                with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):self.cleanup_observe()
            self.assertFalse(self.instance.process_rechecks[-1]['resolved'])
            self.assertEqual(self.instance.native_failure['diagnostic'], self.failure().stderr.decode())
            self.assertLessEqual(self.command.call_count, 2 + lease.DESCENDANT_RECHECK_ATTEMPTS)

    def test_cleanup_retry_requires_exact_durable_parent_edge_owned_group_and_active_cleanup_phase(self):
        original = copy.deepcopy(self.journal)
        changes = [lambda j:j['actors']['200:2000'].update(children=[]), lambda j:j['actors'].pop('1234:5678'),
                   lambda j:j.update(ownedGroups=[]), lambda j:j.update(workerLaunchPending={'pid': 99}),
                   lambda j:j.update(intent='create')]
        for change in changes:
            self.journal = copy.deepcopy(original);change(self.journal);self.instance.tracking = self.journal;self.save()
            self.command.reset_mock();self.command.side_effect = [self.failure()]
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):self.cleanup_observe()
            self.assertEqual(self.command.call_count, 1)
        self.journal = original;self.instance.tracking = original;self.save()
        for phase in ('actors-stopped', 'owned-group-scan', 'setup'):
            self.command.reset_mock();self.command.side_effect = [self.failure()]
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):self.cleanup_observe(phase)
            self.assertEqual(self.command.call_count, 1)

    def test_exact_registered_grandchild_can_reobserve_absent_or_same_live_identity_without_reaping_or_signals(self):
        for running in (False, True):
            self.command.reset_mock();self.command.side_effect = self.responses(running)
            with patch.object(lease.os, 'kill', side_effect=AssertionError('no signals')), patch.object(lease.os, 'waitpid', side_effect=AssertionError('no waitpid'), create=True):
                result = self.observe()
            self.assertEqual(result['status'], 'running' if running else 'absent')
            self.assertEqual([int(call.args[0][-1]) for call in self.command.call_args_list], [1234, 200, 1234, 200])
            record = self.instance.process_rechecks[-1]
            self.assertTrue(record['resolved']);self.assertEqual(record['first']['exitCode'], 1)
            self.assertEqual(record['first']['native']['killResult'], 0)
            self.assertLessEqual(record['deadline'] - record['startedMonotonic'], lease.DESCENDANT_RECHECK_SECONDS)
            self.assertEqual(record['parentBefore']['result']['start'], '2000')
            self.assertEqual(record['parentAfter']['result']['start'], '2000')
            self.assertIsNone(self.instance.active_fault_child.poll())

    def test_unrelated_parent_child_churn_and_parent_exit_are_accepted_only_for_an_absent_target(self):
        # Electron helpers appear and disappear during normal launch/teardown.
        # The target's exact native ESRCH remains the absence proof; unrelated
        # child churn must not turn a valid recheck into a false failure.
        values = self.responses()
        values[1] = self.live({**self.parent, 'children': [999]})
        values[3] = self.live({**self.parent, 'children': [888]})
        self.command.side_effect = values
        self.assertEqual(self.observe(), {'status': 'absent', 'pid': 1234})
        self.assertTrue(self.instance.process_rechecks[-1]['resolved'])

        parent_absent = SimpleNamespace(returncode=0, stdout=json.dumps({'status': 'absent', 'pid': 200}).encode(),
            stderr=b'KEYCHAIN_PROCESS_OBSERVATION:phase=bsd pid=200 bytes=0 errno=3 expected=136 killResult=-1 killErrno=3\n')
        values = [self.failure(), parent_absent, self.absent(), parent_absent]
        self.command.reset_mock();self.command.side_effect = values
        self.assertEqual(self.observe(), {'status': 'absent', 'pid': 1234})
        self.assertTrue(self.instance.process_rechecks[-1]['resolved'])

        values = self.responses(True)
        values[1] = self.live({**self.parent, 'children': [1234, 999]})
        values[3] = self.live({**self.parent, 'children': [1234, 888]})
        self.command.reset_mock();self.command.side_effect = values
        self.assertEqual(self.observe()['status'], 'running')
        self.assertTrue(self.instance.process_rechecks[-1]['resolved'])

    def test_final_parent_cannot_contradict_target_absence_or_infer_pid_reuse(self):
        values = self.responses()
        values[1] = self.live({**self.parent, 'children': [1234]})
        values[3] = self.live({**self.parent, 'children': [1234]})
        self.command.side_effect = values
        with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):
            self.observe()
        self.assertFalse(self.instance.process_rechecks[-1]['resolved'])
        self.assertEqual(self.instance.process_rechecks[-1]['failure'], 'DESCENDANT_ABSENT_PID_REAPPEARED')
        values[3] = self.live({**self.parent, 'children': [999]})
        self.command.side_effect = values
        self.assertEqual(self.observe(), {'status': 'absent', 'pid': 1234})

    def test_parent_identity_failure_is_not_absence_even_after_target_absence(self):
        values = [self.failure(), self.live(self.parent), self.absent(), self.failure(pid=200)]
        self.command.side_effect = values
        with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):
            self.observe()
        record = self.instance.process_rechecks[-1]
        self.assertFalse(record['resolved'])
        self.assertNotIn('result', record['parentAfter'])
        self.assertEqual(record['parentAfter']['native']['killResult'], 0)

    def test_nested_parent_exit_is_polled_then_requires_fresh_native_absence(self):
        parent_absent = SimpleNamespace(returncode=0, stdout=b'{"status":"absent","pid":100}',
            stderr=b'KEYCHAIN_PROCESS_OBSERVATION:phase=bsd pid=100 bytes=0 errno=3 expected=136 killResult=-1 killErrno=3\n')
        self.actor.update(ppid=100);self.root['children']=[1234];self.chain=[self.root]
        self.journal['actors']={'100:1000':self.root,'1234:5678':self.actor};self.save()
        child=self.instance.active_fault_child
        child.poll.side_effect=[None,None,None,None,None,37]
        self.command.side_effect=[self.failure(),self.live({**self.root,'children':[]}),self.absent(),self.failure(pid=100),parent_absent]
        with patch.object(lease.os,'kill',side_effect=AssertionError('read only')):
            self.assertEqual(self.observe(),{'status':'absent','pid':1234})
        row=self.instance.process_rechecks[-1]
        self.assertTrue(row['resolved']);self.assertEqual(row['parentAfter']['attempt'],2)
        self.assertEqual(row['parentAfter']['ownedPopenPolls'],[{'slot':'active_fault_child','pid':100,'returnCode':37}])
        self.assertEqual(row['parentAfter']['native']['killResult'],-1)
        self.assertEqual([value['native']['killResult'] for value in row['observations'] if value['phase']=='parentAfter'],[0,-1])

    def test_nested_poll_handle_replacement_or_pid_change_is_rejected_before_native_read(self):
        original=self.instance.active_fault_child
        for variant in ('replace','pid'):
            self.instance.active_fault_child=original;original.pid=100;original.poll.side_effect=None;original.poll.return_value=None
            def run(*_args,**_kwargs):
                if self.command.call_count==1:return self.failure()
                if variant=='replace':self.instance.active_fault_child=SimpleNamespace(pid=100,poll=Mock(return_value=37))
                else:original.pid=101
                return self.live({**self.parent,'children':[]})
            self.command.reset_mock();self.command.side_effect=run
            with self.assertRaisesRegex(RuntimeError,'NATIVE_HELPER_FAILED_process_1'):self.observe()
            self.assertEqual(self.command.call_count,2)
            self.assertEqual(self.instance.process_rechecks[-1]['failure'],'DESCENDANT_OWNED_HANDLE_CHANGED')

    def test_nested_poll_exit_does_not_replace_unknown_or_missing_native_proof(self):
        child=self.instance.active_fault_child
        for parent_result in (self.failure(pid=200),self.live({'pid':200,'status':'absent'})):
            child.poll.side_effect=None;child.poll.return_value=37
            self.command.side_effect=[self.failure(),self.live(self.parent),self.absent(),*[parent_result for _ in range(lease.DESCENDANT_RECHECK_ATTEMPTS)]]
            with self.assertRaisesRegex(RuntimeError,'NATIVE_HELPER_FAILED_process_1'):self.observe()
            self.assertFalse(self.instance.process_rechecks[-1]['resolved'])
    def test_inconsistent_esrch_is_retried_within_the_original_deadline(self):
        self.command.side_effect = [self.failure(), self.failure(pid=200), self.live(self.parent), self.failure(), self.absent(), self.live({**self.parent, 'children': []})]
        self.assertEqual(self.observe(), {'status': 'absent', 'pid': 1234})
        record = self.instance.process_rechecks[-1]
        self.assertTrue(record['resolved'])
        self.assertEqual(record['second']['attempt'], 3)
        self.assertEqual([row['exitCode'] for row in record['observations']], [1, 0, 1, 0, 0])
        self.assertNotIn('result', record['observations'][0])

    def test_slow_renderer_reap_requires_fresh_absence_after_multiple_unknown_reads(self):
        now = [10.0]
        def run(args, **options):
            self.assertGreater(options['timeout'], 0)
            now[0] += 0.025
            if int(args[-1]) == self.parent['pid']:
                return self.live({**self.parent, 'children': [] if now[0] >= 11.2 else [1234]})
            return self.absent() if now[0] >= 11.2 else self.failure()
        self.command.side_effect = run
        with (patch.object(lease.time, 'monotonic', side_effect=lambda: now[0]),
              patch.object(lease.time, 'sleep', side_effect=lambda seconds: now.__setitem__(0, now[0] + seconds)),
              patch.object(lease.os, 'kill', side_effect=AssertionError('read-only recheck must not signal'))):
            self.assertEqual(self.observe(), {'status': 'absent', 'pid': 1234})
        record = self.instance.process_rechecks[-1]
        self.assertTrue(record['resolved'])
        self.assertGreater(record['second']['attempt'], 6)
        self.assertGreater(record['completedMonotonic'] - record['startedMonotonic'], 1)
        self.assertLess(record['completedMonotonic'], record['deadline'])
        self.assertEqual(record['second']['native']['killErrno'], errno.ESRCH)
        self.assertEqual(record['parentAfter']['result']['start'], self.parent['start'])

    def test_repeated_unknown_is_bounded_and_preserves_each_observation_and_first_failure(self):
        self.command.side_effect = [self.failure(), self.live(self.parent), *[self.failure()] * lease.DESCENDANT_RECHECK_ATTEMPTS]
        with patch.object(lease.time, 'sleep'), self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):
            self.observe()
        record = self.instance.process_rechecks[-1]
        self.assertFalse(record['resolved'])
        self.assertEqual(record['failure'], 'DESCENDANT_RECHECK_NATIVE_UNKNOWN')
        self.assertEqual(self.command.call_count, 2 + lease.DESCENDANT_RECHECK_ATTEMPTS)
        self.assertEqual([row['attempt'] for row in record['observations'][1:]], list(range(2, 2 + lease.DESCENDANT_RECHECK_ATTEMPTS)))
        self.assertTrue(all('result' not in row for row in record['observations'][1:]))
        self.assertEqual(self.instance.native_failure['diagnostic'], self.failure().stderr.decode())

    def test_parent_absence_without_native_proof_and_malformed_transients_are_rejected(self):
        unknown = self.failure(pid=200)
        bad = [SimpleNamespace(returncode=0, stdout=b'{"status":"absent","pid":200}', stderr=b''),
               SimpleNamespace(returncode=1, stdout=b'unexpected', stderr=unknown.stderr),
               SimpleNamespace(returncode=1, stdout=b'', stderr=b'extra\n' + unknown.stderr),
               SimpleNamespace(returncode=2, stdout=b'', stderr=unknown.stderr)]
        for value in bad:
            with self.subTest(value=value):
                self.command.reset_mock();self.command.side_effect = [self.failure(), value]
                with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):
                    self.observe()
                self.assertEqual(self.command.call_count, 2)
                self.assertFalse(self.instance.process_rechecks[-1]['resolved'])

    def test_observe_tree_carries_actual_root_chain_but_never_adopts_an_unknown_new_child(self):
        self.command.side_effect = [self.live(self.root), self.live(self.parent), *self.responses()]
        with patch.object(lease.os, 'getuid', return_value=501, create=True), patch.object(lease, 'durable'):
            self.instance.observe_tree(self.root, self.journal)
        self.assertTrue(self.instance.process_rechecks[-1]['resolved'])
        self.assertEqual([x['pid'] for x in self.instance.process_rechecks[-1]['authorization']['parentChain']], [100, 200])
        del self.journal['actors']['1234:5678'];self.save()
        self.command.reset_mock();self.command.side_effect = [self.live(self.root), self.live(self.parent),
            self.failure(), self.live(self.parent), self.live(self.actor)]
        with patch.object(lease.os, 'getuid', return_value=501, create=True), patch.object(lease, 'durable'):
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):
                self.instance.observe_tree(self.root, self.journal)
        self.assertEqual(self.command.call_count, 5)
        self.assertEqual(self.instance.process_rechecks[-1]['failure'], 'LISTED_CHILD_IDENTITY_NOT_REGISTERED')
        self.assertNotIn('1234:5678', self.journal['actors'])

    def test_permission_partial_other_phase_or_malformed_native_failure_never_authorizes_retry(self):
        failures = [self.failure(error=errno.EPERM), self.failure(error=errno.EACCES), self.failure(size=8),
                    self.failure(phase='path'), self.failure(error=0), self.failure(error=errno.EINTR), self.failure(pid=4321)]
        failures.extend([SimpleNamespace(returncode=1, stdout=b'{}', stderr=self.failure().stderr),
                         SimpleNamespace(returncode=1, stdout=b'', stderr=b'extra\n' + self.failure().stderr)])
        for failed in failures:
            self.command.reset_mock();self.command.side_effect = [failed]
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'): self.observe()
            self.assertEqual(self.command.call_count, 1)

    def test_durable_identity_parent_edge_pending_intent_and_duplicate_pid_block_before_more_native_reads(self):
        changes = [lambda j: j['actors'].pop('1234:5678'), lambda j: j['actors']['1234:5678'].update(start='5679'),
                   lambda j: j['actors']['200:2000'].update(executable='/foreign'),
                   lambda j: j['actors'].update({'1234:other': {**self.actor, 'start': '9999'}}),
                   lambda j: j.update(intent='create'), lambda j: j.update(workerLaunchPending={'pid': 99}),
                   lambda j: j.update(nativeHelperLaunchPending={'pid': 99}), lambda j: j.update(partitionLaunchPending={'pid': 99})]
        original = copy.deepcopy(self.journal)
        for change in changes:
            self.journal = copy.deepcopy(original);self.instance.tracking = self.journal;change(self.journal);self.save()
            self.command.reset_mock();self.command.side_effect = [self.failure()]
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'): self.observe()
            self.assertEqual(self.command.call_count, 1)
            self.assertFalse(self.instance.process_rechecks[-1]['resolved'])
        self.journal = original;self.instance.tracking = original;self.save()
        self.chain = [self.root, {**self.parent, 'children': []}]
        self.command.reset_mock();self.command.side_effect = [self.failure()]
        with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'): self.observe()
        self.assertEqual(self.command.call_count, 1)

    def test_child_reuse_or_reparent_parent_change_unknown_or_unproven_absence_preserves_original_failure(self):
        variants = []
        for fields in [{'pid': 4321}, {'start': '9999'}, {'uid': 502}, {'ppid': 300}, {'pgid': 300}, {'executable': '/foreign'}]:
            values = self.responses(True);values[2] = self.live({**self.actor, **fields});variants.append(values)
        for index in (1, 3):
            values = self.responses(True);values[index] = self.live({**self.parent, 'start': '2001'});variants.append(values)
        for result in [self.failure(), self.absent(False), self.live({'pid': 1234, 'status': 'unknown'})]:
            values = self.responses();values[2] = result;variants.append(values)
        values = self.responses(True);values[3] = self.live({**self.parent, 'children': []});variants.append(values)

        for values in variants:
            self.command.reset_mock();self.command.side_effect = values
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'): self.observe()
            self.assertFalse(self.instance.process_rechecks[-1]['resolved'])
            self.assertEqual(self.instance.native_failure['diagnostic'], self.failure().stderr.decode())
            self.assertLessEqual(self.command.call_count, 4)

    def test_shared_deadline_prevents_late_retry_or_parent_after_and_never_overwrites_first_error(self):
        for timeout, late_at, advance, expected_calls in [(20, 2, 5.01, 2), (20, 3, 5.01, 3), (0.5, 2, 0.51, 2)]:
            clock = [10.0];values = self.responses();calls = []
            def command(*args, **options):
                calls.append(options['timeout'])
                result = values[len(calls) - 1]
                if len(calls) == late_at: clock[0] += advance
                return result
            self.command.reset_mock();self.command.side_effect = command
            with patch.object(lease.time, 'monotonic', side_effect=lambda: clock[0]):
                with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'): self.observe(process_timeout=timeout)
            self.assertEqual(len(calls), expected_calls)
            self.assertLessEqual(max(calls[1:]), min(lease.DESCENDANT_RECHECK_SECONDS, timeout))
            self.assertIn('DEADLINE_UNKNOWN', self.instance.process_rechecks[-1]['failure'])

    def test_changed_helper_or_private_config_during_retry_preserves_original_failure(self):
        for kind in ('helper', 'config', 'plist', 'journal'):
            self.instance.helper.write_bytes(b'inert');self.instance.config_path.write_text(json.dumps(self.instance.config))
            (self.run / 'config.plist').write_bytes(lease.plistlib.dumps(self.instance.config));self.save()
            failed = self.failure()
            def command(*_args, **_options):
                if kind == 'helper': self.instance.helper.write_bytes(b'changed')
                elif kind == 'config': self.instance.config_path.write_text('{}')
                elif kind == 'plist': (self.run / 'config.plist').write_bytes(lease.plistlib.dumps({}))
                else: self.instance.journal_path.write_text('{}')
                return failed
            self.command.reset_mock();self.command.side_effect = command
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'): self.observe()
            self.assertEqual(self.command.call_count, 1)
            self.assertFalse(self.instance.process_rechecks[-1]['resolved'])


class ListedChildObservation(unittest.TestCase):
    """A listed but unregistered PID can only resolve to proven native absence."""
    save = RegisteredDescendantObservation.save
    failure = RegisteredDescendantObservation.failure
    live = RegisteredDescendantObservation.live
    absent = RegisteredDescendantObservation.absent
    responses = RegisteredDescendantObservation.responses

    def setUp(self):
        RegisteredDescendantObservation.setUp(self)
        self.journal['actors'].pop('1234:5678');self.save()

    def observe(self, **options):
        return self.instance.observe_process(1234, 'observe-tree', parent_chain=self.chain, **options)

    def test_real_tree_walk_keeps_disappearing_new_child_unregistered_and_preserves_initial_failure(self):
        self.command.side_effect = [self.live(self.root), self.live(self.parent), *self.responses()]
        with (patch.object(lease.os, 'getuid', return_value=501, create=True),
              patch.object(lease.os, 'kill', side_effect=AssertionError('read-only discovery')),
              patch.object(lease, 'durable', side_effect=lambda path, value: self.save())):
            self.instance.observe_tree(self.root, self.journal)
        self.assertEqual(set(self.journal['actors']), {'100:1000', '200:2000'})
        row = self.instance.process_rechecks[-1]
        self.assertEqual(row['kind'], 'listed-child-absence');self.assertTrue(row['resolved'])
        self.assertNotIn('expected', row['first']);self.assertNotIn('child', row['authorization'])
        self.assertEqual(row['authorization']['listedPid'], 1234)
        self.assertEqual(row['first']['native']['killResult'], 0)
        self.assertEqual(row['second']['native']['killResult'], -1)
        self.assertLessEqual(row['deadline'] - row['startedMonotonic'], lease.DESCENDANT_RECHECK_SECONDS)

    def test_new_application_and_host_are_durable_before_disappearing_child_recheck(self):
        application = {**self.parent, 'children': [300]}
        self.parent = {**self.parent, 'pid': 300, 'ppid': 200, 'start': '3000', 'executable': '/owned/host'}
        self.actor = {**self.actor, 'ppid': 300}
        self.journal['actors'] = {'100:1000': copy.deepcopy(self.root)};self.save()
        snapshots = []
        def persist(_path, value):
            snapshots.append(copy.deepcopy(value));self.save()
        self.command.side_effect = [self.live(self.root), self.live(application), self.live(self.parent), *self.responses()]
        with (patch.object(lease.os, 'getuid', return_value=501, create=True),
              patch.object(lease.os, 'kill', side_effect=AssertionError('discovery must not signal')),
              patch.object(lease, 'durable', side_effect=persist)):
            self.instance.observe_tree(self.root, self.journal)
        self.assertEqual(set(self.journal['actors']), {'100:1000', '200:2000', '300:3000'})
        self.assertTrue(self.instance.process_rechecks[-1]['resolved'])
        self.assertEqual([row['pid'] for row in self.instance.process_rechecks[-1]['authorization']['parentChain']], [100, 200, 300])
        self.assertIn({'100:1000', '200:2000'}, [set(row['actors']) for row in snapshots])
        self.assertIn({'100:1000', '200:2000', '300:3000'}, [set(row['actors']) for row in snapshots])
        self.assertTrue(all('1234:5678' not in row['actors'] for row in snapshots))

    def test_new_parent_persistence_failure_stops_before_child_observation(self):
        self.journal['actors'].pop('200:2000');self.save()
        original = lease.read(self.instance.journal_path)
        self.command.side_effect = [self.live(self.root), self.live(self.parent), self.live(self.actor)]
        def persist(_path, value):
            if '200:2000' in value['actors']:raise OSError('durable parent failed')
            self.save()
        with (patch.object(lease.os, 'getuid', return_value=501, create=True),
              patch.object(lease, 'durable', side_effect=persist)):
            with self.assertRaisesRegex(OSError, 'durable parent failed'):
                self.instance.observe_tree(self.root, self.journal)
        self.assertEqual(self.command.call_count, 2)
        self.assertEqual(lease.read(self.instance.journal_path), original)

    def test_registered_parent_identity_change_is_not_persisted_before_child_read(self):
        original = lease.read(self.instance.journal_path)
        for changed in ({'start': 'reused'}, {'pgid': 300}, {'executable': '/foreign'}):
            self.command.reset_mock();self.command.side_effect = [self.live(self.root), self.live({**self.parent, **changed})]
            self.journal = copy.deepcopy(original);self.instance.tracking = self.journal
            with (patch.object(lease.os, 'getuid', return_value=501, create=True),
                  patch.object(lease, 'durable', side_effect=lambda _path, _value: self.save())):
                with self.assertRaisesRegex(RuntimeError, 'OWNED_PROCESS_IDENTITY_CHANGED'):
                    self.instance.observe_tree(self.root, self.journal)
            self.assertEqual(self.command.call_count, 2)
            self.assertEqual(lease.read(self.instance.journal_path), original)

    def test_still_running_or_reused_target_is_not_adopted_even_if_parent_lists_it(self):
        for change in ({}, {'start': '9999'}, {'ppid': 999}, {'executable': '/foreign'}):
            self.command.side_effect = [self.failure(), self.live(self.parent), self.live({**self.actor, **change})]
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):self.observe()
            self.assertEqual(self.instance.process_rechecks[-1]['failure'], 'LISTED_CHILD_IDENTITY_NOT_REGISTERED')
            self.assertNotIn('1234:5678', self.journal['actors'])

    def test_parent_change_contradiction_and_unproven_absence_keep_the_first_failure(self):
        variants = []
        for index in (1, 3):
            rows = self.responses();rows[index] = self.live({**self.parent, 'start': 'reused'});variants.append(rows)
        rows = self.responses();rows[3] = self.live(self.parent);variants.append(rows)
        rows = self.responses();rows[2] = self.absent(False);variants.append(rows)
        for rows in variants:
            self.command.side_effect = rows
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):self.observe()
            self.assertFalse(self.instance.process_rechecks[-1]['resolved'])
            self.assertIn('killResult=0', self.instance.native_failure['diagnostic'])

    def test_durable_parent_chain_unregistered_target_and_completed_intents_are_required(self):
        original = copy.deepcopy(self.journal)
        changes = [lambda j: j['actors'].pop('200:2000'),
                   lambda j: j['actors']['200:2000'].update(start='9999'),
                   lambda j: j['actors'].update({'1234:5678': self.actor}),
                   lambda j: j.update(intent='create'), lambda j: j.update(workerLaunchPending={'pid': 99}),
                   lambda j: j.update(nativeHelperLaunchPending={'pid': 99}), lambda j: j.update(partitionLaunchPending={'pid': 99})]
        for change in changes:
            self.journal = copy.deepcopy(original);self.instance.tracking = self.journal;change(self.journal);self.save()
            self.command.reset_mock();self.command.side_effect = [self.failure()]
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):self.observe()
            self.assertEqual(self.command.call_count, 1)

    def test_missing_listing_or_parent_chain_cannot_authorize_more_reads(self):
        self.chain = [self.root, {**self.parent, 'children': []}]
        self.command.side_effect = [self.failure()]
        with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):self.observe()
        self.assertEqual(self.command.call_count, 1)
        self.command.reset_mock();self.command.side_effect = [self.failure()]
        with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):
            self.instance.observe_process(1234, 'observe-tree')
        self.assertEqual(self.command.call_count, 1)

    def test_unknown_reads_are_bounded_and_original_deadline_is_shared(self):
        self.command.side_effect = [self.failure(), self.live(self.parent), *[self.failure() for _ in range(lease.DESCENDANT_RECHECK_ATTEMPTS)]]
        with patch.object(lease.time, 'sleep'):
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):self.observe()
        self.assertEqual(self.command.call_count, 2 + lease.DESCENDANT_RECHECK_ATTEMPTS)
        self.assertFalse(self.instance.process_rechecks[-1]['resolved'])
        now = [10.0]
        def run(*args, **kwargs):
            if self.command.call_count == 1:return self.failure()
            now[0] = 10.31;return self.live(self.parent)
        self.command.reset_mock();self.command.side_effect = run
        with patch.object(lease.time, 'monotonic', side_effect=lambda: now[0]):
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):self.observe(process_timeout=0.3)
        self.assertEqual(self.command.call_count, 2)
        self.assertEqual(self.instance.process_rechecks[-1]['deadline'], 10.3)

    def test_changed_helper_or_config_during_recheck_cannot_resolve_absence(self):
        files = [(self.instance.helper, 'HELPER_CHANGED'), (self.instance.config_path, 'CONFIG_CHANGED'),
                 (self.run / 'config.plist', 'CONFIG_CHANGED')]
        for path, error in files:
            original = path.read_bytes()
            def run(*args, **kwargs):
                if self.command.call_count == 1:return self.failure()
                path.write_bytes(b'{}' if path == self.instance.config_path else
                    lease.plistlib.dumps({}) if path.suffix == '.plist' else b'changed')
                return self.live(self.parent)
            self.command.reset_mock();self.command.side_effect = run
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):self.observe()
            self.assertEqual(self.instance.process_rechecks[-1]['failure'], error)
            self.assertEqual(self.command.call_count, 2)
            path.write_bytes(original)

    def test_permission_or_extra_output_does_not_enter_the_discovery_recheck(self):
        for failure in (self.failure(error=errno.EPERM), self.failure(error=errno.EACCES),
                        SimpleNamespace(returncode=1, stdout=b'{}', stderr=self.failure().stderr),
                        SimpleNamespace(returncode=1, stdout=b'', stderr=b'extra\n' + self.failure().stderr)):
            self.command.reset_mock();self.command.side_effect = [failure]
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):self.observe()
            self.assertEqual(self.command.call_count, 1)


class DescendantProbeProtocol(unittest.TestCase):
    def test_suite_budget_keeps_one_deadline_for_all_scenarios_and_final_group_observation(self):
        spec = importlib.util.spec_from_file_location('process_probe_budget', Path(__file__).with_name('mac-process-lifecycle-probe.py'))
        probe = importlib.util.module_from_spec(spec);spec.loader.exec_module(probe)
        with patch.object(probe.time, 'monotonic', return_value=10):budget = probe.process_probe_budget()
        self.assertEqual(budget, {'maximumSeconds': 30, 'startedMonotonic': 10, 'deadline': 40})
        for now, cap, expected in [(10, 3, 3), (21.974, 10, 10), (39.974, 3, .026)]:
            with patch.object(probe.time, 'monotonic', return_value=now):
                self.assertAlmostEqual(probe.process_probe_remaining(budget, cap), expected)
            self.assertEqual(budget['deadline'], 40)
        for now in (40, 41):
            with patch.object(probe.time, 'monotonic', return_value=now):
                with self.assertRaisesRegex(RuntimeError, 'PROCESS_LIFECYCLE_DEADLINE'):
                    probe.process_probe_remaining(budget, 3)

    def test_fixed_parent_releases_and_reaps_only_its_held_child_then_exits_on_eof(self):
        spec = importlib.util.spec_from_file_location('descendant_probe_protocol', Path(__file__).with_name('mac-process-lifecycle-probe.py'))
        probe = importlib.util.module_from_spec(spec);spec.loader.exec_module(probe)
        events = []
        pipe = BarrierPipe(events)
        child = SimpleNamespace(pid=1234, stdin=pipe, stdout=SimpleNamespace(fileno=lambda: 12, close=Mock()), wait=Mock(return_value=37))
        with (patch.object(probe.subprocess, 'Popen', return_value=child) as spawn,
              patch.object(probe.select, 'select', side_effect=lambda readers, *_args: (readers, [], [])),
              patch.object(probe.os, 'read', side_effect=[b'1', b'e', b'r', b'']), patch.object(probe.os, 'write') as output,
              patch.object(probe.os, 'kill', side_effect=AssertionError('no signals')),
              patch.object(probe.os, 'waitpid', side_effect=AssertionError('no arbitrary waitpid'), create=True)):
            probe.descendant_parent()
        self.assertEqual(spawn.call_args.args[0][-1], 'child')
        self.assertEqual(pipe.sent, b'1');self.assertTrue(pipe.closed)
        self.assertEqual(child.wait.call_count, 2)
        messages = [json.loads(call.args[1]) for call in output.call_args_list]
        self.assertEqual(messages, [{'pid': 1234}, {'reapedPid': 1234, 'returnCode': 37}])

    def test_parent_pipe_rejects_early_reap_or_unknown_commands_and_closes_held_child_on_failure(self):
        spec = importlib.util.spec_from_file_location('descendant_probe_failure', Path(__file__).with_name('mac-process-lifecycle-probe.py'))
        probe = importlib.util.module_from_spec(spec);spec.loader.exec_module(probe)
        for command in (b'r', b'x'):
            pipe = BarrierPipe([])
            child = SimpleNamespace(pid=1234, stdin=pipe, stdout=SimpleNamespace(fileno=lambda: 12, close=Mock()), wait=Mock(return_value=37))
            with (patch.object(probe.subprocess, 'Popen', return_value=child),
                  patch.object(probe.select, 'select', side_effect=lambda readers, *_args: (readers, [], [])),
                  patch.object(probe.os, 'read', side_effect=[b'1', command]), patch.object(probe.os, 'write'),
                  patch.object(probe.os, 'kill', side_effect=AssertionError('no signals'))):
                with self.assertRaisesRegex(RuntimeError, 'DESCENDANT_REAP_BEFORE_RELEASE|DESCENDANT_FIXED_COMMAND'):
                    probe.descendant_parent()
            self.assertTrue(pipe.closed);child.wait.assert_called_once_with(timeout=3)


class CleanupProcessDiagnostics(unittest.TestCase):
    def setUp(self):
        NativeSettingsReadback.setUp(self)
        self.actor = {'status': 'running', 'pid': 1234, 'ppid': 100, 'pgid': 1234, 'uid': 501,
                      'start': '5678', 'executable': '/owned/application'}
        self.journal = {'actors': {'1234:5678': self.actor}, 'ownedGroups': []}
        patcher = patch.object(lease.signal, 'SIGKILL', SimpleNamespace(name='SIGKILL'), create=True)
        patcher.start();self.addCleanup(patcher.stop)

    def test_escalation_stops_verified_parent_before_rechecking_held_exited_child(self):
        parent = {**self.actor, 'pid': 900, 'ppid': 42, 'start': '9000', 'children': [100]}
        child = {**self.actor, 'pid': 100, 'ppid': 900, 'start': '1000', 'children': []}
        journal = {'actors': {'100:1000': child, '900:9000': parent}, 'ownedGroups': []}
        sent = []
        def observe(actor):
            phase = self.instance.cleanup_process_context['phase']
            if actor is child and phase == 'pre-signal-SIGKILL':
                self.assertIn((900, 'SIGKILL'), sent, 'live parent must not retain the exited child during escalation')
            return (900, 'SIGKILL') not in sent
        self.instance.same_actor = Mock(side_effect=observe)
        self.instance.send_owned_signal = lambda pid, sig: sent.append((pid, sig.name))
        with patch.object(lease.time, 'monotonic', side_effect=[0, 4, 5, 9]):
            self.instance.stop_actors(journal, True)
        self.assertEqual(sent, [(100, 'SIGTERM'), (900, 'SIGTERM'), (900, 'SIGKILL')])
        self.assertEqual(self.instance.cleanup_process_context['phase'], 'actors-stopped')

    def test_unknown_parent_blocks_escalation_without_signalling_unknown_descendants(self):
        parent = {**self.actor, 'pid': 900, 'ppid': 42, 'start': '9000'}
        child = {**self.actor, 'pid': 100, 'ppid': 900, 'start': '1000'}
        journal = {'actors': {'100:1000': child, '900:9000': parent}, 'ownedGroups': []}
        def observe(actor):
            if self.instance.cleanup_process_context['phase'] == 'pre-signal-SIGKILL':
                self.assertIs(actor, parent)
                raise RuntimeError('NATIVE_HELPER_FAILED_process_1')
            return True
        self.instance.same_actor = Mock(side_effect=observe)
        self.instance.send_owned_signal = Mock()
        with patch.object(lease.time, 'monotonic', side_effect=[0, 4]):
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):
                self.instance.stop_actors(journal, True)
        self.assertEqual([call.args[1].name for call in self.instance.send_owned_signal.call_args_list], ['SIGTERM', 'SIGTERM'])

    def test_cyclic_registered_parent_graph_refuses_before_signals(self):
        parent = {**self.actor, 'pid': 900, 'ppid': 100}
        child = {**self.actor, 'pid': 100, 'ppid': 900}
        with patch.object(lease.os, 'kill') as signal:
            with self.assertRaisesRegex(RuntimeError, 'OWNED_ACTOR_PARENT_CYCLE'):
                self.instance.stop_actors({'actors': {'900': parent, '100': child}}, True)
        signal.assert_not_called()

    def test_each_stop_subphase_and_actual_signal_success_or_errno_are_distinct(self):
        failure = RuntimeError('NATIVE_HELPER_FAILED_process_1')
        for responses, phase, sent in [([failure], 'pre-signal-SIGTERM', 0),
            ([True, failure], 'post-signal-SIGTERM-wait', 1),
            ([True, False, failure], 'pre-signal-SIGKILL', 1),
            ([True, False, True, failure], 'post-signal-SIGKILL-wait', 2),
            ([False, False, False, False, failure], 'final-stop-verification', 0)]:
            self.instance.same_actor = Mock(side_effect=responses)
            with patch.object(lease.os, 'kill') as signal:
                with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):
                    self.instance.stop_actors(self.journal, True)
            result = self.instance.cleanup_process_diagnostics()
            self.assertEqual(result['phase'], phase);self.assertEqual(result['actor']['pid'], 1234)
            self.assertEqual(result['signalAttemptCount'], sent);self.assertEqual(signal.call_count, sent)
            self.assertTrue(all(row['planned'] and row['sent'] for row in result['signals']))
        self.instance.same_actor = Mock(return_value=True)
        with patch.object(lease.os, 'kill', side_effect=OSError(errno.EPERM, 'denied')):
            with self.assertRaises(OSError): self.instance.stop_actors(self.journal, True)
        result = self.instance.cleanup_process_diagnostics()
        self.assertEqual(result['signalAttemptCount'], 1);self.assertEqual(result['signals'][0]['errorErrno'], errno.EPERM)
        self.assertTrue(result['signals'][0]['planned']);self.assertFalse(result['signals'][0]['sent'])

    def test_owned_group_failure_is_recorded_before_any_signal(self):
        self.command.return_value = SimpleNamespace(returncode=0, stdout=b'1234 1234 501\n', stderr=b'')
        self.instance.observe_process = Mock(side_effect=RuntimeError('NATIVE_HELPER_FAILED_process_1'))
        with patch.object(lease.os, 'getuid', return_value=501, create=True), patch.object(lease.os, 'kill') as signal:
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):
                self.instance.stop_actors({**self.journal, 'ownedGroups': [1234]}, True)
        result = self.instance.cleanup_process_diagnostics()
        self.assertEqual(result['phase'], 'owned-group-scan');self.assertEqual(result['actor']['pid'], 1234)
        self.assertEqual(result['signals'], []);signal.assert_not_called()

    def test_real_helper_identity_unknown_blocks_registered_and_unregistered_group_cleanup(self):
        failure = NativeProcessObservation.failure(self)
        for registered in (True, False):
            self.command.side_effect = [SimpleNamespace(returncode=0, stdout=b'1234 1234 501\n', stderr=b''), failure]
            journal = {**self.journal, 'ownedGroups': [1234]}
            if not registered: journal['actors'] = {}
            with patch.object(lease.os, 'getuid', return_value=501, create=True), patch.object(lease.os, 'kill') as signal:
                with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):
                    self.instance.stop_actors(journal, True)
            signal.assert_not_called()
            self.assertEqual(self.instance.native_failure['diagnostic'], failure.stderr.decode())

    def test_real_helper_unknown_blocks_pre_signal_and_final_stop_verification(self):
        failure = NativeProcessObservation.failure(self)
        for force, phase in ((True, 'pre-signal-SIGTERM'), (False, 'final-stop-verification')):
            self.command.side_effect = [failure]
            with patch.object(lease.os, 'kill') as signal:
                with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):
                    self.instance.stop_actors(self.journal, force)
            signal.assert_not_called()
            self.assertEqual(self.instance.cleanup_process_context['phase'], phase)

    def test_snapshot_is_bounded_process_only_and_does_not_invent_old_recheck_resolution(self):
        observation = {'pid': 1234, 'phase': 'same-actor', 'exitCode': 0, 'expected': self.actor,
                       'result': self.actor, 'parentChain': [{'secret': 'FORBIDDEN_CONTENT'}] * 200,
                       'children': list(range(500)), 'keychain': 'FORBIDDEN_CONTENT'}
        self.instance.process_observations = [observation] * 20
        self.instance.process_rechecks = [{'first': observation, 'second': observation}, {'first': observation, 'resolved': False}]
        self.instance.last_observation = {'keychain': 'FORBIDDEN_CONTENT'}
        self.instance.native_failure = {'diagnostic': 'FORBIDDEN_CONTENT'}
        with patch.object(self.instance, 'poll_owned_children', side_effect=AssertionError('no poll')):
            result = self.instance.cleanup_process_diagnostics()
        self.assertEqual(len(result['processObservations']), 8)
        self.assertNotIn('FORBIDDEN_CONTENT', json.dumps(result));self.assertNotIn('resolved', result['processRechecks'][0])
        self.assertFalse(result['processRechecks'][1]['resolved'])
        self.actor['start'] = 'changed';self.assertEqual(result['processObservations'][0]['expected']['start'], '5678')
        self.command.assert_not_called()

    def test_first_cleanup_failure_persists_process_snapshot_and_is_not_replaced_by_later_restore(self):
        self.instance.journal_path = self.run / 'journal.json';self.instance.journal_path.write_text(json.dumps(self.journal))
        self.instance.cleanup_process_context = {'phase': 'post-signal-SIGTERM-wait', 'actor': self.actor}
        self.instance.process_observations = [{'pid': 1234, 'phase': 'same-actor', 'exitCode': 1,
            'native': {'phase': 'bsd', 'pid': 1234, 'bytes': 0, 'errno': 3, 'expected': 136, 'killResult': 0, 'killErrno': 0}}]
        self.instance.stop_actors = Mock(side_effect=RuntimeError('NATIVE_HELPER_FAILED_process_1'))
        with (patch.dict(sys.modules, {'fcntl': SimpleNamespace()}), patch.object(lease, 'acquire_restore_lock'),
              patch.object(lease, 'durable', side_effect=lambda path, value: Path(path).write_text(json.dumps(value))),
              patch.object(lease.os, 'open', return_value=99), patch.object(lease.os, 'close'),
              patch.object(lease.os, 'O_NOFOLLOW', 0x20000, create=True)):
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_HELPER_FAILED_process_1'):
                self.instance.restore(abnormal=True)
            raw = (self.run / 'cleanup.json').read_bytes();value = json.loads(raw)
            self.assertEqual(value['error'], 'NATIVE_HELPER_FAILED_process_1')
            self.assertEqual(value['processDiagnostics']['phase'], 'post-signal-SIGTERM-wait')
            self.assertEqual(value['processDiagnostics']['processObservations'][0]['native']['pid'], 1234)
            self.assertFalse(value['allOwnedActorsStopped'])
            with self.assertRaisesRegex(RuntimeError, 'EARLIER_CLEANUP_FAILED'): self.instance.restore(abnormal=True)
            self.assertEqual((self.run / 'cleanup.json').read_bytes(), raw)
        self.command.assert_not_called()

    def test_expired_process_cleanup_probe_never_launches_or_uses_fallback_to_claim_success(self):
        spec = importlib.util.spec_from_file_location('cleanup_probe_deadline', Path(__file__).with_name('mac-process-lifecycle-probe.py'))
        probe = importlib.util.module_from_spec(spec);spec.loader.exec_module(probe)
        with patch.object(probe.time, 'monotonic', return_value=10), patch.object(probe.subprocess, 'Popen') as spawn:
            result = probe.cleanup_probe(self.instance.helper, lease, 9)
        spawn.assert_not_called();self.assertEqual(result['status'], 'FAIL_NATIVE_OWNED_TREE_CLEANUP')
        self.assertFalse(result['productionCleanupSucceeded']);self.assertEqual(result['error'], 'CLEANUP_PROBE_DEADLINE')
        self.assertEqual(result['fallback']['status'], 'EOF_DELIVERED')


class AccountSelectionOrder(unittest.TestCase):
    """Actual lease logic with the public API's implicit-default list behavior."""
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.run = Path(self.temp.name).resolve()
        self.login = {'path': '/login.keychain-db', 'apiPath': '/login.keychain-db', 'dev': '1', 'ino': '2'}
        self.other = {'path': '/other.keychain-db', 'apiPath': '/other.keychain-db', 'dev': '1', 'ino': '3'}
        self.system = {'path': '/System.keychain', 'apiPath': '/System.keychain', 'dev': '1', 'ino': '4'}
        self.private = {'path': '/owned/private.keychain-db', 'apiPath': '/owned/private.keychain-db', 'dev': '1', 'ino': '5'}
        self.default = self.login
        self.explicit_list = None
        self.domains = {'common': [self.system], 'system': [self.system], 'dynamic': []}
        self.original = self.snapshot()
        self.journal = {'original': self.original, 'lastSnapshot': self.original,
                        'allowedStates': [lease.state_paths(self.original)], 'intent': None,
                        'completed': [], 'privateIdentity': self.private}
        self.persisted = copy.deepcopy(self.journal)
        self.operations = []
        self.interrupt_after_search = False
        self.saved_cleanup = None
        self.instance = lease.Lease.__new__(lease.Lease)
        self.instance.run = self.run
        self.instance.journal_path = self.run / 'journal.json'
        self.instance.config = {'keychainPath': self.private['path'], 'uid': 501}
        self.instance.helper_call = self.call
        self.instance.stop_actors = Mock()
        self.instance.delete_created = Mock(return_value=None)
        self.addCleanup(patch.stopall)
        patch.object(lease, 'creation_record', return_value=self.private).start()
        patch.object(lease, 'verify_created_file').start()
        patch.object(lease, 'durable', side_effect=self.save).start()

    def snapshot(self):
        user = self.explicit_list if self.explicit_list is not None else [self.default]
        return copy.deepcopy({**self.domains, 'userDefault': self.default, 'effectiveDefault': self.default,
                              'user': user, 'effective': self.domains['dynamic'] + user + self.domains['common']})

    def save(self, path, value):
        if Path(path) == self.instance.journal_path:
            self.persisted = copy.deepcopy(value)
            if self.interrupt_after_search and value['completed'][-1:] == ['select-search']:
                self.interrupt_after_search = False
                raise OwnerDeath()
        elif Path(path).name == 'cleanup.json':
            self.saved_cleanup = copy.deepcopy(value)

    def call(self, operation, *_args):
        if operation == 'snapshot':
            return self.snapshot()
        self.assertEqual(self.persisted['intent'], operation, 'intent must be durable before the native mutation')
        self.operations.append(operation)
        if operation == 'select-search':
            self.explicit_list = [self.private]
        elif operation == 'select-default':
            self.default = self.private
        elif operation == 'restore-default':
            self.default = self.original['userDefault']
        elif operation == 'restore-search':
            self.explicit_list = self.original['user']
        else:
            self.fail('Unexpected native mutation: ' + operation)
        return self.snapshot()

    def restore(self):
        locking = SimpleNamespace(LOCK_EX=2, LOCK_NB=4, flock=Mock())
        with (patch.dict(sys.modules, {'fcntl': locking}), patch.object(lease.os, 'open', return_value=99),
              patch.object(lease.os, 'close'), patch.object(lease.os, 'O_NOFOLLOW', 0x20000, create=True),
              patch.object(lease, 'read', side_effect=lambda path: copy.deepcopy(self.persisted))):
            return self.instance.restore(abnormal=True)

    def test_old_default_first_order_reproduces_unregistered_implicit_list_change(self):
        expected = lease.state_paths(self.original)
        expected['userDefault'] = expected['effectiveDefault'] = self.private['path']
        with self.assertRaisesRegex(RuntimeError, 'UNOWNED_ACCOUNT_SETTINGS_CHANGED'):
            self.instance.mutate('select-default', self.journal, expected)
        actual = self.snapshot()
        self.assertEqual(actual['user'], [self.private])
        self.assertEqual(actual['effective'], [self.private, self.system])
        self.assertNotIn(lease.state_paths(actual), self.persisted['allowedStates'])

    def test_explicit_search_before_default_has_two_exact_durable_states(self):
        selected = self.instance.select_private(self.journal)
        self.assertEqual(self.operations, ['select-search', 'select-default'])
        intermediate = {**self.original, 'user': [self.private], 'effective': [self.private, self.system]}
        expected = {**intermediate, 'userDefault': self.private, 'effectiveDefault': self.private}
        self.assertEqual(selected, expected)
        self.assertEqual(self.persisted['allowedStates'], [lease.state_paths(value) for value in (self.original, intermediate, expected)])
        self.assertEqual(self.persisted['lastSnapshot'], expected)
        self.assertEqual(self.restore()['restoredConfiguration'], self.original)
        self.assertEqual(self.operations[-2:], ['restore-default', 'restore-search'])

    def test_interruption_between_search_and_default_restores_the_original_snapshot(self):
        self.interrupt_after_search = True
        with self.assertRaises(OwnerDeath):
            self.instance.select_private(self.journal)
        self.assertEqual(self.operations, ['select-search'])
        self.assertEqual(self.snapshot()['userDefault'], self.login)
        self.assertEqual(self.snapshot()['user'], [self.private])
        result = self.restore()
        self.assertTrue(result['restoreVerified'])
        self.assertEqual(result['restoredConfiguration'], self.original)
        self.assertEqual(self.snapshot(), self.original)
        self.assertEqual(self.operations, ['select-search', 'restore-default', 'restore-search'])

    def test_explicit_multiple_search_entries_restore_in_the_original_order(self):
        self.explicit_list = [self.other, self.login]
        self.original = self.snapshot()
        self.journal.update(original=self.original, lastSnapshot=self.original,
                            allowedStates=[lease.state_paths(self.original)])
        self.persisted = copy.deepcopy(self.journal)
        self.instance.select_private(self.journal)
        self.restore()
        self.assertEqual(self.snapshot(), self.original)
        self.assertEqual(self.snapshot()['user'], [self.other, self.login])

    def test_external_domain_list_or_original_identity_drift_blocks_restoration_before_writes(self):
        for drift in ('common', 'system', 'dynamic', 'list', 'identity'):
            with self.subTest(drift=drift):
                self.default=self.login;self.explicit_list=None
                self.domains={'common':[self.system], 'system':[self.system], 'dynamic':[]}
                self.journal={'original':self.original,'lastSnapshot':self.original,
                              'allowedStates':[lease.state_paths(self.original)],'intent':None,
                              'completed':[],'privateIdentity':self.private}
                self.persisted=copy.deepcopy(self.journal);self.operations=[]
                self.instance.select_private(self.journal)
                if drift in self.domains:self.domains[drift]=[self.other]
                elif drift=='list':self.explicit_list=[self.private,self.login]
                else:self.domains['common']=[{**self.system,'ino':'999'}]
                mutations=list(self.operations)
                with self.assertRaisesRegex(RuntimeError,'UNOWNED_'):
                    self.restore()
                self.assertEqual(self.operations,mutations)
                self.assertFalse(self.saved_cleanup['restoreVerified'])
                self.assertFalse(self.saved_cleanup['privateKeychainDeletionVerified'])


class CreationRecoveryDecisions(unittest.TestCase):
    """Run real marker/cleanup decisions against inert files and simulated native I/O."""
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.run = Path(self.temp.name).resolve()
        self.private = self.run / 'private.keychain-db'
        self.private.write_bytes(b'inert fixture; never a real Keychain')
        self.config = {'keychainPath': str(self.private), 'uid': 501,
                       'configSha256ForHooks': 'a' * 64, 'helperSha256': 'b' * 64}
        self.identity = {'path': str(self.private), 'apiPath': str(self.private), 'uid': 501,
                         'dev': '1', 'ino': '42', 'nlink': 1, 'mode': 0o640}
        binding = {'schemaVersion': 1, 'keychainPath': str(self.private), 'uid': 501,
                   'configSha256': 'a' * 64, 'helperSha256': 'b' * 64}
        self.intent = {**binding, 'kind': 'M6_PRIVATE_KEYCHAIN_CREATE_INTENT'}
        self.created = {**binding, 'kind': 'M6_PRIVATE_KEYCHAIN_CREATED_IDENTITY',
                        'apiReturnedSuccess': True, 'identity': self.identity}
        self.write_markers()
        self.info = {'st_mode': lease.stat.S_IFREG | 0o640, 'st_uid': 501, 'st_dev': 1, 'st_ino': 42, 'st_nlink': 1}
        self.instance = lease.Lease.__new__(lease.Lease)
        self.instance.config, self.instance.run = self.config, self.run
        self.instance.journal_path = self.run / 'journal.json'
        original = {'path': '/original'}
        self.journal = {'original': {'userDefault': original, 'effectiveDefault': original, 'user': [original],
                                     'effective': [original], 'common': [], 'system': [], 'dynamic': []}}
        self.saved, self.events = [], []
        self.instance.helper_call = Mock(side_effect=self.native)
        # These tests exercise all production validation after a bounded native
        # filesystem read. Descriptor-bound marker reads are tested separately.
        self.addCleanup(patch.stopall)
        patch.object(lease, 'read_creation_marker', side_effect=lambda path: lease.plistlib.loads(path.read_bytes())).start()
        original_lstat = Path.lstat
        info, private = self.info, self.private
        patch.object(Path, 'lstat', lambda path, *args, **kwargs: SimpleNamespace(**info) if path == private else original_lstat(path, *args, **kwargs)).start()
        patch.object(lease, 'durable', side_effect=lambda _path, value: self.saved.append(copy.deepcopy(value))).start()

    def write_markers(self):
        (self.run / 'keychain-create-intent.plist').write_bytes(lease.plistlib.dumps(self.intent))
        (self.run / 'created-keychain.plist').write_bytes(lease.plistlib.dumps(self.created))

    def native(self, operation):
        self.events.append(operation)
        if operation == 'secure-created':
            self.info['st_mode'] = lease.stat.S_IFREG | 0o600
            return {'status': 'PASS_EXACT_CREATED_KEYCHAIN_PERMISSIONS', 'createdIdentity': copy.deepcopy(self.identity),
                    'observedMode': self.identity['mode'], 'securedMode': 0o600,
                    'keychain': {k: 0o600 if k == 'mode' else v for k, v in self.identity.items() if k != 'nlink'}}
        if operation == 'delete':
            self.assertEqual(self.saved[-1]['privateIdentity']['ino'], '42')
            self.assertEqual(self.saved[-1]['creationPermissions']['observedMode'], 0o640)
            self.private.unlink()
        return self.journal['original']

    def reject_without_mutation(self, pattern):
        with self.assertRaisesRegex(RuntimeError, pattern):
            self.instance.delete_created(self.journal, self.journal['original'])
        self.assertEqual(self.events, [])
        self.assertTrue(os.path.lexists(self.private))

    def test_failed_create_after_durable_identity_can_finish_exact_permissions_and_delete(self):
        # No successful helper result or journal.privateIdentity exists.
        self.assertNotIn('privateIdentity', self.journal)
        failed_report = self.run / 'fixture.json'
        failed_report.write_bytes(b'{"status":"FAIL","error":"later create failed"}\n')
        original_failure = failed_report.read_bytes()
        permissions = self.instance.delete_created(self.journal, self.journal['original'])
        self.assertEqual(self.events, ['secure-created', 'delete', 'snapshot'])
        self.assertEqual(permissions['observedMode'], 0o640)
        self.assertEqual(permissions['securedMode'], 0o600)
        self.assertFalse(os.path.lexists(self.private))
        self.assertEqual(failed_report.read_bytes(), original_failure)

    def test_create_return_identity_is_persisted_before_postcondition_validation(self):
        original = self.journal['original']
        permissions = self.native('secure-created')
        result = {'snapshot': {**original, 'userDefault': {'path': '/unowned'}},
                  'keychain': permissions['keychain'], 'creationPermissions': permissions}
        self.instance.helper_call.side_effect = [original, result]
        self.journal.update(allowedStates=[lease.state_paths(original)], completed=[])
        with patch.object(lease, 'transition_chain', return_value={'identity': self.identity, 'count': 2}):
            with self.assertRaisesRegex(RuntimeError, 'UNOWNED_KEYCHAIN_IDENTITY_CHANGED'):
                self.instance.mutate('create', self.journal, lease.state_paths(original))
        self.assertEqual(self.saved[-1]['privateIdentity'], result['keychain'])
        self.assertEqual(self.saved[-1]['creationPermissions'], permissions)
        self.assertEqual(self.saved[-1]['intent'], 'create')
        self.assertEqual(self.saved[-1]['completed'], [])

    def test_intent_without_identity_is_unknown_even_when_no_file_remains(self):
        (self.run / 'created-keychain.plist').unlink()
        self.reject_without_mutation('PRIVATE_CREATE_DURABILITY_GAP_UNKNOWN')
        self.private.unlink()
        with self.assertRaisesRegex(RuntimeError, 'PRIVATE_CREATE_DURABILITY_GAP_UNKNOWN'):
            self.instance.delete_created(self.journal, self.journal['original'])
        self.assertEqual(self.events, [])

    def test_created_record_without_intent_and_unmarked_existing_file_are_not_owned(self):
        (self.run / 'keychain-create-intent.plist').unlink()
        self.reject_without_mutation('DURABILITY_GAP_UNKNOWN')
        (self.run / 'created-keychain.plist').unlink()
        self.reject_without_mutation('PRIVATE_DELETE_IDENTITY_UNKNOWN')

    def test_each_config_helper_uid_path_binding_and_api_success_is_required(self):
        for which in ('intent', 'created'):
            for key, value in [('configSha256', 'c' * 64), ('helperSha256', 'd' * 64), ('uid', 502),
                               ('keychainPath', '/foreign'), ('schemaVersion', True), ('kind', 'foreign')]:
                with self.subTest(which=which, key=key):
                    marker = getattr(self, which)
                    old = marker[key]
                    marker[key] = value
                    self.write_markers()
                    self.reject_without_mutation('CREATION_MARKER_BINDING_CHANGED')
                    marker[key] = old
        self.created['apiReturnedSuccess'] = False
        self.write_markers()
        self.reject_without_mutation('CREATION_API_SUCCESS_REQUIRED')

    def test_device_inode_uid_links_nonregular_and_mode_drift_reject_before_chmod(self):
        for key, value in [('st_dev', 2), ('st_ino', 43), ('st_uid', 502), ('st_nlink', 2),
                           ('st_mode', lease.stat.S_IFLNK | 0o640), ('st_mode', lease.stat.S_IFDIR | 0o640),
                           ('st_mode', lease.stat.S_IFREG | 0o777), ('st_mode', lease.stat.S_IFREG | 0o4600)]:
            with self.subTest(key=key, value=value):
                old = self.info[key]
                self.info[key] = value
                self.reject_without_mutation('PRIVATE_DELETE_IDENTITY_UNKNOWN|PRIVATE_CREATED_MODE_DRIFT')
                self.info[key] = old

    def test_marker_identity_and_completed_journal_identity_cannot_disagree(self):
        self.journal['privateIdentity'] = {**self.identity, 'mode': 0o600, 'ino': '99'}
        self.reject_without_mutation('CREATION_JOURNAL_IDENTITY_CHANGED')

    def test_current_path_must_resolve_to_exact_private_path(self):
        with patch.object(Path, 'resolve', return_value=self.run / 'foreign'):
            self.reject_without_mutation('PRIVATE_DELETE_IDENTITY_UNKNOWN')

    def test_non_0600_secure_result_never_authorizes_delete(self):
        def false_permissions(operation):
            result = self.native(operation)
            result['securedMode'] = 0o640
            return result
        self.instance.helper_call.side_effect = false_permissions
        with self.assertRaisesRegex(RuntimeError, 'CREATION_PERMISSIONS_PROOF_CHANGED'):
            self.instance.delete_created(self.journal, self.journal['original'])
        self.assertEqual(self.events, ['secure-created'])
        self.assertTrue(os.path.lexists(self.private))

    def test_wrong_secured_keychain_identity_never_authorizes_delete(self):
        def false_identity(operation):
            result = self.native(operation)
            result['keychain']['ino'] = '999'
            return result
        self.instance.helper_call.side_effect = false_identity
        with self.assertRaisesRegex(RuntimeError, 'CREATION_PERMISSIONS_PROOF_CHANGED'):
            self.instance.delete_created(self.journal, self.journal['original'])
        self.assertEqual(self.events, ['secure-created'])
        self.assertTrue(os.path.lexists(self.private))

    def test_0600_proof_with_wrong_actual_permissions_never_authorizes_delete(self):
        def false_actual(operation):
            result = self.native(operation)
            self.info['st_mode'] = lease.stat.S_IFREG | 0o640
            return result
        self.instance.helper_call.side_effect = false_actual
        with self.assertRaisesRegex(RuntimeError, 'PRIVATE_KEYCHAIN_PERMISSIONS'):
            self.instance.delete_created(self.journal, self.journal['original'])
        self.assertEqual(self.events, ['secure-created'])
        self.assertTrue(os.path.lexists(self.private))

    def test_existing_private_selection_prevents_chmod_and_delete(self):
        with self.assertRaisesRegex(RuntimeError, 'PRIVATE_STILL_SELECTED'):
            self.instance.delete_created(self.journal, {'user': [self.private.as_posix()]})
        self.assertEqual(self.events, [])

    def test_cleanup_records_unknown_after_restoring_account_without_deleting(self):
        (self.run / 'created-keychain.plist').unlink()
        instance = self.instance
        instance.stop_actors = Mock()
        instance.mutate = Mock(return_value=self.journal['original'])
        instance.helper_call = Mock(return_value=self.journal['original'])
        locking = SimpleNamespace(LOCK_EX=2, LOCK_NB=4, flock=Mock())
        with (patch.dict(sys.modules, {'fcntl': locking}), patch.object(lease.os, 'open', return_value=99),
              patch.object(lease.os, 'close'), patch.object(lease.os, 'O_NOFOLLOW', 0x20000, create=True),
              patch.object(lease, 'read', return_value={**self.journal, 'allowedStates': []}),
              patch.object(lease, 'owned_transition')):
            with self.assertRaisesRegex(RuntimeError, 'PRIVATE_CREATE_DURABILITY_GAP_UNKNOWN'):
                instance.restore(abnormal=True)
        self.assertTrue(self.saved[-1]['restoreVerified'])
        self.assertFalse(self.saved[-1]['privateKeychainDeletionVerified'])
        self.assertEqual(self.saved[-1]['error'], 'PRIVATE_CREATE_DURABILITY_GAP_UNKNOWN')
        self.assertNotIn('delete', [call.args[0] for call in instance.helper_call.call_args_list])


class CreationMarkerReads(unittest.TestCase):
    def test_exact_private_descriptor_is_parsed_with_a_fixed_read_bound(self):
        data = lease.plistlib.dumps({'kind': 'inert-test-record'})
        path = Mock()
        info = SimpleNamespace(st_mode=lease.stat.S_IFREG | 0o600, st_uid=501, st_nlink=1,
                               st_dev=1, st_ino=42, st_size=len(data))
        path.lstat.return_value = info
        stream = Mock(); stream.__enter__ = Mock(return_value=stream); stream.__exit__ = Mock(return_value=False)
        stream.read.return_value = data
        with (patch.object(lease.os, 'getuid', return_value=501, create=True), patch.object(lease.os, 'open', return_value=99) as opening,
              patch.object(lease.os, 'O_NOFOLLOW', 0x20000, create=True), patch.object(lease.os, 'fdopen', return_value=stream),
              patch.object(lease.os, 'fstat', return_value=info)):
            self.assertEqual(lease.read_creation_marker(path), {'kind': 'inert-test-record'})
        self.assertEqual(opening.call_args.args[1], os.O_RDONLY | 0x20000)
        stream.read.assert_called_once_with(16384)

    def test_secure_created_fixed_launcher_has_no_path_or_command_passthrough(self):
        with tempfile.TemporaryDirectory() as tmp:
            run = Path(tmp).resolve()
            (run / 'mac-keychain-fixture').write_bytes(b'inert-test-helper')
            config = {'runDirectory': str(run), 'helperSha256': lease.hashlib.sha256(b'inert-test-helper').hexdigest()}
            config_path = run / 'config.json'
            config_path.write_text(json.dumps(config))
            with patch.object(child_module.os, 'read', return_value=b'1'), patch.object(child_module.os, 'execve', create=True) as execute:
                for extra in (['/foreign'], ['--command', 'delete'], ['--mode', '777']):
                    self.assertEqual(child_module.main([str(config_path), 'secure-created', *extra]), 2)
                execute.assert_not_called()
                self.assertEqual(child_module.main([str(config_path), 'secure-created']), 127)
                self.assertEqual(execute.call_args.args[:2], (str(run / 'mac-keychain-fixture'),
                    [str(run / 'mac-keychain-fixture'), 'secure-created', str(run / 'config.plist')]))

    def test_private_marker_read_rejects_replacement_and_unsafe_metadata(self):
        path = Mock()
        info = {'st_mode': lease.stat.S_IFREG | 0o600, 'st_uid': 501, 'st_nlink': 1,
                'st_dev': 1, 'st_ino': 42, 'st_size': 100}
        for change in ({'st_mode': lease.stat.S_IFLNK | 0o600}, {'st_mode': lease.stat.S_IFREG | 0o644},
                       {'st_uid': 502}, {'st_nlink': 2}, {'st_size': 16384}):
            path.lstat.return_value = SimpleNamespace(**{**info, **change})
            with patch.object(lease.os, 'getuid', return_value=501, create=True), patch.object(lease.os, 'open') as opening:
                with self.assertRaisesRegex(RuntimeError, 'CREATION_MARKER_PRIVATE_FILE'):
                    lease.read_creation_marker(path)
                opening.assert_not_called()
        path.lstat.return_value = SimpleNamespace(**info)
        stream = Mock(); stream.__enter__ = Mock(return_value=stream); stream.__exit__ = Mock(return_value=False)
        with (patch.object(lease.os, 'getuid', return_value=501, create=True), patch.object(lease.os, 'open', return_value=99) as opening,
              patch.object(lease.os, 'O_NOFOLLOW', 0x20000, create=True), patch.object(lease.os, 'fdopen', return_value=stream),
              patch.object(lease.os, 'fstat', return_value=SimpleNamespace(**{**info, 'st_ino': 43}))):
            with self.assertRaisesRegex(RuntimeError, 'CREATION_MARKER_CHANGED'):
                lease.read_creation_marker(path)
            self.assertEqual(opening.call_args.args[1], os.O_RDONLY | 0x20000)
            stream.read.assert_not_called()


class PythonIdentityProof(unittest.TestCase):
    def test_real_discovery_structure_roundtrips_in_the_complete_fixture_config(self):
        module=lease.PYTHON_IDENTITY
        entry={'path':'/fixture/bin/python','sha256':'a'*64};runtime={'path':'/fixture/Python.app/Python','sha256':'b'*64}
        actor={'status':'running','pid':700,'ppid':600,'uid':501,'pgid':600,'start':'100','executable':runtime['path']}
        images={entry['path']:entry,runtime['path']:runtime}
        # Invoke the production probe twice; only native process/filesystem I/O
        # is simulated. This exercises its actual discovery serialization shape.
        with (patch.object(module.sys,'platform','darwin'),patch.object(module.os,'getuid',return_value=501,create=True),
              patch.object(module.os,'geteuid',return_value=501,create=True),patch.object(module.os.path,'realpath',return_value=entry['path']),
              patch.object(module.platform,'machine',return_value='arm64'),patch.object(module,'fingerprint',side_effect=lambda path:images[path]),
              patch.object(module,'observe',side_effect=[actor,actor,{**actor,'pid':701,'start':'101'},{**actor,'pid':701,'start':'101'}])):
            discovery=module.probe('/fixture/signed-helper','c'*64)
            fixed=module.probe('/fixture/signed-helper','c'*64,entry['path'])
        self.assertNotIn('expectedLauncher',discovery);self.assertEqual(fixed['expectedLauncher'],entry['path'])
        binding={'schemaVersion':1,'kind':'M6_PYTHON_LAUNCHER_RUNTIME_BINDING','launcher':entry,'runtime':runtime,'probes':[discovery,fixed]}
        run='/fixture/owned-run'
        body={'schemaVersion':1,'runDirectory':run,'projectRoot':'/fixture/project','keychainPath':run+'/private.keychain-db',
            'label':'m6-keychain-123e4567-e89b-42d3-a456-426614174000','uid':501,'nodeExecutable':'/fixture/bin/node',
            'pythonExecutable':entry['path'],'pythonIdentity':binding,
            'context':{'sourceCommit':'d'*64,'platformKey':'darwin-arm64','runId':'123','runAttempt':'1','arch':'arm64'},
            'sourceSha256':{'scripts/xray-cross-platform/m6/compatibility/posix/mac-python-identity.py':discovery['probeSha256']},
            'bundles':[{'role':role,'bundle':run+'/'+role+'.app','executable':run+'/'+role+'.app/Contents/MacOS/MultiZen',
                        'inventorySha256':'e'*64,**({'aliasBundle':run+'/installed-B.app'} if role=='B' else {})} for role in ('A','B','D')],
            'receiptSha256':{name:'f'*64 for name in ('a','aGate','b','d')},'helperSha256':'c'*64,
            'output':run+'/fixture.json','roundtripOutput':run+'/roundtrip.json','disabledOutput':run+'/disabled.json'}
        config={**body,'configSha256ForHooks':lease.hashlib.sha256(json.dumps(body,sort_keys=True,separators=(',',':')).encode()).hexdigest()}
        # Exactly the entrypoint's JSON -> plist conversion, fully in memory.
        from_json=json.loads(json.dumps(config));stream=io.BytesIO();lease.plistlib.dump(from_json,stream);stream.seek(0)
        self.assertEqual(lease.plistlib.load(stream),config)
        former=copy.deepcopy(config);former['pythonIdentity']['probes'][0]['expectedLauncher']=None
        with self.assertRaisesRegex(TypeError,'NoneType'):
            lease.plistlib.dump(former,io.BytesIO())

    def test_two_kernel_observations_bind_distinct_launcher_and_runtime_bytes(self):
        module=lease.PYTHON_IDENTITY;entry={'path':'/fixed/bin/python','sha256':'a'*64};runtime={'path':'/fixed/Python.app/Python','sha256':'b'*64}
        actor={'status':'running','pid':700,'ppid':600,'uid':501,'pgid':600,'start':'100','executable':runtime['path']}
        images={entry['path']:entry,runtime['path']:runtime}
        with (patch.object(module.sys,'platform','darwin'),patch.object(module.os,'getuid',return_value=501,create=True),
              patch.object(module.os,'geteuid',return_value=501,create=True),patch.object(module.os.path,'realpath',return_value=entry['path']),
              patch.object(module.platform,'machine',return_value='x86_64'),patch.object(module,'fingerprint',side_effect=lambda path:images[path]),
              patch.object(module,'observe',return_value=actor)):
            discovery=module.probe('/helper','c'*64);fixed=module.probe('/helper','c'*64,entry['path'])
            fixed['observations']=[{**actor,'pid':701,'start':'101'}]*2
            binding={'schemaVersion':1,'kind':'M6_PYTHON_LAUNCHER_RUNTIME_BINDING','launcher':entry,'runtime':runtime,'probes':[discovery,fixed]}
            self.assertEqual(module.verify_binding(binding,entry['path'],'c'*64,501),runtime['path'])
            self.assertFalse(discovery['keychainAccessed'])
            for mutate in [lambda x:x['runtime'].update(sha256='d'*64),lambda x:x['probes'][1].update(expectedLauncher=None),
                           lambda x:x['probes'][0]['observations'][0].update(uid=502),lambda x:x['probes'][1].update(helperSha256='e'*64)]:
                changed=copy.deepcopy(binding);mutate(changed)
                with self.assertRaises(RuntimeError):module.verify_binding(changed,entry['path'],'c'*64,501)
            with patch.object(module,'observe',side_effect=[actor,{**actor,'start':'reused'}]),self.assertRaisesRegex(RuntimeError,'PROCESS_CHANGED'):
                module.probe('/helper','c'*64)


if __name__ == '__main__':
    unittest.main()
