"""Native process-only exit/reap probe. No Keychain API or account settings are accessed."""
import hashlib
import errno
import importlib.util
import json
import os
from pathlib import Path
import platform
import select
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent


def demand(value, code):
    if not value:
        raise RuntimeError(code)


def read_message(stream, deadline):
    data = bytearray()
    while len(data) < 256:
        left = deadline - time.monotonic()
        demand(left > 0 and select.select([stream], [], [], left)[0], 'DESCENDANT_PIPE_DEADLINE')
        chunk = os.read(stream.fileno(), 1)
        demand(chunk, 'DESCENDANT_PIPE_EOF')
        if chunk == b'\n':
            return json.loads(data)
        data.extend(chunk)
    raise RuntimeError('DESCENDANT_PIPE_LIMIT')


def descendant_parent():
    """Fixed parent owns/reaps exactly its Popen child and remains alive on EOF pipe."""
    deadline = time.monotonic() + 12
    child = subprocess.Popen([sys.executable, '-B', str(Path(__file__).resolve()), 'child'],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        demand(select.select([child.stdout], [], [], 3)[0] and os.read(child.stdout.fileno(), 1) == b'1', 'DESCENDANT_CHILD_NOT_READY')
        os.write(1, (json.dumps({'pid': child.pid}) + '\n').encode())
        while time.monotonic() < deadline:
            if not select.select([sys.stdin], [], [], max(0, deadline - time.monotonic()))[0]:
                break
            command = os.read(0, 1)
            if not command:
                break
            if command == b'e':
                demand(not child.stdin.closed, 'DESCENDANT_RELEASE_REPLAY')
                child.stdin.write(b'1');child.stdin.flush();child.stdin.close()
            elif command == b'r':
                demand(child.stdin.closed, 'DESCENDANT_REAP_BEFORE_RELEASE')
                code = child.wait(timeout=min(2, max(0, deadline - time.monotonic())))
                demand(code == 37, 'DESCENDANT_EXIT_CHANGED')
                os.write(1, (json.dumps({'reapedPid': child.pid, 'returnCode': code}) + '\n').encode())
            else:
                raise RuntimeError('DESCENDANT_FIXED_COMMAND')
    finally:
        if not child.stdin.closed:
            child.stdin.close()
        child.wait(timeout=3)
        child.stdout.close()


def descendant_probe(helper, module, deadline):
    """Real registered descendant failure/reobservation; no native result substitution."""
    native_run = subprocess.run
    helper_hash = hashlib.sha256(helper.read_bytes()).hexdigest()
    parent = subprocess.Popen([sys.executable, '-B', str(Path(__file__).resolve()), 'descendant-parent'],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
    queue = None
    report = {'status': 'FAIL_NATIVE_DESCENDANT_OBSERVATION', 'keychainAccessed': False, 'recheckExercised': False}
    instance = None
    try:
        def remaining():
            left = deadline - time.monotonic()
            demand(left > 0, 'DESCENDANT_PROBE_DEADLINE')
            return left

        def bounded_native(args, **options):
            options['timeout'] = min(options['timeout'], remaining())
            result = native_run(args, **options)
            remaining()
            return result

        module.subprocess.run = bounded_native

        child_pid = read_message(parent.stdout, deadline)['pid']
        demand(type(child_pid) is int and child_pid > 1 and child_pid != parent.pid, 'DESCENDANT_CHILD_PID')
        with tempfile.TemporaryDirectory(prefix='process-descendant-', dir=helper.parent) as temporary:
            run = Path(temporary).resolve()
            os.chmod(run, 0o700)
            instance = module.Lease.__new__(module.Lease)
            instance.run, instance.helper, instance.env = run, helper, dict(os.environ)
            instance.config = {'uid': os.getuid(), 'helperSha256': helper_hash}
            instance.config_path, instance.journal_path = run / 'config.json', run / 'journal.json'
            instance.active_fault_child = parent
            module.durable(instance.config_path, instance.config)
            module.private_plist(run / 'config.plist', instance.config)
            instance.tracking = None
            initial = instance.observe_process(parent.pid, 'native-descendant-parent', process_timeout=remaining())
            demand(initial['status'] == 'running' and initial['pid'] == initial['pgid'] == parent.pid and
                   initial['ppid'] == os.getpid() and initial['uid'] == os.getuid(), 'DESCENDANT_PARENT_IDENTITY')
            journal = {'actors': {str(parent.pid) + ':' + initial['start']: initial}, 'intent': None}
            instance.tracking = journal
            module.durable(instance.journal_path, journal)
            instance.observe_tree(initial, journal)
            matches = [actor for actor in journal['actors'].values() if actor['pid'] == child_pid]
            demand(len(matches) == 1, 'DESCENDANT_NOT_REGISTERED')
            actor = matches[0]
            demand(actor['status'] == 'running' and actor['ppid'] == parent.pid and actor['uid'] == os.getuid(), 'DESCENDANT_CHILD_IDENTITY')
            report.update(parentIdentity=initial, childIdentity=actor, registeredBeforeExit=True,
                          journalSha256BeforeExit=hashlib.sha256(instance.journal_path.read_bytes()).hexdigest())
            queue = select.kqueue()
            queue.control([select.kevent(child_pid, filter=select.KQ_FILTER_PROC, flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
                                         fflags=select.KQ_NOTE_EXIT)], 0, 0)
            released, reaped = False, False

            def reap_by_parent():
                nonlocal reaped
                if not reaped:
                    parent.stdin.write(b'r');parent.stdin.flush()
                    report['parentReapAck'] = read_message(parent.stdout, min(deadline, time.monotonic() + 0.5))
                    demand(report['parentReapAck'] == {'reapedPid': child_pid, 'returnCode': 37}, 'DESCENDANT_REAP_ACK')
                    reaped = True

            def controlled_exit(args, **options):
                nonlocal released
                call_deadline = time.monotonic() + options['timeout']
                demand(args in ([str(helper), 'process', str(parent.pid)], [str(helper), 'process', str(child_pid)]), 'DESCENDANT_FIXED_HELPER')
                if args[-1] == str(child_pid) and not released:
                    demand(instance.owned_popen_polls == [{'slot': 'active_fault_child', 'pid': parent.pid, 'returnCode': None}], 'DESCENDANT_PARENT_NOT_LIVE')
                    parent.stdin.write(b'e');parent.stdin.flush()
                    events = queue.control(None, 1, min(2, remaining()))
                    demand(len(events) == 1 and events[0].ident == child_pid and events[0].fflags & select.KQ_NOTE_EXIT, 'DESCENDANT_EXIT_EVENT_UNKNOWN')
                    report['exitEvent'] = {'pid': child_pid, 'noteExit': True, 'reapedBeforeFirstQuery': False}
                    released = True
                elif args[-1] == str(parent.pid) and released:
                    # Only the real parent reaps its held Popen, after the first
                    # child's actual native observation and before parentBefore.
                    reap_by_parent()
                options['timeout'] = call_deadline - time.monotonic()
                demand(options['timeout'] > 0, 'DESCENDANT_PROBE_QUERY_DEADLINE')
                return bounded_native(args, **options)

            module.subprocess.run = controlled_exit
            try:
                instance.observe_tree(initial, journal)
            finally:
                module.subprocess.run = bounded_native
            records = getattr(instance, 'process_rechecks', [])
            report['rechecks'] = records
            report['firstObservation'] = records[0]['first'] if records else next(
                row for row in reversed(instance.process_observations) if row['pid'] == child_pid and row['attempt'] == 1)
            report['recheckExercised'] = bool(records)
            if records:
                demand(len(records) == 1 and records[0]['kind'] == 'registered-descendant' and records[0]['resolved'], 'DESCENDANT_RECHECK_NOT_RESOLVED')
            reap_by_parent()
            final = bounded_native([str(helper), 'process', str(child_pid)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=remaining())
            report['finalObservation'] = instance.record_process_observation(child_pid, final, 3)
            demand(final.returncode == 0 and report['finalObservation']['result'] == {'pid': child_pid, 'status': 'absent'} and
                   report['finalObservation']['native']['killErrno'] == errno.ESRCH, 'DESCENDANT_FINAL_ABSENCE_UNPROVEN')
            last_parent = instance.observe_process(parent.pid, 'native-descendant-parent-final', initial, process_timeout=remaining())
            demand(last_parent['status'] == 'running' and all(last_parent[key] == initial[key] for key in module.PROCESS_IDENTITY_FIELDS), 'DESCENDANT_PARENT_CHANGED')
            report['finalParentIdentity'] = last_parent
            demand(parent.poll() is None, 'DESCENDANT_PARENT_EXITED_EARLY')
            demand(hashlib.sha256(helper.read_bytes()).hexdigest() == helper_hash, 'PROCESS_HELPER_CHANGED')
            report['status'] = 'PASS_NATIVE_DESCENDANT_RECHECK' if records else 'PASS_NATIVE_DESCENDANT_OBSERVATION_ONLY'
    except Exception as error:
        report['error'] = str(error)[:300]
        if instance is not None:
            report['rechecks'] = getattr(instance, 'process_rechecks', [])
    finally:
        module.subprocess.run = native_run
        if queue is not None:
            queue.close()
        parent.stdin.close()  # EOF releases only this exact fixed parent/child pair.
        parent.wait(timeout=3)
        parent.stdout.close()
    report['scope'] = 'Controlled exact registered descendant exit while its parent remains alive; no historical failure is repaired'
    return report


def probe(helper):
    demand(sys.platform == 'darwin' and os.getuid() == os.geteuid() > 0, 'NATIVE_ACCOUNT_REQUIRED')
    helper = Path(helper).resolve(strict=True)
    helper_hash = hashlib.sha256(helper.read_bytes()).hexdigest()
    spec = importlib.util.spec_from_file_location('process_probe_lease', HERE / 'mac-keychain-lease.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    lease = module.Lease.__new__(module.Lease)
    lease.config = {'uid': os.getuid()}
    lease.tracking = None
    lease.env = dict(os.environ)
    deadline = time.monotonic() + 12

    def remaining(cap):
        left = deadline - time.monotonic()
        demand(left > 0, 'PROCESS_LIFECYCLE_DEADLINE')
        return min(cap, left)

    command = [sys.executable, '-B', str(Path(__file__).resolve()), 'child']
    child = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, start_new_session=True)
    lease.active_fault_child = child
    native_run = subprocess.run
    queue = None
    try:
        queue = select.kqueue()
        ready, _, _ = select.select([child.stdout], [], [], remaining(3))
        demand(ready and os.read(child.stdout.fileno(), 1) == b'1', 'PROCESS_CHILD_NOT_READY')
        args = [str(helper), 'process', str(child.pid)]
        live = native_run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=remaining(3))
        demand(live.returncode == 0, 'PROCESS_LIVE_OBSERVATION_FAILED')
        actor = json.loads(live.stdout)
        demand(actor['status'] == 'running' and actor['pid'] == child.pid and actor['ppid'] == os.getpid() and
               actor['pgid'] == child.pid and actor['uid'] == os.getuid(), 'PROCESS_LIVE_IDENTITY_CHANGED')
        module.PYTHON_IDENTITY.actor_identity(actor)
        queue.control([select.kevent(child.pid, filter=select.KQ_FILTER_PROC, flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
                                     fflags=select.KQ_NOTE_EXIT)], 0, 0)
        lease.process_query = {'pid': child.pid, 'phase': 'native-probe-exit-between-poll-and-query',
                               'expected': {key: actor[key] for key in ('pid', 'start', 'uid', 'ppid', 'pgid', 'executable')}}
        released = False
        exit_event = None

        def release_at_query(executable, **options):
            nonlocal released, exit_event
            demand(executable == args, 'PROCESS_PROBE_FIXED_COMMAND')
            if not released:
                # query_process already polled this exact Popen as live. Only
                # move its exit into the gap; never replace a native result.
                demand(child.returncode is None and lease.owned_popen_polls ==
                       [{'slot': 'active_fault_child', 'pid': child.pid, 'returnCode': None}], 'PROCESS_PRE_POLL_NOT_LIVE')
                child.stdin.write(b'1');child.stdin.flush();child.stdin.close()
                events = queue.control(None, 1, remaining(3))
                demand(len(events) == 1 and events[0].ident == child.pid and events[0].fflags & select.KQ_NOTE_EXIT,
                       'PROCESS_EXIT_EVENT_UNKNOWN')
                exit_event = {'pid': int(events[0].ident), 'noteExit': True, 'reapedBeforeFirstQuery': child.returncode is not None}
                demand(exit_event['reapedBeforeFirstQuery'] is False, 'PROCESS_CHILD_ALREADY_REAPED')
                released = True
            return native_run(executable, **options)

        module.subprocess.run = release_at_query
        try:
            result = lease.query_process(args, child.pid, remaining(6))
        finally:
            module.subprocess.run = native_run
        demand(result.returncode == 0, 'PROCESS_EXIT_OBSERVATION_UNKNOWN')
        first = lease.process_observations[0]
        rechecks = getattr(lease, 'process_rechecks', [])
        if first['exitCode'] != 0:
            demand(len(rechecks) == 1 and rechecks[0]['second']['exitCode'] == 0, 'PROCESS_OWNED_RECHECK_NOT_PROVEN')
        actual = json.loads(result.stdout)
        demand(actual.get('pid') == child.pid and (actual.get('status') == 'absent' or actual.get('status') == 'running' and
               all(actual.get(key) == value for key, value in lease.process_query['expected'].items())), 'PROCESS_EXIT_IDENTITY_CHANGED')
        polls = lease.poll_owned_children()
        demand(child.returncode == 37 and polls == [{'slot': 'active_fault_child', 'pid': child.pid, 'returnCode': 37}],
               'PROCESS_EXACT_CHILD_NOT_REAPED')
        final = native_run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=remaining(3))
        last = lease.record_process_observation(child.pid, final, 3)
        demand(final.returncode == 0 and last['result'] == {'pid': child.pid, 'status': 'absent'}, 'PROCESS_POST_REAP_NOT_ABSENT')
        demand(last['native']['killResult'] == -1 and last['native']['killErrno'] == errno.ESRCH, 'PROCESS_ABSENCE_NOT_ESRCH')
        demand(hashlib.sha256(helper.read_bytes()).hexdigest() == helper_hash, 'PROCESS_HELPER_CHANGED')
        descendants = descendant_probe(helper, module, deadline)
        return {'schemaVersion': 1, 'kind': 'M6_NATIVE_PROCESS_LIFECYCLE_PROBE', 'status': 'PASS_NATIVE_PROCESS_LIFECYCLE',
                'platform': sys.platform, 'machine': platform.machine(), 'uid': os.getuid(), 'helperSha256': helper_hash,
                'keychainAccessed': False, 'liveIdentity': actor, 'exitEvent': exit_event,
                'firstObservation': first, 'recheckExercised': bool(rechecks), 'rechecks': rechecks,
                'ownedPolls': polls, 'finalObservation': last, 'registeredDescendant': descendants,
                'scope': 'Controlled native process exit/reap only; does not diagnose the earlier Intel failure'}
    finally:
        module.subprocess.run = native_run
        if queue is not None:
            queue.close()
        if not child.stdin.closed:
            child.stdin.close()
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            child.kill()  # Only the still-held exact Popen child, never a process search.
            child.wait(timeout=3)
        child.stdout.close()


if __name__ == '__main__':
    try:
        if sys.argv[1:] == ['child']:
            os.write(1, b'1')
            os.read(0, 1)
            os._exit(37)
        if sys.argv[1:] == ['descendant-parent']:
            descendant_parent()
            sys.exit(0)
        demand(len(sys.argv) == 2, 'PROCESS_PROBE_ARGUMENTS')
        print(json.dumps(probe(sys.argv[1]), sort_keys=True))
    except Exception as error:
        print(json.dumps({'status': 'FAIL_NATIVE_PROCESS_LIFECYCLE', 'error': str(error)[:300]}))
        sys.exit(1)
