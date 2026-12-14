"""Native process-only exit/reap probe. No Keychain API or account settings are accessed."""
import hashlib
import errno
import importlib.util
import json
import os
from pathlib import Path
import platform
import select
import signal
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
PROCESS_PROBE_SECONDS = 30


def demand(value, code):
    if not value:
        raise RuntimeError(code)


def process_probe_budget():
    started = time.monotonic()
    return {'maximumSeconds': PROCESS_PROBE_SECONDS, 'startedMonotonic': started,
            'deadline': started + PROCESS_PROBE_SECONDS}


def process_probe_remaining(budget, cap):
    left = budget['deadline'] - time.monotonic()
    demand(left > 0, 'PROCESS_LIFECYCLE_DEADLINE')
    return min(cap, left)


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


def descendant_parent(hold_exited=False):
    """Fixed parent owns/reaps exactly its Popen child and remains alive on EOF pipe."""
    deadline = time.monotonic() + 12
    child = subprocess.Popen([sys.executable, '-B', str(Path(__file__).resolve()), 'child'],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        demand(select.select([child.stdout], [], [], 3)[0] and os.read(child.stdout.fileno(), 1) == b'1', 'DESCENDANT_CHILD_NOT_READY')
        if hold_exited:
            # Install after spawning: the child retains default SIGTERM, while
            # this exact parent keeps its Popen unreaped until KILL or pipe EOF.
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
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


def descendant_probe(helper, module, deadline, cleanup=False, listed=False, parent_exit=False):
    """Real descendant failure/reobservation; no native result substitution."""
    demand(sum(map(bool, (cleanup, listed, parent_exit))) <= 1, 'DESCENDANT_PROBE_MODE')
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
            journal = {'actors': {str(parent.pid) + ':' + initial['start']: initial},
                       'ownedGroups': [parent.pid], 'intent': None}
            instance.tracking = journal
            module.durable(instance.journal_path, journal)
            if listed:
                # Independently record the probe child's identity, without
                # registering it in the production lease under test.
                actor = instance.observe_process(child_pid, 'native-listed-child-identity', process_timeout=remaining())
            else:
                instance.observe_tree(initial, journal)
                matches = [actor for actor in journal['actors'].values() if actor['pid'] == child_pid]
                demand(len(matches) == 1, 'DESCENDANT_NOT_REGISTERED')
                actor = matches[0]
            demand(actor['status'] == 'running' and actor['ppid'] == parent.pid and actor['uid'] == os.getuid(), 'DESCENDANT_CHILD_IDENTITY')
            report.update(parentIdentity=initial, childIdentity=actor, registeredBeforeExit=not listed,
                          journalSha256BeforeExit=hashlib.sha256(instance.journal_path.read_bytes()).hexdigest())
            if listed:
                demand(list(journal['actors']) == [str(parent.pid) + ':' + initial['start']], 'LISTED_CHILD_PRE_REGISTERED')
                report['registeredActorPidsBefore'] = [value['pid'] for value in journal['actors'].values()]
            queue = select.kqueue()
            queue.control([select.kevent(child_pid, filter=select.KQ_FILTER_PROC, flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
                                         fflags=select.KQ_NOTE_EXIT)], 0, 0)
            if parent_exit:
                queue.control([select.kevent(parent.pid, filter=select.KQ_FILTER_PROC, flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
                                             fflags=select.KQ_NOTE_EXIT)], 0, 0)
            released, reaped, parent_released = False, False, False

            def reap_by_parent():
                nonlocal reaped
                if not reaped:
                    parent.stdin.write(b'r');parent.stdin.flush()
                    report['parentReapAck'] = read_message(parent.stdout, min(deadline, time.monotonic() + 0.5))
                    demand(report['parentReapAck'] == {'reapedPid': child_pid, 'returnCode': 37}, 'DESCENDANT_REAP_ACK')
                    reaped = True

            def controlled_exit(args, **options):
                nonlocal released, parent_released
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
                    if parent_exit and not parent_released and instance.process_rechecks[-1].get('second', {}).get('result') == {'pid': child_pid, 'status': 'absent'}:
                        # Exit after production polled its held parent as live,
                        # but before the real parentAfter native query. Only the
                        # next production poll may reap this exact Popen.
                        parent.stdin.close()
                        events = queue.control(None, 1, min(0.5, remaining()))
                        demand(len(events) == 1 and events[0].ident == parent.pid and events[0].fflags & select.KQ_NOTE_EXIT,
                               'DESCENDANT_PARENT_EXIT_EVENT_UNKNOWN')
                        report['parentExitEvent'] = {'pid': parent.pid, 'noteExit': True, 'reapedBeforeFirstQuery': parent.returncode is not None}
                        demand(parent.returncode is None, 'DESCENDANT_PARENT_PRE_REAPED')
                        parent_released = True
                options['timeout'] = call_deadline - time.monotonic()
                demand(options['timeout'] > 0, 'DESCENDANT_PROBE_QUERY_DEADLINE')
                return bounded_native(args, **options)

            module.subprocess.run = controlled_exit
            try:
                if cleanup:
                    report['cleanupPhase'] = 'pre-signal-SIGKILL'
                    instance.cleanup_process_context = {'phase': report['cleanupPhase'], 'actor': actor}
                    demand(instance.same_actor(actor) is False, 'CLEANUP_DESCENDANT_NOT_ABSENT')
                else:
                    instance.observe_tree(initial, journal)
            finally:
                module.subprocess.run = bounded_native
            records = getattr(instance, 'process_rechecks', [])
            report['rechecks'] = records
            report['firstObservation'] = records[0]['first'] if records else next(
                row for row in reversed(instance.process_observations) if row['pid'] == child_pid and row['attempt'] == 1)
            report['recheckExercised'] = bool(records)
            if records:
                kind = 'listed-child-absence' if listed else 'registered-cleanup-descendant' if cleanup else 'registered-descendant'
                demand(len(records) == 1 and records[0]['kind'] == kind and records[0]['resolved'], 'DESCENDANT_RECHECK_NOT_RESOLVED')
            if listed:
                report['registeredActorPidsAfter'] = [value['pid'] for value in module.read(instance.journal_path)['actors'].values()]
                demand(report['registeredActorPidsAfter'] == [parent.pid], 'LISTED_CHILD_ADOPTED')
            reap_by_parent()
            final = bounded_native([str(helper), 'process', str(child_pid)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=remaining())
            report['finalObservation'] = instance.record_process_observation(child_pid, final, 3)
            demand(final.returncode == 0 and report['finalObservation']['result'] == {'pid': child_pid, 'status': 'absent'} and
                   report['finalObservation']['native']['killErrno'] == errno.ESRCH, 'DESCENDANT_FINAL_ABSENCE_UNPROVEN')
            last_parent = instance.observe_process(parent.pid, 'native-descendant-parent-final', initial, process_timeout=remaining())
            if parent_exit:
                demand(last_parent == {'pid': parent.pid, 'status': 'absent'} and parent.poll() == 0, 'DESCENDANT_PARENT_NOT_REAPED')
                report['parentFinalObservation'] = instance.process_observations[-1]
                report['parentReturnCode'] = parent.returncode
            else:
                demand(last_parent['status'] == 'running' and all(last_parent[key] == initial[key] for key in module.PROCESS_IDENTITY_FIELDS), 'DESCENDANT_PARENT_CHANGED')
                demand(parent.poll() is None, 'DESCENDANT_PARENT_EXITED_EARLY')
            report['finalParentIdentity'] = last_parent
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
        if not parent.stdin.closed:
            parent.stdin.close()  # EOF releases only this exact fixed parent/child pair.
        parent.wait(timeout=3)
        parent.stdout.close()
    report['scope'] = 'Controlled listed child absence without registration' if listed else 'Controlled registered descendant exit while its parent remains alive'
    return report


def cleanup_worker(control_fd):
    """Leave a fixed detached child under the probe's separate EOF control pipe."""
    app = subprocess.Popen([sys.executable, '-B', str(Path(__file__).resolve()), 'cleanup-held-parent'],
                           stdin=control_fd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
    os.close(control_fd)
    ready = read_message(app.stdout, time.monotonic() + 4)
    os.write(1, (json.dumps({'appPid': app.pid, 'rendererPid': ready['pid']}) + '\n').encode())
    os.read(0, 1)
    os._exit(37)  # Intentionally leave the private app alive; no Popen search/reap.


def cleanup_probe(helper, module, deadline):
    native_run, native_kill = subprocess.run, os.kill
    helper_hash = hashlib.sha256(helper.read_bytes()).hexdigest()
    control_read, control_write = None, None
    worker, queue = None, None
    report = {'status': 'FAIL_NATIVE_OWNED_TREE_CLEANUP', 'keychainAccessed': False,
              'productionCleanupSucceeded': False, 'nativeCalls': [], 'signalLedger': []}
    instance, actors, groups = None, {}, set()
    try:
        demand(time.monotonic() < deadline, 'CLEANUP_PROBE_DEADLINE')
        control_read, control_write = os.pipe()
        worker = subprocess.Popen([sys.executable, '-B', str(Path(__file__).resolve()), 'cleanup-worker', str(control_read)],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                  pass_fds=(control_read,), start_new_session=True)
        os.close(control_read);control_read = None
        ready = read_message(worker.stdout, deadline)
        pids = {worker.pid, ready['appPid'], ready['rendererPid']}
        demand(len(pids) == 3 and all(type(pid) is int and pid > 1 for pid in pids), 'CLEANUP_PROBE_PIDS')

        def remaining():
            left = deadline - time.monotonic()
            demand(left > 0, 'CLEANUP_PROBE_DEADLINE')
            return left

        def execute(args, **options):
            remaining()
            process_call = len(args) == 3 and args[:2] == [str(helper), 'process'] and int(args[2]) in pids
            demand(process_call or args == ['/bin/ps', '-axo', 'pid=,pgid=,uid='], 'CLEANUP_PROBE_FIXED_READ')
            demand(len(report['nativeCalls']) < 128, 'CLEANUP_PROBE_OBSERVATION_LIMIT')
            options['timeout'] = min(options['timeout'], remaining())
            result = native_run(args, **options)
            row = {'operation': 'process' if process_call else 'owned-groups', 'exitCode': result.returncode,
                   'stdoutBytes': len(result.stdout), 'stderrBytes': len(result.stderr),
                   'stdoutSha256': hashlib.sha256(result.stdout).hexdigest(), 'stderrSha256': hashlib.sha256(result.stderr).hexdigest()}
            report['nativeCalls'].append(row)
            if process_call:
                demand(len(result.stdout) <= 4096 and len(result.stderr) <= 2048, 'CLEANUP_PROBE_NATIVE_OUTPUT_LIMIT')
                row.update(pid=int(args[2]), stdout=result.stdout.decode('utf-8'), stderr=result.stderr.decode('ascii'))
            else:
                demand(result.returncode == 0 and 0 < len(result.stdout) < 1024 * 1024, 'CLEANUP_PROBE_GROUP_LIST_UNKNOWN')
                parsed = [tuple(map(int, line.split())) for line in result.stdout.decode('ascii').splitlines()]
                demand(all(len(value) == 3 for value in parsed), 'CLEANUP_PROBE_GROUP_PARSE')
                row.update(completeListingParsed=True, matchingActors=[{'pid': pid, 'pgid': pgid, 'uid': uid}
                    for pid, pgid, uid in parsed if pgid in groups and uid == os.getuid()])
            remaining()
            return result

        module.subprocess.run = execute
        with tempfile.TemporaryDirectory(prefix='process-cleanup-', dir=helper.parent) as temporary:
            instance = module.Lease.__new__(module.Lease)
            instance.run, instance.helper, instance.env = Path(temporary).resolve(), helper, dict(os.environ)
            os.chmod(instance.run, 0o700)
            instance.config = {'uid': os.getuid(), 'helperSha256': helper_hash}
            instance.config_path, instance.journal_path = instance.run / 'config.json', instance.run / 'journal.json'
            instance.active_fault_child, instance.tracking = worker, None
            module.durable(instance.config_path, instance.config);module.private_plist(instance.run / 'config.plist', instance.config)

            def observe(pid, phase):
                return instance.observe_process(pid, phase, actors.get(pid), process_timeout=remaining())

            def core(actor):
                return {key: actor[key] for key in module.PROCESS_IDENTITY_FIELDS}

            def walk():
                found, pending = {}, [(worker.pid, os.getpid())]
                while pending:
                    pid, parent = pending.pop()
                    demand(pid in pids and pid not in found, 'CLEANUP_PROBE_FOREIGN_TREE')
                    current = observe(pid, 'cleanup-probe-register')
                    demand(current['status'] == 'running' and current['ppid'] == parent and current['uid'] == os.getuid(), 'CLEANUP_PROBE_PARENT_CHANGED')
                    found[pid] = current;pending.extend((child, pid) for child in current['children'])
                demand(set(found) == pids, 'CLEANUP_PROBE_TREE_INCOMPLETE')
                return found

            actors = walk();demand(walk() == actors, 'CLEANUP_PROBE_TREE_NOT_STABLE')
            groups = {actor['pgid'] for actor in actors.values()}
            demand(groups == {worker.pid, ready['appPid']}, 'CLEANUP_PROBE_DETACHED_GROUPS_REQUIRED')
            for group in groups:
                demand(actors[group]['pgid'] == group, 'CLEANUP_PROBE_GROUP_LEADER_UNKNOWN')
            journal = {'actors': {str(pid) + ':' + actor['start']: actor for pid, actor in reversed(list(actors.items()))},
                       'ownedGroups': sorted(groups), 'intent': None}
            instance.tracking = journal;module.durable(instance.journal_path, journal)
            report.update(initialActors=list(actors.values()), ownedGroups=sorted(groups), stableWalkCount=2,
                          initialJournalSha256=hashlib.sha256(instance.journal_path.read_bytes()).hexdigest())
            worker.stdin.close();demand(worker.wait(timeout=remaining()) == 37, 'CLEANUP_PROBE_WORKER_EXIT_UNKNOWN')
            gone = observe(worker.pid, 'cleanup-probe-worker-exited')
            demand(gone == {'pid': worker.pid, 'status': 'absent'}, 'CLEANUP_PROBE_WORKER_NOT_ABSENT')
            report['workerExit'] = {'pid': worker.pid, 'returnCode': 37, 'observation': gone, 'control': 'held-Popen-EOF'}
            app = observe(ready['appPid'], 'cleanup-probe-orphan')
            demand(app['status'] == 'running' and app['ppid'] == 1 and all(app[key] == actors[app['pid']][key]
                   for key in ('pid', 'start', 'uid', 'pgid', 'executable')), 'CLEANUP_PROBE_ORPHAN_IDENTITY_CHANGED')
            report['applicationAfterWorkerExit'] = app
            queue = select.kqueue()
            queue.control([select.kevent(ready['rendererPid'], filter=select.KQ_FILTER_PROC,
                flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT, fflags=select.KQ_NOTE_EXIT)], 0, 0)

            def signal_exact(pid, sig):
                remaining();demand(pid in actors and sig in (module.signal.SIGTERM, module.signal.SIGKILL), 'CLEANUP_PROBE_FIXED_SIGNAL')
                previous = instance.process_observations[-1]
                demand(previous['pid'] == pid and previous['phase'] == 'same-actor' and previous['exitCode'] == 0, 'CLEANUP_PROBE_SIGNAL_WITHOUT_OBSERVATION')
                current = observe(pid, 'cleanup-probe-before-signal')
                demand(current['status'] == 'running' and core(current) == core(previous['result']), 'CLEANUP_PROBE_ACTION_IDENTITY_CHANGED')
                original = actors[pid]
                demand(all(current[key] == original[key] for key in ('pid', 'start', 'uid', 'pgid', 'executable')), 'CLEANUP_PROBE_REGISTERED_IDENTITY_CHANGED')
                parent_absence = None
                if current['ppid'] != original['ppid']:
                    demand(current['ppid'] == 1 and original['ppid'] in actors, 'CLEANUP_PROBE_REPARENT_UNKNOWN')
                    parent_absence = observe(original['ppid'], 'cleanup-probe-parent-exited')
                    demand(parent_absence == {'pid': original['ppid'], 'status': 'absent'}, 'CLEANUP_PROBE_PARENT_NOT_ABSENT')
                final = observe(pid, 'cleanup-probe-final-signal')
                demand(final['status'] == 'running' and core(final) == core(current), 'CLEANUP_PROBE_FINAL_SIGNAL_IDENTITY_CHANGED')
                entry = {'actor': core(final), 'signal': sig.name, 'planned': True, 'sent': False,
                         'parentAbsence': parent_absence, 'finalObservationIndex': len(report['nativeCalls']) - 1}
                report['signalLedger'].append(entry);remaining()
                try:
                    native_kill(pid, sig);entry['sent'] = True
                except OSError as error:
                    entry['errorErrno'] = error.errno;raise
                if pid == ready['appPid'] and sig == module.signal.SIGTERM:
                    events = queue.control(None, 1, min(2, remaining()))
                    demand(len(events) == 1 and events[0].ident == ready['rendererPid'] and
                           events[0].fflags & select.KQ_NOTE_EXIT, 'CLEANUP_PROBE_HELD_EXIT_UNKNOWN')
                    child_pid = ready['rendererPid']
                    held = execute([str(helper), 'process', str(child_pid)], stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, timeout=remaining())
                    demand(held.returncode == 1 and not held.stdout and held.stderr.decode('ascii') ==
                        f'KEYCHAIN_PROCESS_OBSERVATION:phase=bsd pid={child_pid} bytes=0 errno=3 expected=136 killResult=0 killErrno=0\n'
                        'KEYCHAIN_FIXTURE:PROCESS_IDENTITY_UNKNOWN:0\n', 'CLEANUP_PROBE_HELD_EXIT_NOT_EXERCISED')
                    report['heldDescendantExit'] = {'pid': child_pid, 'noteExit': True,
                        'reapedBeforeObservation': False, 'observationIndex': len(report['nativeCalls']) - 1}
                    live_parent = observe(pid, 'cleanup-probe-parent-after-term')
                    demand(live_parent['status'] == 'running' and core(live_parent) == core(final), 'CLEANUP_PROBE_PARENT_DID_NOT_SURVIVE_TERM')
                    report['applicationAfterTerm'] = {'identity': live_parent, 'observationIndex': len(report['nativeCalls']) - 1}

            instance.send_owned_signal = signal_exact
            try:
                instance.stop_actors(journal, True)
                report['productionCleanupSucceeded'] = True
            finally:
                report['cleanupProcessDiagnostics'] = instance.cleanup_process_diagnostics()
            report['finalActors'] = [observe(pid, 'cleanup-probe-final') for pid in actors]
            demand(all(value == {'pid': pid, 'status': 'absent'} for pid, value in zip(actors, report['finalActors'])), 'CLEANUP_PROBE_FINAL_ACTOR_UNKNOWN')
            execute(['/bin/ps', '-axo', 'pid=,pgid=,uid='], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=remaining())
            report['finalGroups'] = report['nativeCalls'][-1]
            demand(not report['finalGroups']['matchingActors'], 'CLEANUP_PROBE_FINAL_GROUP_OCCUPIED')
            demand(module.read(instance.journal_path) == journal and hashlib.sha256(helper.read_bytes()).hexdigest() == helper_hash, 'CLEANUP_PROBE_BINDING_CHANGED')
            report['status'] = 'PASS_NATIVE_OWNED_TREE_CLEANUP'
    except Exception as error:
        report['error'] = str(error)[:200]
        if instance is not None:
            report['cleanupProcessDiagnostics'] = instance.cleanup_process_diagnostics()
    finally:
        module.subprocess.run = native_run
        if queue is not None:
            queue.close()
        if control_read is not None:
            os.close(control_read)
        if control_write is not None:
            os.close(control_write)  # Independent bounded fallback, never changes production status.
        fallback = {'method': 'private-EOF-only', 'productionStatusUnchanged': True}
        try:
            fallback_deadline = time.monotonic() + 3
            if worker is not None:
                if not worker.stdin.closed:
                    worker.stdin.close()
                worker.wait(timeout=max(0, fallback_deadline - time.monotonic()));worker.stdout.close()
            fallback['actors'] = []
            for pid in actors:
                left = fallback_deadline - time.monotonic()
                demand(left > 0, 'CLEANUP_PROBE_EOF_OBSERVATION_DEADLINE')
                result = native_run([str(helper), 'process', str(pid)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=left)
                demand(result.returncode == 0 and len(result.stdout) < 4096 and len(result.stderr) < 2048, 'CLEANUP_PROBE_EOF_OBSERVATION_UNKNOWN')
                value = json.loads(result.stdout);fallback['actors'].append(value)
                demand(value == {'pid': pid, 'status': 'absent'}, 'CLEANUP_PROBE_EOF_ACTOR_STILL_PRESENT')
            fallback['status'] = 'EOF_DELIVERED'
        except Exception as error:
            fallback.update(status='UNKNOWN', error=str(error)[:120])
        report['fallback'] = fallback
    return report


def probe(helper):
    demand(sys.platform == 'darwin' and os.getuid() == os.geteuid() > 0, 'NATIVE_ACCOUNT_REQUIRED')
    helper = Path(helper).resolve(strict=True)
    helper_hash = hashlib.sha256(helper.read_bytes()).hexdigest()
    spec = importlib.util.spec_from_file_location('process_probe_lease', HERE / 'mac-keychain-lease.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    lease = module.Lease.__new__(module.Lease)
    lease.helper = helper
    lease.config = {'uid': os.getuid(), 'helperSha256': helper_hash}
    lease.tracking = None
    lease.env = dict(os.environ)
    # Sequential real-process scenarios include fixed TERM grace and
    # final native group checks. Keep one bounded suite deadline; production
    # recheck limits and each child's EOF lifetime are independent and unchanged.
    timing = process_probe_budget()
    deadline = timing['deadline']

    def remaining(cap):
        return process_probe_remaining(timing, cap)

    command = [sys.executable, '-B', str(Path(__file__).resolve()), 'child']
    child = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, start_new_session=True)
    lease.active_fault_child = child
    native_run = subprocess.run
    queue, direct_directory = None, None
    try:
        queue = select.kqueue()
        direct_directory = tempfile.TemporaryDirectory(prefix='process-direct-', dir=helper.parent)
        lease.run = Path(direct_directory.name).resolve();os.chmod(lease.run, 0o700)
        lease.config_path = lease.run / 'config.json'
        module.durable(lease.config_path, lease.config)
        module.private_plist(lease.run / 'config.plist', lease.config)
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
        cleanup_descendants = descendant_probe(helper, module, deadline, cleanup=True)
        listed_child = descendant_probe(helper, module, deadline, listed=True)
        exiting_parent = descendant_probe(helper, module, deadline, parent_exit=True)
        cleanup = cleanup_probe(helper, module, deadline)
        timing['completedMonotonic'] = time.monotonic()
        status = ('PASS_NATIVE_PROCESS_LIFECYCLE' if descendants['status'] == 'PASS_NATIVE_DESCENDANT_RECHECK' and
                  cleanup_descendants['status'] == 'PASS_NATIVE_DESCENDANT_RECHECK' and
                  listed_child['status'] == 'PASS_NATIVE_DESCENDANT_RECHECK' and
                  exiting_parent['status'] == 'PASS_NATIVE_DESCENDANT_RECHECK' and
                  cleanup['status'] == 'PASS_NATIVE_OWNED_TREE_CLEANUP' and timing['completedMonotonic'] < deadline
                  else 'FAIL_NATIVE_PROCESS_LIFECYCLE')
        return {'schemaVersion': 1, 'kind': 'M6_NATIVE_PROCESS_LIFECYCLE_PROBE', 'status': status,
                'directChildStatus': 'PASS_NATIVE_DIRECT_CHILD_LIFECYCLE',
                'timing': timing,
                'platform': sys.platform, 'machine': platform.machine(), 'uid': os.getuid(), 'helperSha256': helper_hash,
                'keychainAccessed': False, 'liveIdentity': actor, 'exitEvent': exit_event,
                'firstObservation': first, 'recheckExercised': bool(rechecks), 'rechecks': rechecks,
                'ownedPolls': polls, 'finalObservation': last, 'registeredDescendant': descendants,
                'registeredCleanupDescendant': cleanup_descendants, 'listedChildAbsence': listed_child,
                'exitingOwnedParent': exiting_parent, 'detachedTreeCleanup': cleanup,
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
        if direct_directory is not None:
            direct_directory.cleanup()


if __name__ == '__main__':
    try:
        if sys.argv[1:] == ['child']:
            os.write(1, b'1')
            os.read(0, 1)
            os._exit(37)
        if sys.argv[1:] == ['descendant-parent']:
            descendant_parent()
            sys.exit(0)
        if sys.argv[1:] == ['cleanup-held-parent']:
            descendant_parent(hold_exited=True)
            sys.exit(0)
        if len(sys.argv) == 3 and sys.argv[1] == 'cleanup-worker' and sys.argv[2].isdigit():
            cleanup_worker(int(sys.argv[2]))
            sys.exit(0)
        demand(len(sys.argv) == 2, 'PROCESS_PROBE_ARGUMENTS')
        print(json.dumps(probe(sys.argv[1]), sort_keys=True))
    except Exception as error:
        print(json.dumps({'status': 'FAIL_NATIVE_PROCESS_LIFECYCLE', 'error': str(error)[:300]}))
        sys.exit(1)
