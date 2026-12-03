"""Safety decisions only; Windows tests cannot establish native Keychain behavior."""
import copy
import errno
import importlib.util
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
                       'uid': 501, 'projectRoot': '/owned/project', 'runDirectory': str(instance.run),
                       'roundtripOutput': '/owned/roundtrip.json', 'disabledOutput': '/owned/disabled.json'}
    actor = {'pid': 1234, 'start': '123456789', 'uid': 501, 'ppid': os.getpid(), 'pgid': 1234,
             'executable': instance.config['pythonExecutable'], 'status': 'running', 'children': []}
    instance.helper_call = Mock(return_value=copy.deepcopy(actor))
    events = []
    child = SimpleNamespace(pid=1234, stdin=BarrierPipe(events))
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
                self.assertEqual(registered['allowedExecutables'], [instance.config['pythonExecutable'], instance.config['nodeExecutable']])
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
        initial = {**actor, 'allowedExecutables': [instance.config['pythonExecutable'], instance.config['nodeExecutable']],
                   'finalExecutable': instance.config['nodeExecutable'], 'execTransitionComplete': False}
        node = {**actor, 'executable': instance.config['nodeExecutable']}
        journal = {'actors': {}}
        instance.helper_call.return_value = node
        with patch.object(lease, 'durable'), patch.object(lease.os, 'getuid', return_value=501, create=True):
            instance.observe_tree(initial, journal)
            self.assertTrue(initial['execTransitionComplete'])
            self.assertEqual(journal['actors']['1234:123456789']['allowedExecutables'], [instance.config['nodeExecutable']])
            for changed in ({'executable': instance.config['pythonExecutable']}, {'executable': '/unbound'}, {'pgid': 9876}, {'start': 'reused'}):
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


if __name__ == '__main__':
    unittest.main()
