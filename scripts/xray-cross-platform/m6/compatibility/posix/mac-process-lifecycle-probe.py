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
import time

HERE = Path(__file__).resolve().parent


def demand(value, code):
    if not value:
        raise RuntimeError(code)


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
        return {'schemaVersion': 1, 'kind': 'M6_NATIVE_PROCESS_LIFECYCLE_PROBE', 'status': 'PASS_NATIVE_PROCESS_LIFECYCLE',
                'platform': sys.platform, 'machine': platform.machine(), 'uid': os.getuid(), 'helperSha256': helper_hash,
                'keychainAccessed': False, 'liveIdentity': actor, 'exitEvent': exit_event,
                'firstObservation': first, 'recheckExercised': bool(rechecks), 'rechecks': rechecks,
                'ownedPolls': polls, 'finalObservation': last,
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
        demand(len(sys.argv) == 2, 'PROCESS_PROBE_ARGUMENTS')
        print(json.dumps(probe(sys.argv[1]), sort_keys=True))
    except Exception as error:
        print(json.dumps({'status': 'FAIL_NATIVE_PROCESS_LIFECYCLE', 'error': str(error)[:300]}))
        sys.exit(1)
