"""Default-off, fixed K2b barriers. No signals, passwords or Keychain operations."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import time

CASES = {
    'KF01-owner-after-seal': ('sealed.ready.before-worker', ['owner']),
    'KF02-worker-native-ready': ('worker.native-ready.after-actor-journal', ['worker']),
    'KF03-guardian-before-worker': ('sealed.ready.before-worker', ['guardian']),
    'KF04-owner-and-guardian': ('sealed.ready.before-worker', ['guardian', 'owner']),
}
UUID = r'[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}'


def demand(value, code):
    if not value:
        raise RuntimeError(code)


def validate(config, here):
    if 'fault' not in config:
        return None
    fault = config['fault']
    demand(isinstance(fault, dict) and fault.get('caseId') in CASES, 'FIXED_FAULT_CASE_REQUIRED')
    phase, victims = CASES[fault['caseId']]
    demand(fault.get('schemaVersion') == 1 and fault.get('scenario') == 'm6-macos-keychain-recovery-faults-v1', 'FAULT_SCHEMA')
    demand(re.fullmatch(UUID, fault.get('executionId', '')), 'FAULT_UUID')
    for name in ('nonce', 'admissionSha256', 'nodeSha256'):
        demand(re.fullmatch(r'[a-f0-9]{64}', fault.get(name, '')), 'FAULT_HASH_' + name)
    demand(fault.get('checkpoint') == phase and fault.get('victims') == victims, 'FAULT_CASE_CHANGED')
    demand(fault.get('checkpointTimeoutMs') == 30000 and fault.get('expectedOutcome') == 'RESTORATION_VERIFIED', 'FAULT_BUDGET_OR_EXPECTATION')
    demand(fault.get('businessAllowed') is False and fault.get('twoArchitectureK2aVerified') is True and
           fault.get('currentJobK2aVerified') is True, 'FAULT_ADMISSION_REQUIRED')
    target = config['context']['platformKey']
    demand(target in ('darwin-x64', 'darwin-arm64'), 'FAULT_TARGET')
    run = Path(here) / '.runtime/keychain-fault' / target / fault['caseId'] / fault['executionId']
    output = Path(here) / 'evidence/keychain-fault' / target / fault['caseId'] / fault['executionId'] / 'fixture.json'
    demand(str(run) == config['runDirectory'] and str(output) == config['output'], 'FAULT_LAYOUT')
    demand(config['keychainPath'] == str(run / 'private.keychain-db'), 'FAULT_PRIVATE_PATH')
    demand(config.get('label') == 'm6-keychain-' + fault['executionId'], 'FAULT_FIXED_LABEL_REQUIRED')
    return fault


def private_bytes(path, limit=2 * 1024 * 1024):
    path = Path(path)
    info = path.lstat()
    demand(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.getuid() and
           info.st_mode & 0o077 == 0 and 0 < info.st_size <= limit and path.resolve() == path, 'FAULT_PRIVATE_FILE')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as stream:
        opened = os.fstat(stream.fileno())
        demand((opened.st_dev, opened.st_ino) == (info.st_dev, info.st_ino), 'FAULT_FILE_REPLACED')
        data = stream.read(limit + 1)
    demand(0 < len(data) <= limit, 'FAULT_FILE_LIMIT')
    return data


def actor_key(actor):
    return str(actor['pid']) + ':' + actor['start']


def exact(actual, expected):
    demand(actual.get('status') == 'running', 'FAULT_ACTOR_NOT_RUNNING')
    demand(all(actual.get(key) == expected.get(key) for key in ('pid', 'start', 'uid', 'ppid', 'pgid', 'executable')), 'FAULT_ACTOR_CHANGED')


def release_ack(ack, checkpoint, checkpoint_hash):
    demand(set(ack) == {'schemaVersion', 'kind', 'caseId', 'executionId', 'nonce', 'checkpoint', 'sequence',
                        'checkpointSha256', 'journalSha256', 'injectionSha256', 'action'}, 'FAULT_ACK_FIELDS')
    demand(ack['schemaVersion'] == 1 and ack['kind'] == 'M6_KEYCHAIN_FAULT_RELEASE' and
           ack['action'] == 'INJECTION_CONFIRMED', 'FAULT_ACK_KIND')
    for key in ('caseId', 'executionId', 'nonce', 'checkpoint', 'sequence', 'journalSha256'):
        demand(ack[key] == checkpoint[key], 'FAULT_ACK_CHANGED_' + key)
    demand(ack['checkpointSha256'] == checkpoint_hash and re.fullmatch(r'[a-f0-9]{64}', ack['injectionSha256']), 'FAULT_ACK_BINDING')


def pause(lease, phase, journal, durable, worker=None, clock=time.monotonic, wait=time.sleep, read_bytes=private_bytes):
    fault = validate(lease.config, Path(__file__).resolve().parent)
    if fault is None or fault['checkpoint'] != phase:
        return False
    run = lease.run
    demand(not (run / 'fault-checkpoint-ready.json').exists() and not (run / 'fault-release.json').exists(), 'FAULT_CHECKPOINT_REPLAY')
    demand(journal.get('privateIdentity') and 'create' in journal['completed'] and 'select-search' in journal['completed'], 'FAULT_SEALED_LEASE_REQUIRED')
    demand(journal['privateIdentity'].get('path') == lease.config['keychainPath'] and all(
        re.fullmatch(r'[1-9][0-9]*', journal['privateIdentity'].get(key, '')) for key in ('dev', 'ino')), 'FAULT_PRIVATE_IDENTITY_REQUIRED')
    demand(not any(journal.get(key) for key in ('intent', 'workerLaunchPending', 'nativeHelperLaunchPending', 'partitionLaunchPending')), 'FAULT_UNREGISTERED_ACTOR_UNKNOWN')
    actors = {}
    for role in ('owner', 'guardian'):
        actor = lease.helper_call('process', argument=journal[role]['pid'])
        exact(actor, journal[role])
        actors[role] = actor
    descendants = []
    if worker is not None:
        current = lease.helper_call('process', argument=worker['pid'])
        exact(current, journal['actors'][actor_key(current)])
        demand(current['executable'] == lease.config['nodeExecutable'], 'FAULT_WORKER_EXEC_REQUIRED')
        demand(current['uid'] == lease.config['uid'] and current['ppid'] == actors['owner']['pid'], 'FAULT_WORKER_RELATION_CHANGED')
        demand(current['pgid'] == current['pid'] and current['pgid'] in journal['ownedGroups'], 'FAULT_WORKER_GROUP_NOT_JOURNALED')
        actors['worker'] = current
        # Walk the actual current tree twice. No path/name/group based adoption.
        first = None
        for _ in range(2):
            pending, rows = [(pid, current['pid']) for pid in current['children']], {}
            while pending:
                pid, parent = pending.pop()
                demand(type(pid) is int and pid > 1 and pid != current['pid'] and pid not in rows and len(rows) < 128, 'FAULT_WORKER_TREE_LIMIT')
                value = lease.helper_call('process', argument=pid)
                demand(value.get('status') == 'running', 'FAULT_WORKER_TREE_UNKNOWN')
                exact(value, journal['actors'].get(actor_key(value), {}))
                demand(value['pid'] == pid and value['ppid'] == parent and value['uid'] == current['uid'], 'FAULT_WORKER_TREE_RELATION_CHANGED')
                rows[pid] = value
                pending.extend((child, pid) for child in value['children'])
            demand(rows and any(x['ppid'] == current['pid'] for x in rows.values()), 'FAULT_REAL_APPLICATION_REQUIRED')
            if first is not None:
                demand(rows == first, 'FAULT_WORKER_TREE_NOT_STABLE')
            first = rows
            current = lease.helper_call('process', argument=worker['pid'])
            exact(current, actors['worker'])
            demand(sorted(current['children']) == sorted(actors['worker']['children']), 'FAULT_WORKER_TREE_NOT_STABLE')
        descendants = list(first.values())
        # Playwright may launch Electron in its own POSIX session. Prove each
        # live group leader via this exact rooted tree, never adopt by PGID.
        tree = {current['pid']: current, **first}
        groups = {value['pgid'] for value in tree.values()}
        for group in groups:
            leader = tree.get(group)
            demand(leader is not None and leader['pid'] == leader['pgid'], 'FAULT_WORKER_GROUP_LEADER_UNKNOWN')
        for value in tree.values():
            exact(value, journal['actors'].get(actor_key(value), {}))
        demand(not any(journal.get(key) for key in ('intent', 'workerLaunchPending', 'nativeHelperLaunchPending', 'partitionLaunchPending')), 'FAULT_UNREGISTERED_ACTOR_UNKNOWN')
        added = groups - set(journal['ownedGroups'])
        if added:
            journal['ownedGroups'] = [*journal['ownedGroups'], *sorted(added)]
            durable(lease.journal_path, journal)
    demand(('worker' in actors) == ('worker' in fault['victims']), 'FAULT_WORKER_CHECKPOINT_REQUIRED')
    raw = read_bytes(lease.journal_path)
    demand(json.loads(raw) == journal, 'FAULT_JOURNAL_NOT_DURABLE')
    checkpoint = {'schemaVersion': 1, 'kind': 'M6_KEYCHAIN_FAULT_CHECKPOINT', 'context': lease.config['context'],
                  **{key: fault[key] for key in ('caseId', 'executionId', 'nonce', 'checkpoint')},
                  'sequence': 1, 'state': 'PAUSED', 'monotonicDeadlineNs': str(time.monotonic_ns() + 30_000_000_000),
                  'configSha256': lease.config['configSha256ForHooks'],
                  'journalSha256': hashlib.sha256(raw).hexdigest(), 'privateIdentityKnown': True,
                  'actors': actors, 'workerNativeReady': worker is not None, 'workerActors': descendants}
    durable(run / 'fault-checkpoint-ready.json', checkpoint)
    checkpoint_hash = hashlib.sha256(read_bytes(run / 'fault-checkpoint-ready.json')).hexdigest()
    deadline = clock() + 30
    while clock() < deadline:
        # Reap only our existing Popen children while remaining paused. A zombie
        # must not make the controller guess that a PID/path inspection is absent.
        for name in ('guardian_process', 'active_fault_child'):
            child = getattr(lease, name, None)
            if child is not None:
                child.poll()
        # The owner remains paused even if the guardian is killed for KF04.
        if (run / 'fault-release.json').exists():
            ack = json.loads(read_bytes(run / 'fault-release.json'))
            release_ack(ack, checkpoint, checkpoint_hash)
            injection = read_bytes(run / 'fault-injection.json')
            demand(hashlib.sha256(injection).hexdigest() == ack['injectionSha256'], 'FAULT_INJECTION_BYTES_CHANGED')
            rows = json.loads(injection)['injections']
            demand([row['role'] for row in rows] == fault['victims'], 'FAULT_INJECTION_ROLES')
            for row in rows:
                actor = actors[row['role']]
                demand(row['signal'] == 'SIGKILL' and row['sent'] is True and row['actor'] == actor, 'FAULT_INJECTION_IDENTITY')
                observed = lease.helper_call('process', argument=actor['pid'])
                demand(observed.get('status') == 'absent' or observed.get('status') == 'running' and observed['start'] != actor['start'], 'FAULT_VICTIM_NOT_STOPPED')
            durable(run / 'fault-release-consumed.json', {'checkpointSha256': checkpoint_hash, 'injectionSha256': ack['injectionSha256']})
            if fault['caseId'] == 'KF03-guardian-before-worker':
                lease.require_guardian()
            # An injected path never proceeds into normal or business qualification.
            raise RuntimeError('FAULT_INJECTION_CONFIRMED_' + fault['caseId'])
        wait(min(0.05, max(0, deadline - clock())))
    raise RuntimeError('FAULT_CHECKPOINT_TIMEOUT')
