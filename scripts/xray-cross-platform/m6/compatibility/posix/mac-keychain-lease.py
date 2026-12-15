"""Owns the disposable native fixture; independent guardian restores after owner death.

All business commands are fixed below. No general shell runner or login-item editor.
"""
import base64
import copy
import errno
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import re
import signal
import stat
import struct
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
_identity_spec = importlib.util.spec_from_file_location('mac_python_identity', HERE / 'mac-python-identity.py')
PYTHON_IDENTITY = importlib.util.module_from_spec(_identity_spec); _identity_spec.loader.exec_module(PYTHON_IDENTITY)
_fault_spec = importlib.util.spec_from_file_location('keychain_fault_checkpoint', HERE / 'keychain-fault-checkpoint.py')
FAULT_CHECKPOINT = importlib.util.module_from_spec(_fault_spec); _fault_spec.loader.exec_module(FAULT_CHECKPOINT)
SCENARIO = 'm6-macos-preprovisioned-private-keychain-v1'
RESTORE_LOCK_WAIT_SECONDS = 10
PYTHON_BARRIER_SECONDS = 5
PROCESS_IDENTITY_FIELDS = ('pid', 'start', 'uid', 'ppid', 'pgid', 'executable')
DESCENDANT_RECHECK_SECONDS = 5.0
DESCENDANT_RECHECK_ATTEMPTS = 50


def demand(value, code):
    if not value:
        raise RuntimeError(code)


def acquire_restore_lock(fd, deadline, locking, clock=time.monotonic, pause=time.sleep):
    """An absolute deadline, including EINTR; never enter a blocking flock."""
    while True:
        remaining = deadline - clock()
        demand(remaining > 0, 'FAIL_CLEANUP_UNKNOWN_RESTORE_LOCK_TIMEOUT')
        try:
            locking.flock(fd, locking.LOCK_EX | locking.LOCK_NB)
            return
        except OSError as error:
            if error.errno not in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EACCES, errno.EINTR):
                raise
        remaining = deadline - clock()
        demand(remaining > 0, 'FAIL_CLEANUP_UNKNOWN_RESTORE_LOCK_TIMEOUT')
        pause(min(0.05, remaining))


def read(path):
    data = Path(path).read_bytes()
    demand(len(data) < 8 * 1024 * 1024, 'JSON_LIMIT')
    return json.loads(data)


def durable(path, value):
    path = Path(path)
    temp = path.with_name(path.name + '.next-' + str(os.getpid()))
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(json.dumps(value, sort_keys=True, separators=(',', ':')).encode() + b'\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if temp.exists():
            temp.unlink()


def private_plist(path, value):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'wb') as stream:
        plistlib.dump(value, stream, fmt=plistlib.FMT_XML, sort_keys=True)
        stream.flush()
        os.fsync(stream.fileno())


def creation_marker_bytes(path):
    """Bounded, non-following read of a private, singly linked durable record."""
    before = path.lstat()
    demand(stat.S_ISREG(before.st_mode) and before.st_uid == os.getuid() and before.st_nlink == 1 and
           stat.S_IMODE(before.st_mode) == 0o600 and 0 < before.st_size < 16384, 'CREATION_MARKER_PRIVATE_FILE')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as stream:
        opened = os.fstat(stream.fileno())
        demand((before.st_dev, before.st_ino, before.st_uid, before.st_mode, before.st_nlink, before.st_size) ==
               (opened.st_dev, opened.st_ino, opened.st_uid, opened.st_mode, opened.st_nlink, opened.st_size),
               'CREATION_MARKER_CHANGED')
        data = stream.read(16384)
        demand(len(data) == opened.st_size, 'CREATION_MARKER_SIZE_CHANGED')
    return data


def read_creation_marker(path):
    value = plistlib.loads(creation_marker_bytes(path))
    demand(type(value) is dict, 'CREATION_MARKER_DICTIONARY')
    return value


TRANSITION_OPERATIONS = ('create-item', 'set-settings', 'partition')


def transition_name(step, complete=False):
    demand(type(step) is int and 1 <= step <= 3, 'TRANSITION_STEP')
    return 'keychain-%02d-%s-%s.plist' % (step, TRANSITION_OPERATIONS[step - 1], 'complete' if complete else 'intent')


def marker_hash(path):
    return hashlib.sha256(creation_marker_bytes(path)).hexdigest()


def transition_binding(config, kind):
    return {'schemaVersion': 1, 'kind': kind, 'keychainPath': config['keychainPath'], 'uid': config['uid'],
            'configSha256': config['configSha256ForHooks'], 'helperSha256': config['helperSha256']}


def validate_item_proof(item, config):
    fields = {'service', 'account', 'label', 'itemCount', 'legacyItemCount', 'persistentReferenceSha256', 'acl'}
    demand(type(item) is dict and set(item) == fields and item['service'] == 'MultiZen Safe Storage' and
           item['account'] == 'MultiZen Key' and item['label'] == config['label'] and
           type(item['itemCount']) is int and item['itemCount'] == 1 and
           type(item['legacyItemCount']) is int and item['legacyItemCount'] == 0 and
           type(item['persistentReferenceSha256']) is str and re.fullmatch('[a-f0-9]{64}', item['persistentReferenceSha256']) and
           type(item['acl']) is dict, 'TRANSITION_ITEM_PROOF_INVALID')


def item_proof_from_audit(audit, config):
    item = {key: audit[key] for key in ('service', 'account', 'label', 'itemCount', 'legacyItemCount', 'persistentReferenceSha256', 'acl')}
    validate_item_proof(item, config)
    return item


def validate_partition_continuity(before, after, expected):
    demand(type(expected) is list and len(expected) == len(set(expected)) == 3 and
           all(type(value) is str and re.fullmatch('cdhash:[a-f0-9]{40}', value) for value in expected), 'TRANSITION_THREE_PARTITIONS')
    demand({k: v for k, v in before.items() if k != 'acl'} == {k: v for k, v in after.items() if k != 'acl'}, 'TRANSITION_ITEM_IDENTITY_CHANGED')
    old, new = before['acl'], after['acl']
    demand(new.get('owner') == old.get('owner') and old.get('owner', {}).get('delegate') is False, 'PARTITION_OWNER_OR_SHAPE_CHANGED')
    decrypts = []
    for acl in (old, new):
        demand(type(acl.get('entries')) is list and 2 <= len(acl['entries']) <= 3, 'PARTITION_OWNER_OR_SHAPE_CHANGED')
        decrypt, partition, integrity = [], [], []
        for entry in acl['entries']:
            demand(entry.get('delegate') is False, 'PARTITION_DELEGATE_CHANGED')
            rights = entry.get('authorizations')
            if rights == ['DECRYPT']:
                decrypt.append(entry)
            elif rights == ['PARTITION_ID']:
                partition.append(entry)
                subject = entry.get('subject', {})
                payload = subject.get('payload', {})
                demand(subject.get('kind') == 'PARTITION' and set(payload) == {'Partitions'} and
                       type(payload['Partitions']) is list and sorted(payload['Partitions']) == sorted(expected), 'PARTITION_VALUE_CHANGED')
            else:
                demand(rights == ['INTEGRITY'] and entry.get('subject', {}).get('kind') == 'INTEGRITY', 'PARTITION_UNKNOWN_RIGHT')
                integrity.append(entry)
        demand(len(decrypt) == len(partition) == 1 and len(integrity) <= 1, 'PARTITION_EXACT_ENTRIES')
        decrypts.append(decrypt[0])
    demand(decrypts[0] == decrypts[1], 'PARTITION_DECRYPT_CHANGED')


def partition_metadata(item):
    """Bounded identity-only diagnostic: no item content or command output."""
    entries = item.get('acl', {}).get('entries', [])
    return {'entryCount': len(entries), 'decryptEntries': sum(e.get('authorizations') == ['DECRYPT'] for e in entries),
            'partitionEntries': sum(e.get('authorizations') == ['PARTITION_ID'] for e in entries)}


def transition_chain(config, run, initial_identity):
    previous = {**initial_identity, 'mode': 0o600}
    current, item, count, ended = initial_identity, None, 0, False
    identities = [previous]
    parent = run / 'created-keychain.plist'
    for step, operation in enumerate(TRANSITION_OPERATIONS, 1):
        start_path, finish_path = run / transition_name(step), run / transition_name(step, True)
        has_start, has_finish = os.path.lexists(start_path), os.path.lexists(finish_path)
        if not has_start and not has_finish:
            ended = True
            continue
        demand(not ended and has_start and has_finish, 'PRIVATE_TRANSITION_DURABILITY_GAP_UNKNOWN')
        start, finish = read_creation_marker(start_path), read_creation_marker(finish_path)
        parent_hash = marker_hash(parent)
        for value, kind in ((start, 'M6_PRIVATE_KEYCHAIN_TRANSITION_INTENT'), (finish, 'M6_PRIVATE_KEYCHAIN_TRANSITION_COMPLETE')):
            expected = {**transition_binding(config, kind), 'step': step, 'operation': operation,
                        'previousRecordSha256': parent_hash, 'previousIdentity': previous}
            demand(all(type(value.get(k)) is type(v) and value[k] == v for k, v in expected.items()), 'TRANSITION_CHAIN_CHANGED')
        demand(finish.get('intentSha256') == marker_hash(start_path) and finish.get('apiSucceeded') is True and
               finish.get('semanticChecksPassed') is True, 'TRANSITION_COMPLETION_UNVERIFIED')
        after = finish.get('identity')
        demand(type(after) is dict and set(after) == set(previous) and all(after[k] == previous[k] for k in ('path', 'apiPath', 'dev', 'uid')) and
               type(after['mode']) is int and after['mode'] == 0o600 and type(after['nlink']) is int and after['nlink'] == 1 and
               type(after['ino']) is str and re.fullmatch(r'0|[1-9][0-9]*', after['ino']), 'TRANSITION_NEW_FILE_IDENTITY')
        demand(finish.get('previousFileState') == ('same-inode' if previous['ino'] == after['ino'] else 'unlinked'), 'TRANSITION_OLD_FILE_STATE')
        observed = finish.get('itemAfter')
        validate_item_proof(observed, config)
        if step == 1:
            demand(observed['acl'] == start.get('expectedAcl'), 'CREATED_ITEM_ACL_CHANGED')
            entries = observed['acl'].get('entries', [])
            partitions = [row.get('subject', {}).get('payload', {}).get('Partitions') for row in entries
                          if row.get('authorizations') == ['PARTITION_ID']]
            demand(len(entries) == 2 and len(partitions) == 1, 'CREATED_EXACT_PARTITION_ENTRY_REQUIRED')
            validate_partition_continuity(observed, observed, partitions[0])
        else:
            demand(start.get('itemBefore') == item and observed['persistentReferenceSha256'] == item['persistentReferenceSha256'], 'TRANSITION_ITEM_IDENTITY_CHANGED')
            if step == 2:
                demand(observed == item and finish.get('settingsAfter') == {'noTimeout': True, 'lockOnSleep': False}, 'SETTINGS_CHANGED_ITEM_OR_TIMEOUT')
            else:
                validate_partition_continuity(item, observed, start.get('expectedPartitions'))
        previous = current = after
        identities.append(after)
        item, count, parent = observed, step, finish_path
    return {'identity': current, 'item': item, 'count': count, 'record': parent, 'identities': identities}


def write_transition_marker(path, value):
    data = plistlib.dumps(value, fmt=plistlib.FMT_XML, sort_keys=True)
    demand(0 < len(data) < 16384, 'TRANSITION_MARKER_LIMIT')
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'wb') as stream:
        info = os.fstat(stream.fileno())
        demand(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1 and
               stat.S_IMODE(info.st_mode) == 0o600, 'TRANSITION_MARKER_PRIVATE_FILE')
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    directory = os.open(path.parent, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def creation_record(config, run, journal_identity=None, allow_journal_ancestor=False):
    """No ownership inference from a directory, intent, or file existence alone."""
    intent_path, created_path = run / 'keychain-create-intent.plist', run / 'created-keychain.plist'
    intent_exists, created_exists = os.path.lexists(intent_path), os.path.lexists(created_path)
    if not intent_exists and not created_exists:
        return None
    demand(intent_exists and created_exists, 'PRIVATE_CREATE_DURABILITY_GAP_UNKNOWN')
    expected = {'schemaVersion': 1, 'keychainPath': config['keychainPath'], 'uid': config['uid'],
                'configSha256': config['configSha256ForHooks'], 'helperSha256': config['helperSha256']}
    for key in ('configSha256', 'helperSha256'):
        demand(type(expected[key]) is str and re.fullmatch('[a-f0-9]{64}', expected[key]), 'CREATION_BINDING_HASH')
    intent, created = read_creation_marker(intent_path), read_creation_marker(created_path)
    for value, kind in ((intent, 'M6_PRIVATE_KEYCHAIN_CREATE_INTENT'), (created, 'M6_PRIVATE_KEYCHAIN_CREATED_IDENTITY')):
        demand(all(type(value.get(k)) is type(v) and value[k] == v for k, v in expected.items()) and
               value.get('kind') == kind, 'CREATION_MARKER_BINDING_CHANGED')
    demand(created.get('apiReturnedSuccess') is True, 'CREATION_API_SUCCESS_REQUIRED')
    identity = created.get('identity')
    demand(type(identity) is dict and set(identity) == {'path', 'apiPath', 'dev', 'ino', 'uid', 'nlink', 'mode'},
           'CREATION_IDENTITY_FIELDS')
    demand(identity['path'] == identity['apiPath'] == config['keychainPath'] and type(identity['uid']) is int and
           identity['uid'] == config['uid'] and type(identity['nlink']) is int and identity['nlink'] == 1 and
           type(identity['mode']) is int and 0 <= identity['mode'] <= 0o7777 and
           all(type(identity[k]) is str and re.fullmatch(r'0|[1-9][0-9]*', identity[k]) for k in ('dev', 'ino')),
           'CREATION_IDENTITY_INVALID')
    chain = transition_chain(config, run, identity)
    identity = chain['identity']
    if journal_identity is not None:
        choices = chain['identities'] if allow_journal_ancestor else [identity]
        demand(any(all(journal_identity.get(k) == candidate[k] for k in ('path', 'apiPath', 'dev', 'ino', 'uid')) for candidate in choices) and
               journal_identity.get('mode') == 0o600, 'CREATION_JOURNAL_IDENTITY_CHANGED')
    return identity


def verify_created_file(private, identity, uid):
    demand(identity is not None, 'PRIVATE_DELETE_IDENTITY_UNKNOWN')
    info = private.lstat()
    demand(stat.S_ISREG(info.st_mode) and not private.is_symlink() and private.resolve() == private and
           str(info.st_dev) == identity['dev'] and str(info.st_ino) == identity['ino'] and
           info.st_uid == identity['uid'] == uid and info.st_nlink == identity['nlink'] == 1,
           'PRIVATE_DELETE_IDENTITY_UNKNOWN')
    demand(stat.S_IMODE(info.st_mode) in (identity['mode'], 0o600), 'PRIVATE_CREATED_MODE_DRIFT')
    return info


def stat_identity(path, info):
    demand(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == 0o600,
           'TRANSITION_NEW_FILE_PERMISSIONS')
    return {'path': str(path), 'apiPath': str(path), 'dev': str(info.st_dev), 'ino': str(info.st_ino),
            'uid': info.st_uid, 'mode': stat.S_IMODE(info.st_mode), 'nlink': info.st_nlink}


def verify_transition_predecessor(info, identity, links=1):
    demand(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == links and
           info.st_uid == identity['uid'] and str(info.st_dev) == identity['dev'] and str(info.st_ino) == identity['ino'],
           'TRANSITION_OLD_FD_CHANGED')


def transition_file_state(previous, old_fd_stat, successor):
    demand(all(successor[k] == previous[k] for k in ('path', 'apiPath', 'dev', 'uid')) and
           successor['mode'] == 0o600 and successor['nlink'] == 1, 'TRANSITION_FILE_BINDING_CHANGED')
    same = successor['ino'] == previous['ino']
    verify_transition_predecessor(old_fd_stat, previous, 1 if same else 0)
    return 'same-inode' if same else 'unlinked'


def verify_creation_permissions(permissions, identity):
    expected = {k: 0o600 if k == 'mode' else v for k, v in identity.items() if k != 'nlink'}
    demand(permissions.get('status') == 'PASS_EXACT_CREATED_KEYCHAIN_PERMISSIONS' and
           permissions.get('createdIdentity') == identity and permissions.get('observedMode') == identity['mode'] and
           permissions.get('securedMode') == 0o600 and permissions.get('keychain') == expected,
           'CREATION_PERMISSIONS_PROOF_CHANGED')


def state_paths(snapshot):
    return {k: [x['path'] for x in v] if isinstance(v, list) else v['path'] for k, v in snapshot.items()}


def owned_transition(original, current, private, allowed):
    """Detect external drift; this is NOT an atomic OS compare-and-swap."""
    for name in ('dynamic', 'common', 'system'):
        demand(current[name] == original[name], 'UNOWNED_DOMAIN_CHANGED')
    old_ids = {x['path']: x for key, rows in original.items() for x in (rows if isinstance(rows, list) else [rows])}
    for rows in current.values():
        for item in rows if isinstance(rows, list) else [rows]:
            if item['path'] != private:
                demand(item == old_ids.get(item['path']), 'UNOWNED_KEYCHAIN_IDENTITY_CHANGED')
    demand(state_paths(current) in allowed, 'UNOWNED_ACCOUNT_SETTINGS_CHANGED')


class Lease:
    def __init__(self, config_path):
        self.config_path = Path(config_path).resolve()
        self.config = read(self.config_path)
        body = {k: v for k, v in self.config.items() if k != 'configSha256ForHooks'}
        demand(hashlib.sha256(json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()).hexdigest() ==
               self.config.get('configSha256ForHooks'), 'NORMALIZED_CONFIG_CHANGED')
        FAULT_CHECKPOINT.validate(self.config, HERE)
        demand(plistlib.loads((self.config_path.parent / 'config.plist').read_bytes()) == self.config, 'CONFIG_REPRESENTATION_CHANGED')
        self.run = Path(self.config['runDirectory'])
        demand(self.config_path == self.run / 'config.json', 'CONFIG_LOCATION')
        demand(self.run.resolve() == self.run, 'RUN_ALIAS')
        info = self.run.lstat()
        demand(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and info.st_mode & 0o077 == 0, 'RUN_OWNERSHIP')
        demand(sys.platform == 'darwin' and os.getuid() != 0 and os.geteuid() == os.getuid() == self.config['uid'], 'NATIVE_ACCOUNT_REQUIRED')
        self.helper = self.run / 'mac-keychain-fixture'
        demand(hashlib.sha256(self.helper.read_bytes()).hexdigest() == self.config['helperSha256'], 'HELPER_CHANGED')
        self.journal_path = self.run / 'journal.json'
        self.tracking = None
        self.last_observation = None
        self.native_failure = None
        self.native_settings_observation = None
        self.process_observations = []
        self.process_rechecks = []
        self.owned_popen_polls = []
        self.contract_failure = None
        self.failed_probe = None
        self.partition_observation = None
        self.guardian_required = False
        self.restoring = False
        self.env = {k: v for k, v in os.environ.items() if not any(x in k.upper() for x in ('TOKEN', 'SECRET', 'PASSWORD')) and
                    not k.startswith(('GIT_', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'MULTIZEN_XRAY_PREPARED_DIRECTORY'))}
        self.env['M6_KEYCHAIN_FIXTURE_CONFIG'] = str(self.config_path)
        self.verify_python_binding()
        demand(os.path.realpath(sys.executable) == self.config['pythonExecutable'], 'LEASE_PYTHON_LAUNCHER_CHANGED')
        self.python_actor = self.observe_process(os.getpid(), 'lease-owner')
        self.require_python_actor(self.python_actor, 'LEASE_PYTHON_IDENTITY', pid=os.getpid(), parent=os.getppid())

    def verify_python_binding(self):
        return PYTHON_IDENTITY.verify_binding(self.config['pythonIdentity'], self.config['pythonExecutable'],
                                              self.config['helperSha256'], self.config['uid'])

    def require_python_actor(self, actor, code, pid, parent, group=None):
        PYTHON_IDENTITY.actor_identity(actor)
        demand(actor['pid'] == pid and actor['ppid'] == parent and actor['uid'] == self.config['uid'], code)
        demand(actor['executable'] == self.config['pythonIdentity']['runtime']['path'], code + '_EXECUTABLE')
        if group is not None:
            demand(actor['pgid'] == group, code + '_PRIVATE_GROUP')
        return actor

    def python_barrier(self, pid, code):
        """Only the proven entry -> actual-image transition, within one deadline."""
        deadline = time.monotonic() + PYTHON_BARRIER_SECONDS
        actual = self.verify_python_binding()
        first = None
        runtime_seen = False
        while True:
            remaining = deadline - time.monotonic()
            demand(remaining > 0, code + '_DEADLINE_UNKNOWN')
            actor = self.observe_process(pid, 'barrier-' + code, process_timeout=min(2, remaining))
            demand(time.monotonic() < deadline, code + '_DEADLINE_UNKNOWN')
            PYTHON_IDENTITY.actor_identity(actor)
            demand(actor['pid'] == pid and actor['ppid'] == os.getpid() and actor['uid'] == self.config['uid'] and actor['pgid'] == pid, code + '_IDENTITY')
            identity = tuple(actor[key] for key in ('pid', 'start', 'uid', 'ppid', 'pgid'))
            if first is None:
                first = identity
            demand(identity == first, code + '_IDENTITY_CHANGED')
            if actor['executable'] == actual:
                if runtime_seen:
                    self.verify_python_binding()
                    demand(time.monotonic() < deadline, code + '_DEADLINE_UNKNOWN')
                    return actor
                runtime_seen = True
            else:
                demand(not runtime_seen and actor['executable'] == self.config['pythonExecutable'], code + '_EXECUTABLE')
            time.sleep(min(0.02, max(0, deadline - time.monotonic())))

    def poll_owned_children(self):
        """Only Popen handles created by this lease; poll is nonblocking and never signals."""
        rows = []
        for name in ('guardian_process', 'active_fault_child', 'active_native_child'):
            child = getattr(self, name, None)
            if child is None:
                continue
            row = {'slot': name, 'pid': child.pid}
            try:
                row['returnCode'] = child.poll()
            except OSError as error:
                row['errorErrno'] = error.errno
                rows.append(row)
                self.owned_popen_polls = rows
                raise RuntimeError('OWNED_POPEN_POLL_UNKNOWN') from error
            rows.append(row)
        self.owned_popen_polls = rows
        return rows

    def observe_process(self, pid, phase, expected=None, process_timeout=None, parent_chain=None):
        previous = getattr(self, 'process_query', None)
        self.process_query = {'pid': pid, 'phase': phase}
        if expected is not None:
            self.process_query['expected'] = {key: expected[key] for key in
                ('pid', 'start', 'uid', 'ppid', 'pgid', 'executable') if key in expected}
        if parent_chain is not None:
            self.process_query['parentChain'] = copy.deepcopy(parent_chain)
        try:
            options = {'argument': pid}
            if process_timeout is not None:
                options['process_timeout'] = process_timeout
            return self.helper_call('process', **options)
        finally:
            self.process_query = previous

    def record_process_observation(self, pid, value, attempt):
        demand(len(value.stdout) < 1024 * 1024 and len(value.stderr) < 32768, 'HELPER_OUTPUT_LIMIT')
        observation = {**(getattr(self, 'process_query', None) or {'pid': pid, 'phase': 'direct'}),
                       'attempt': attempt, 'exitCode': value.returncode,
                       'stdoutBytes': len(value.stdout), 'stderrBytes': len(value.stderr),
                       'stdoutSha256': hashlib.sha256(value.stdout).hexdigest(), 'stderrSha256': hashlib.sha256(value.stderr).hexdigest(),
                       'ownedPopenPolls': copy.deepcopy(getattr(self, 'owned_popen_polls', []))}
        text = value.stderr.decode('ascii', errors='replace')
        pattern = r'KEYCHAIN_PROCESS_OBSERVATION:phase=(bsd|path|children) pid=([0-9]+) bytes=(-?[0-9]+) errno=([0-9]+) expected=([0-9]+) killResult=(-?[0-9]+) killErrno=([0-9]+)'
        rows = [re.fullmatch(pattern, line) for line in text.splitlines()]
        rows = [match for match in rows if match is not None]
        if len(rows) == 1 and len(text) < 2048:
            phase, *numbers = rows[0].groups()
            observation['native'] = {'phase': phase, **dict(zip(
                ('pid', 'bytes', 'errno', 'expected', 'killResult', 'killErrno'), map(int, numbers)))}
        error = re.fullmatch(r'KEYCHAIN_FIXTURE:(PROCESS_IDENTITY_UNKNOWN|PROCESS_PATH|PROCESS_CHILD_LIMIT):0', text.splitlines()[-1] if text else '')
        if error is not None:
            observation['errorLabel'] = error.group(1)
        if value.returncode == 0:
            result = json.loads(value.stdout)
            observation['result'] = {key: result[key] for key in
                ('status', 'pid', 'start', 'uid', 'ppid', 'pgid', 'executable') if key in result}
        self.process_observations = (getattr(self, 'process_observations', []) + [observation])[-8:]
        return observation

    def recheck_registered_descendant(self, args, pid, deadline, first, observation):
        """Recheck registered descendants or prove absence of a parent's listed PID."""
        native, expected = observation.get('native', {}), observation.get('expected', {})
        chain = observation.get('parentChain')
        listed = observation.get('phase') == 'observe-tree' and chain and 'expected' not in observation
        cleanup_context = copy.deepcopy(getattr(self, 'cleanup_process_context', {}))
        cleanup = (observation.get('phase') == 'same-actor' and cleanup_context.get('phase') in
                   ('pre-signal-SIGTERM', 'post-signal-SIGTERM-wait', 'pre-signal-SIGKILL',
                    'post-signal-SIGKILL-wait', 'final-stop-verification') and expected and
                   all(cleanup_context.get('actor', {}).get(key) == expected.get(key) for key in PROCESS_IDENTITY_FIELDS))
        if not ((observation.get('phase') == 'observe-tree' and chain or cleanup) and first.returncode == 1 and not first.stdout and
                native == {'phase': 'bsd', 'pid': pid, 'bytes': 0, 'errno': errno.ESRCH, 'expected': 136,
                           'killResult': 0, 'killErrno': 0} and
                first.stderr.decode('ascii', errors='replace').splitlines() == [
                    f'KEYCHAIN_PROCESS_OBSERVATION:phase=bsd pid={pid} bytes=0 errno=3 expected=136 killResult=0 killErrno=0',
                    'KEYCHAIN_FIXTURE:PROCESS_IDENTITY_UNKNOWN:0']):
            return first
        if cleanup:
            # Cleanup walks the already durable actors, after the original
            # worker or application may have exited. Only a recorded parent
            # edge can authorize these read-only retries; no new PID is adopted.
            try:
                parents = [value for value in read(self.journal_path)['actors'].values()
                           if value.get('pid') == expected.get('ppid')]
                if len(parents) != 1:
                    return first
                chain = [copy.deepcopy(parents[0])]
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                return first
        started = time.monotonic()
        retry_deadline = min(deadline, started + DESCENDANT_RECHECK_SECONDS)
        held = {name: (getattr(self, name, None), getattr(getattr(self, name, None), 'pid', None))
                for name in ('guardian_process', 'active_fault_child', 'active_native_child')}
        record = {'kind': 'listed-child-absence' if listed else 'registered-cleanup-descendant' if cleanup else 'registered-descendant',
                  'first': observation, 'resolved': False,
                  'startedMonotonic': started, 'originalDeadline': deadline, 'deadline': retry_deadline}
        self.process_rechecks = (getattr(self, 'process_rechecks', []) + [record])[-8:]

        def remaining():
            left = retry_deadline - time.monotonic()
            demand(left > 0, 'DESCENDANT_RECHECK_DEADLINE_UNKNOWN')
            return left

        def core(actor):
            PYTHON_IDENTITY.actor_identity({'status': 'running', **actor})
            demand(all(key in actor for key in PROCESS_IDENTITY_FIELDS), 'DESCENDANT_IDENTITY_INCOMPLETE')
            demand(actor['pid'] > 1 and actor['pgid'] > 1 and actor['uid'] > 0 and
                   actor['executable'].startswith('/') and '..' not in actor['executable'].split('/'), 'DESCENDANT_IDENTITY_INCOMPLETE')
            return {key: actor[key] for key in PROCESS_IDENTITY_FIELDS}

        def binding():
            remaining()
            for name, (handle, held_pid) in held.items():
                demand(getattr(self, name, None) is handle and (handle is None or handle.pid == held_pid),
                       'DESCENDANT_OWNED_HANDLE_CHANGED')
            demand(args == [str(self.helper), 'process', str(pid)], 'DESCENDANT_FIXED_HELPER_REQUIRED')
            demand(hashlib.sha256(self.helper.read_bytes()).hexdigest() == self.config['helperSha256'], 'HELPER_CHANGED')
            demand(read(self.config_path) == self.config and plistlib.loads((self.run / 'config.plist').read_bytes()) == self.config, 'CONFIG_CHANGED')
            journal = read(self.journal_path)
            if cleanup:
                demand(getattr(self, 'cleanup_process_context', {}) == cleanup_context, 'DESCENDANT_CLEANUP_CONTEXT_CHANGED')
                demand(expected.get('pgid') in journal.get('ownedGroups', []), 'DESCENDANT_CLEANUP_GROUP_NOT_REGISTERED')
            for state in (journal, self.tracking or {}):
                demand(not any(state.get(key) for key in ('intent', 'workerLaunchPending', 'nativeHelperLaunchPending', 'partitionLaunchPending')),
                       'DESCENDANT_UNREGISTERED_INTENT')
            demand(0 < len(chain) <= 128, 'DESCENDANT_PARENT_CHAIN_LIMIT')
            seen = set()
            for actor in [*chain, *([] if listed else [expected])]:
                identity = core(actor)
                demand(identity['pid'] not in seen and identity['uid'] == self.config['uid'], 'DESCENDANT_PARENT_CHAIN_CHANGED')
                seen.add(identity['pid'])
                matches = [value for value in journal['actors'].values() if value.get('pid') == identity['pid']]
                demand(len(matches) == 1 and core(matches[0]) == identity, 'DESCENDANT_DURABLE_IDENTITY_CHANGED')
                demand(journal['actors'].get(str(identity['pid']) + ':' + identity['start']) == matches[0], 'DESCENDANT_REGISTRATION_KEY_CHANGED')
            for parent, child in zip(chain, [*chain[1:], *([] if listed else [expected])]):
                demand(isinstance(parent.get('children'), list) and all(type(value) is int and value > 1 for value in parent['children']) and
                       len(parent['children']) == len(set(parent['children'])) and
                       child['ppid'] == parent['pid'] and parent['children'].count(child['pid']) == 1, 'DESCENDANT_PARENT_EDGE_CHANGED')
            if listed:
                # A new PID has no identity to adopt or signal. Only a fresh
                # native absence can resolve this discovery race. Its entire
                # parent chain must already have durable identities.
                demand(type(pid) is int and pid > 1 and pid not in seen, 'LISTED_CHILD_PID_CHANGED')
                children = chain[-1].get('children')
                demand(isinstance(children, list) and len(children) <= 128 and
                       all(type(value) is int and value > 1 for value in children) and
                       len(children) == len(set(children)) and children.count(pid) == 1, 'LISTED_CHILD_EDGE_MISSING')
                for state in (journal, self.tracking or {}):
                    demand(not any(actor.get('pid') == pid for actor in state.get('actors', {}).values()),
                           'LISTED_CHILD_ALREADY_REGISTERED')
            remaining()

        def query(actor, label, attempt):
            binding()
            # Nested parent/child reads must reap only our already held Popen
            # handles too. Otherwise an exiting owned parent can stay waitable
            # throughout every native retry. Poll never proves absence: the
            # unchanged helper must still provide exact fresh ESRCH evidence.
            self.poll_owned_children()
            binding()
            before = time.monotonic()
            result = subprocess.run([str(self.helper), 'process', str(actor['pid'])], input=None,
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=self.env, timeout=remaining())
            # Keep each full parent snapshot and its own PID/phase diagnostics.
            previous = self.process_query
            listed_target = listed and actor['pid'] == pid
            self.process_query = {'pid': actor['pid'], 'phase': label,
                                  **({} if listed_target else {'expected': core(actor)})}
            try:
                row = self.record_process_observation(actor['pid'], result, attempt)
            finally:
                self.process_query = previous
            record[label] = row
            record.setdefault('observations', []).append(row)
            row.update(startedMonotonic=before, completedMonotonic=time.monotonic())
            remaining()
            if result.returncode != 0:
                transient = result.returncode == 1 and not result.stdout and row.get('native') == {
                    'phase': 'bsd', 'pid': actor['pid'], 'bytes': 0, 'errno': errno.ESRCH,
                    'expected': 136, 'killResult': 0, 'killErrno': 0} and result.stderr.decode('ascii', errors='replace').splitlines() == [
                        f'KEYCHAIN_PROCESS_OBSERVATION:phase=bsd pid={actor["pid"]} bytes=0 errno=3 expected=136 killResult=0 killErrno=0',
                        'KEYCHAIN_FIXTURE:PROCESS_IDENTITY_UNKNOWN:0']
                if transient:
                    value = {'status': 'unknown', 'pid': actor['pid']}
                    return result, value, row
                demand(False, 'DESCENDANT_RECHECK_NATIVE_UNKNOWN')
            value = json.loads(result.stdout)
            if value.get('status') == 'running':
                demand(not listed_target, 'LISTED_CHILD_IDENTITY_NOT_REGISTERED')
                actual, original = core(value), core(actor)
                # The original worker may already be gone during cleanup.
                # Preserve every immutable field; only adoption by launchd is
                # possible here. A live target with this change additionally
                # requires exact native absence of its original parent below.
                adopted = cleanup and actual['ppid'] == 1 and all(actual[key] == original[key]
                    for key in PROCESS_IDENTITY_FIELDS if key != 'ppid')
                demand(actual == original or adopted, 'DESCENDANT_RECHECK_IDENTITY_CHANGED')
                demand(isinstance(value.get('children'), list) and len(value['children']) <= 128 and
                       all(type(child) is int and child > 1 for child in value['children']) and
                       len(value['children']) == len(set(value['children'])), 'DESCENDANT_CHILDREN_UNKNOWN')
                row['children'] = value['children']
            elif value.get('status') == 'absent':
                demand(value == {'status': 'absent', 'pid': actor['pid']} and row.get('native') == {
                    'phase': 'bsd', 'pid': actor['pid'], 'bytes': 0, 'errno': errno.ESRCH, 'expected': 136,
                    'killResult': -1, 'killErrno': errno.ESRCH} and result.stderr.decode('ascii').splitlines() == [
                        f'KEYCHAIN_PROCESS_OBSERVATION:phase=bsd pid={actor["pid"]} bytes=0 errno=3 expected=136 killResult=-1 killErrno=3'],
                       'DESCENDANT_ABSENCE_UNPROVEN')
            else:
                demand(False, 'DESCENDANT_RECHECK_NATIVE_UNKNOWN')
            return result, value, row

        def settled_query(actor, label, first_attempt):
            # Electron can keep an exited renderer waitable while its main
            # thread is busy. Do not exhaust five fast reads before the shared
            # budget is used. Every read still needs exact fresh native proof;
            # a deadline or attempt limit preserves the original failure.
            for attempt in range(first_attempt, first_attempt + DESCENDANT_RECHECK_ATTEMPTS):
                value, actual, row = query(actor, label, attempt)
                if actual.get('status') in ('absent', 'running'):
                    return value, actual, row
                demand(attempt < first_attempt + DESCENDANT_RECHECK_ATTEMPTS - 1 and remaining() > 0.01,
                       'DESCENDANT_RECHECK_NATIVE_UNKNOWN')
                time.sleep(min(0.1, remaining() / 2))

        try:
            binding()
            demand(listed or expected['pid'] == pid, 'DESCENDANT_PID_CHANGED')
            record['authorization'] = {**({'listedPid': pid} if listed else {'child': core(expected)}),
                                       'parentChain': copy.deepcopy(chain)}
            parent = chain[-1]
            _, before_parent, _ = settled_query(parent, 'parentBefore', 1)
            value, actual, row = settled_query({'pid': pid} if listed else expected, 'second', 2)
            if actual.get('status') == 'absent':
                demand(actual == {'pid': pid, 'status': 'absent'} and row.get('native') == {
                    'phase': 'bsd', 'pid': pid, 'bytes': 0, 'errno': errno.ESRCH, 'expected': 136,
                    'killResult': -1, 'killErrno': errno.ESRCH} and value.stderr.decode('ascii').splitlines() == [
                        f'KEYCHAIN_PROCESS_OBSERVATION:phase=bsd pid={pid} bytes=0 errno=3 expected=136 killResult=-1 killErrno=3'],
                       'DESCENDANT_ABSENCE_UNPROVEN')
            else:
                demand(actual.get('status') == 'running', 'DESCENDANT_RECHECK_NATIVE_UNKNOWN')
            _, after_parent, _ = settled_query(parent, 'parentAfter', 1)
            if actual.get('status') == 'absent':
                # Parent helpers and unrelated children may come and go during a
                # real Electron launch/teardown.  The target's absence is already
                # proved by the exact native ESRCH above; allow the parent to be
                # running without that child, or to have exited after the first
                # observation. Parent snapshots never replace the target proof.
                for current in (before_parent, after_parent):
                    if current.get('status') == 'running':
                        # An earlier parent snapshot can still contain the
                        # exiting child; a later one cannot contradict absence.
                        if current is after_parent:
                            demand(pid not in current['children'], 'DESCENDANT_ABSENT_PID_REAPPEARED')
                        continue
                    demand(current.get('status') == 'absent', 'DESCENDANT_PARENT_NOT_LIVE')
            elif cleanup and actual.get('ppid') == 1 and expected['ppid'] != 1:
                demand(before_parent.get('status') == 'absent' and after_parent.get('status') == 'absent',
                       'DESCENDANT_REPARENTING_UNPROVEN')
            else:
                demand(before_parent.get('status') == 'running' and after_parent.get('status') == 'running',
                       'DESCENDANT_PARENT_NOT_LIVE')
                # Unrelated helper churn is allowed; the target's parent edge
                # and its own immutable identity remain the binding invariant.
                for current in (before_parent, after_parent):
                    demand(pid in current['children'], 'DESCENDANT_PARENT_EDGE_CHANGED')
            binding()
            completed = time.monotonic()
            demand(completed < retry_deadline, 'DESCENDANT_RECHECK_DEADLINE_UNKNOWN')
            record.update(resolved=True, completedMonotonic=completed)
            return value
        except Exception as error:
            # Preserve the original native failure; subsequent reads never erase it.
            record.update(failure=str(error)[:160], completedMonotonic=time.monotonic())
            return first

    def query_process(self, args, pid, timeout):
        deadline = time.monotonic() + timeout
        handles = {name: getattr(self, name, None) for name in
                   ('guardian_process', 'active_fault_child', 'active_native_child')}
        before = self.poll_owned_children()
        options = {'input': None, 'stdout': subprocess.PIPE, 'stderr': subprocess.PIPE, 'env': self.env}
        remaining = deadline - time.monotonic()
        demand(remaining > 0, 'PROCESS_OBSERVATION_DEADLINE_UNKNOWN')
        value = subprocess.run(args, **options, timeout=remaining)
        observation = self.record_process_observation(pid, value, 1)
        demand(time.monotonic() < deadline, 'PROCESS_OBSERVATION_DEADLINE_UNKNOWN')
        if value.returncode == 0:
            return value
        # A query failure never means absent. Only an exact child newly reaped
        # after this failure can authorize one native re-observation.
        after = self.poll_owned_children()
        observation['ownedPopenPollsAfterFailure'] = copy.deepcopy(after)
        native = observation.get('native', {})
        expected = observation.get('expected', {})
        fields = ('pid', 'start', 'uid', 'ppid', 'pgid', 'executable')
        labels = {'bsd': 'PROCESS_IDENTITY_UNKNOWN', 'path': 'PROCESS_PATH'}
        label = labels.get(native.get('phase'))
        text = value.stderr.decode('ascii', errors='replace')
        identity_valid = (all(type(expected.get(key)) is int and expected[key] >= (1 if key == 'uid' else 2)
                              for key in ('pid', 'uid', 'ppid', 'pgid')) and
                          isinstance(expected.get('start'), str) and re.fullmatch(r'[1-9][0-9]*', expected['start']) is not None and
                          isinstance(expected.get('executable'), str) and expected['executable'].startswith('/'))
        eligible = (label is not None and text.splitlines()[-1:] == ['KEYCHAIN_FIXTURE:' + label + ':0'] and
                    native.get('pid') == pid and native.get('bytes', 1) <= 0 and
                    native.get('errno') in (0, errno.ESRCH, errno.EINTR) and
                    native.get('killErrno') == 0 and native.get('killResult') == (0 if native.get('phase') == 'bsd' else -2) and
                    identity_valid and expected['pid'] == pid and expected['uid'] == self.config['uid'] and
                    not any((getattr(self, 'tracking', None) or {}).get(key) for key in
                            ('workerLaunchPending', 'nativeHelperLaunchPending', 'partitionLaunchPending')))
        reaped = [row for row in after if row['pid'] == pid and type(row.get('returnCode')) is int and
                  any(old['slot'] == row['slot'] and old['pid'] == pid and old.get('returnCode') is None for old in before) and
                  handles[row['slot']] is getattr(self, row['slot'], None)]
        owned_wait_deadline = None
        waiting = [row for row in before if row['pid'] == pid and row.get('returnCode') is None and
                   handles[row['slot']] is getattr(self, row['slot'], None) and
                   any(current == row for current in after)]
        if (eligible and not reaped and len(waiting) == 1 and value.returncode == 1 and not value.stdout and
                native == {'phase': 'bsd', 'pid': pid, 'bytes': 0, 'errno': errno.ESRCH, 'expected': 136,
                           'killResult': 0, 'killErrno': 0} and text.splitlines() == [
                    f'KEYCHAIN_PROCESS_OBSERVATION:phase=bsd pid={pid} bytes=0 errno=3 expected=136 killResult=0 killErrno=0',
                    'KEYCHAIN_FIXTURE:PROCESS_IDENTITY_UNKNOWN:0']):
            # The kernel observation can fail before a held Popen becomes
            # waitable. Poll only our existing handles; exit still authorizes
            # only one fresh native read, never an inferred absence.
            started, slot = time.monotonic(), waiting[0]['slot']
            owned_wait_deadline = min(deadline, started + 1.0)
            wait_record = {'pid': pid, 'slot': slot, 'startedMonotonic': started,
                'originalDeadline': deadline, 'deadline': owned_wait_deadline, 'attempts': [], 'exitObserved': False}
            observation['ownedExitWait'] = wait_record
            config = copy.deepcopy(self.config)

            def wait_binding():
                demand(handles[slot] is getattr(self, slot, None) and handles[slot].pid == pid, 'OWNED_EXIT_HANDLE_CHANGED')
                demand(args == [str(self.helper), 'process', str(pid)] and self.config == config, 'OWNED_EXIT_CONFIG_CHANGED')
                demand(hashlib.sha256(self.helper.read_bytes()).hexdigest() == config['helperSha256'], 'HELPER_CHANGED')
                demand(read(self.config_path) == config and plistlib.loads((self.run / 'config.plist').read_bytes()) == config, 'CONFIG_CHANGED')
                demand(not any((self.tracking or {}).get(key) for key in
                    ('workerLaunchPending', 'nativeHelperLaunchPending', 'partitionLaunchPending')), 'OWNED_EXIT_LAUNCH_PENDING')

            try:
                for attempt in range(1, 6):
                    wait_binding()
                    left = owned_wait_deadline - time.monotonic()
                    demand(left > 0, 'OWNED_EXIT_DEADLINE_UNKNOWN')
                    time.sleep(min(0.05, left / 2))
                    wait_binding()
                    after = self.poll_owned_children()
                    wait_binding()
                    current = [row for row in after if row['slot'] == slot and row['pid'] == pid]
                    demand(len(current) == 1 and 'returnCode' in current[0], 'OWNED_EXIT_POLL_UNKNOWN')
                    observed = time.monotonic()
                    wait_record['attempts'].append({**current[0], 'attempt': attempt, 'observedMonotonic': observed})
                    demand(observed < owned_wait_deadline, 'OWNED_EXIT_DEADLINE_UNKNOWN')
                    if type(current[0]['returnCode']) is int:
                        reaped = current;wait_record['exitObserved'] = True;break
                    demand(current[0]['returnCode'] is None, 'OWNED_EXIT_POLL_UNKNOWN')
                demand(reaped, 'OWNED_EXIT_NOT_CONFIRMED')
                wait_record['completedMonotonic'] = time.monotonic()
                wait_binding()
            except Exception as error:
                wait_record.update(failure=str(error)[:160], completedMonotonic=time.monotonic())
                return value
        if not eligible or not reaped:
            return self.recheck_registered_descendant(args, pid, deadline, value, observation)
        recheck_started = time.monotonic()
        recheck_deadline = owned_wait_deadline if owned_wait_deadline is not None else min(deadline, recheck_started + 1.0)
        remaining = recheck_deadline - recheck_started
        demand(remaining > 0, 'PROCESS_OBSERVATION_DEADLINE_UNKNOWN')
        observation['recheckAuthorizedBy'] = {'slot': reaped[0]['slot'], 'pid': pid, 'returnCode': reaped[0]['returnCode']}
        recheck = {'first': observation, 'startedMonotonic': recheck_started, 'deadline': recheck_deadline}
        self.process_rechecks = (getattr(self, 'process_rechecks', []) + [recheck])[-8:]
        value = subprocess.run(args, **options, timeout=recheck_deadline - recheck_started)
        again = self.record_process_observation(pid, value, 2)
        recheck['second'] = again
        recheck['completedMonotonic'] = time.monotonic()
        demand(recheck['completedMonotonic'] < recheck_deadline, 'PROCESS_OBSERVATION_DEADLINE_UNKNOWN')
        if value.returncode != 0:
            return value
        result = again['result']
        if result.get('status') == 'absent':
            diagnostic = again.get('native', {})
            demand(result.get('pid') == pid and diagnostic.get('pid') == pid and diagnostic.get('phase') == 'bsd' and
                   diagnostic.get('bytes', 1) <= 0 and diagnostic.get('errno') not in (errno.EPERM, errno.EACCES) and
                   diagnostic.get('killResult') == -1 and diagnostic.get('killErrno') == errno.ESRCH,
                   'PROCESS_RECHECK_ABSENCE_UNPROVEN')
        else:
            demand(result.get('status') == 'running' and all(result.get(key) == expected[key] for key in fields),
                   'PROCESS_RECHECK_IDENTITY_CHANGED')
        return value

    def helper_call(self, operation, secret=None, argument=None, process_timeout=None):
        if operation != 'process':
            self.require_guardian()
        demand(hashlib.sha256(self.helper.read_bytes()).hexdigest() == self.config['helperSha256'], 'HELPER_CHANGED')
        demand(read(self.config_path) == self.config and plistlib.loads((self.run / 'config.plist').read_bytes()) == self.config, 'CONFIG_CHANGED')
        if self.tracking is not None and operation != 'process':
            self.verify_python_binding()
            journal = self.tracking
            journal['nativeHelperLaunchPending'] = {'operation': operation, 'phase': 'before-spawn'}
            durable(self.journal_path, journal)
            child = subprocess.Popen([self.config['pythonExecutable'], '-B', str(HERE / 'mac-keychain-child.py'),
                                      str(self.config_path), operation], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, env=self.env, start_new_session=True)
            self.active_native_child = child
            try:
                journal['nativeHelperLaunchPending'].update(pid=child.pid, phase='spawned-awaiting-registration')
                durable(self.journal_path, journal)
                actor = self.python_barrier(child.pid, 'NATIVE_HELPER_BARRIER')
                actor['allowedExecutables'] = [self.config['pythonIdentity']['runtime']['path'], '/usr/bin/security' if operation == 'settings' else str(self.helper)]
                journal.setdefault('ownedGroups', []).append(child.pid)
                journal['actors'][str(actor['pid']) + ':' + actor['start']] = actor
                journal['nativeHelperLaunchPending'] = None
                durable(self.journal_path, journal)
                stdout, stderr = child.communicate(b'1' + (secret or b''), timeout=20)
            except subprocess.TimeoutExpired:
                child.kill()
                child.communicate(timeout=5)
                raise RuntimeError('NATIVE_HELPER_TIMEOUT_' + operation)
            finally:
                # EOF never authorizes the fixed exec. Pending remains durable
                # on failed registration; no invented actor/cleanup success.
                if child.stdin is not None and not child.stdin.closed:
                    child.stdin.close()
            code = child.returncode
        else:
            args = ['/usr/bin/security', 'show-keychain-info', self.config['keychainPath']] if operation == 'settings' else [str(self.helper), operation, str(argument or self.run / 'config.plist')]
            if operation == 'process':
                value = self.query_process(args, argument, process_timeout if process_timeout is not None else 20)
            else:
                value = subprocess.run(args, input=secret, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=self.env, timeout=20)
            stdout, stderr, code = value.stdout, value.stderr, value.returncode
        demand(len(stdout) < 1024 * 1024 and len(stderr) < 32768, 'HELPER_OUTPUT_LIMIT')
        if operation == 'settings':
            try:
                text = (stdout + stderr).decode('utf-8').removesuffix('\n')
            except UnicodeDecodeError:
                text = None
            prefix = r'Keychain "' + re.escape(self.config['keychainPath']) + r'"'
            matched = text is not None and re.fullmatch(prefix + r' no-timeout', text) is not None
            self.native_settings_observation = {
                'exitCode': code, 'stdoutBytes': len(stdout), 'stderrBytes': len(stderr),
                'stdoutSha256': hashlib.sha256(stdout).hexdigest(), 'stderrSha256': hashlib.sha256(stderr).hexdigest(),
                'utf8Valid': text is not None, 'expectedFormatMatched': matched}
            # Emit text only for bounded, known show-info grammar at our exact path.
            # Unknown output remains represented by lengths and hashes, never guessed settings.
            if text is not None and len(stdout) + len(stderr) <= 4096 and re.fullmatch(
                    prefix + r'(?: lock-on-sleep)?(?: use-lock-interval)? (?:no-timeout|timeout=-?[0-9]{1,10}s)', text):
                self.native_settings_observation['knownText'] = text
        # Error labels contain only operation/status, never raw stderr or item data.
        if code != 0:
            self.native_failure = {'operation': operation, 'exitCode': code,
                                   'diagnostic': stderr.decode('utf-8', errors='replace')[:4096]}
        demand(code == 0, 'NATIVE_HELPER_FAILED_' + operation + '_' + str(code))
        if operation == 'settings':
            demand(matched, 'PRIVATE_TIMEOUT_SETTINGS_UNKNOWN')
            return {'noTimeout': True, 'lockOnSleep': False, 'rawTextSha256': hashlib.sha256(text.encode()).hexdigest(), 'exitCode': code}
        result = json.loads(stdout)
        if operation != 'process':
            self.last_observation = {'operation': operation, 'result': result}
        return result

    def verify(self, kind, path):
        result = subprocess.run([self.config['nodeExecutable'], str(HERE / 'keychain-fixture-verify.mjs'), kind,
                                 str(self.config_path), str(path)], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                env=self.env, timeout=20)
        if result.returncode != 0:
            # Inputs to this verifier are non-secret identity/ACL/restore metadata only.
            self.contract_failure = {'kind': kind, 'diagnostic': result.stderr.decode('utf-8', errors='replace')[:8192]}
        demand(result.returncode == 0, 'FIXTURE_CONTRACT_FAILED_' + kind)

    def same_actor(self, actor):
        current = self.observe_process(actor['pid'], 'same-actor', actor)
        if current['status'] == 'absent':
            return False
        if current['start'] != actor['start']:
            return False
        demand(all(current[key] == actor[key] for key in ('pid', 'uid')) and
               current['executable'] in actor.get('allowedExecutables', [actor['executable']]), 'LIVE_ACTOR_IDENTITY_CHANGED')
        return True

    def require_guardian(self):
        # Restore must remain possible after a guardian fault. Setup never borrows this exemption.
        if getattr(self, 'guardian_required', False) and not getattr(self, 'restoring', False):
            demand(self.tracking and self.tracking.get('guardian') and self.same_actor(self.tracking['guardian']), 'GUARDIAN_LOST_BEFORE_SIDE_EFFECT')

    def fault_checkpoint(self, phase, journal, worker=None):
        return FAULT_CHECKPOINT.pause(self, phase, journal, durable, worker=worker)

    def observe_tree(self, initial, journal):
        prior = copy.deepcopy(journal.get('actors', {}))
        chains = {initial['pid']: []}
        pending, seen = [(initial['pid'], None)], set()
        while pending:
            pid, parent = pending.pop()
            if pid in seen:
                continue
            seen.add(pid)
            demand(len(seen) <= 128, 'OWNED_PROCESS_TREE_LIMIT')
            registered = [value for value in prior.values() if value.get('pid') == pid]
            demand(len(registered) <= 1, 'OWNED_PROCESS_IDENTITY_AMBIGUOUS')
            expected = initial if pid == initial['pid'] else registered[0] if len(registered) == 1 else None
            options = {'parent_chain': chains[pid]} if parent is not None else {}
            actor = self.observe_process(pid, 'observe-tree', expected, **options)
            if actor['status'] == 'absent':
                continue
            if pid == initial['pid']:
                demand(all(actor[k] == initial[k] for k in ('pid', 'start', 'uid', 'ppid', 'pgid')) and
                       actor['executable'] in initial.get('allowedExecutables', [initial['executable']]), 'OWNED_PROCESS_IDENTITY_CHANGED')
                if initial.get('finalExecutable'):
                    # Once Node was observed, the launcher's Python identity is no longer allowed.
                    if actor['executable'] == initial['finalExecutable']:
                        initial['allowedExecutables'] = [initial['finalExecutable']]
                        initial['execTransitionComplete'] = True
                    actor.update({key: initial[key] for key in ('allowedExecutables', 'finalExecutable', 'execTransitionComplete')})
            elif registered:
                demand(all(actor[key] == registered[0][key] for key in PROCESS_IDENTITY_FIELDS), 'OWNED_PROCESS_IDENTITY_CHANGED')
            if parent is not None:
                demand(actor['ppid'] == parent, 'OBSERVED_CHILD_PARENT_CHANGED')
            demand(actor['uid'] == os.getuid(), 'OWNED_PROCESS_UID_CHANGED')
            key = str(pid) + ':' + actor['start']
            journal['actors'][key] = actor
            # A disappearing child can require the entire parent chain to be
            # durably bound during this very traversal. Persist each newly
            # proved identity (or the fixed root exec transition) before any
            # deeper read; never resolve that guard using memory alone.
            if key not in prior or any(actor[field] != prior[key][field] for field in PROCESS_IDENTITY_FIELDS):
                durable(self.journal_path, journal)
            for child in actor['children']:
                chains[child] = [*chains[pid], actor]
            pending.extend((child, pid) for child in actor['children'])
        durable(self.journal_path, journal)

    def cleanup_process_diagnostics(self):
        """Copy bounded process fields only; never observe, poll or access Keychains."""
        def identity(value):
            if not isinstance(value, dict):
                return {}
            result = {key: value[key] for key in ('pid', 'ppid', 'pgid', 'uid') if type(value.get(key)) is int}
            for key, limit in (('start', 32), ('executable', 512), ('status', 16)):
                if isinstance(value.get(key), str):
                    result[key] = value[key][:limit]
            return result

        def observation(value):
            if not isinstance(value, dict):
                return {}
            result = {key: value[key] for key in ('pid', 'attempt', 'exitCode', 'stdoutBytes', 'stderrBytes') if type(value.get(key)) is int}
            for key in ('stdoutSha256', 'stderrSha256'):
                if isinstance(value.get(key), str) and re.fullmatch(r'[a-f0-9]{64}', value[key]):
                    result[key] = value[key]
            for key in ('phase', 'errorLabel'):
                if isinstance(value.get(key), str) and re.fullmatch(r'[A-Za-z0-9_-]{1,80}', value[key]):
                    result[key] = value[key]
            for key in ('expected', 'result'):
                if key in value:
                    result[key] = identity(value[key])
            native = value.get('native', {})
            if isinstance(native, dict) and native.get('phase') in ('bsd', 'path', 'children'):
                result['native'] = {'phase': native['phase'], **{key: native[key] for key in
                    ('pid', 'bytes', 'errno', 'expected', 'killResult', 'killErrno') if type(native.get(key)) is int}}
            return result

        context = getattr(self, 'cleanup_process_context', {})
        phase = context.get('phase')
        allowed = ('owned-group-scan', 'pre-signal-SIGTERM', 'post-signal-SIGTERM-wait',
                   'pre-signal-SIGKILL', 'post-signal-SIGKILL-wait', 'final-stop-verification', 'actors-stopped')
        ledger = getattr(self, 'cleanup_signal_ledger', [])
        rechecks = getattr(self, 'process_rechecks', [])
        return {'schemaVersion': 1, 'phase': phase if phase in allowed else 'unknown', 'actor': identity(context.get('actor')),
                'processObservations': [observation(value) for value in getattr(self, 'process_observations', [])[-8:]],
                'processRechecks': [{'first': observation(value.get('first')), 'second': observation(value.get('second')),
                                     **({'observations': [observation(row) for row in value['observations'][:15]]}
                                        if isinstance(value.get('observations'), list) else {}),
                                     **({'resolved': value['resolved']} if type(value.get('resolved')) is bool else {})} for value in rechecks[-8:]],
                'ownedPopenPolls': [{key: value[key] for key in ('slot', 'pid', 'returnCode', 'errorErrno')
                                    if key in value and (key == 'slot' and value[key] in ('guardian_process', 'active_fault_child', 'active_native_child') or
                                                        key != 'slot' and (type(value[key]) is int or value[key] is None))}
                                   for value in getattr(self, 'owned_popen_polls', [])[:3]],
                'signals': [{'signal': value['signal'], 'planned': True, 'sent': value.get('sent') is True,
                             **({'errorErrno': value['errorErrno']} if type(value.get('errorErrno')) is int else {}),
                             'actor': identity(value.get('actor'))} for value in ledger[-8:] if value.get('signal') in ('SIGTERM', 'SIGKILL')],
                'signalAttemptCount': getattr(self, 'cleanup_signal_count', 0),
                'signalLedgerTruncated': getattr(self, 'cleanup_signal_count', 0) > 8}

    def send_owned_signal(self, pid, sig):
        os.kill(pid, sig)

    def stop_actors(self, journal, force):
        self.cleanup_process_context = {'phase': 'owned-group-scan'}
        self.cleanup_signal_ledger, self.cleanup_signal_count = [], 0
        self.poll_owned_children()
        demand(not journal.get('workerLaunchPending'), 'UNREGISTERED_WORKER_IDENTITY_UNKNOWN')
        demand(not journal.get('nativeHelperLaunchPending') and not journal.get('partitionLaunchPending'), 'UNREGISTERED_NATIVE_IDENTITY_UNKNOWN')
        groups = set(journal.get('ownedGroups', []))
        if groups:
            # Never signal by group. Detect an orphan missed by a parent/child scan.
            listing = subprocess.run(['/bin/ps', '-axo', 'pid=,pgid=,uid='], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10)
            demand(listing.returncode == 0 and len(listing.stdout) < 1024 * 1024, 'OWNED_GROUP_OBSERVATION_UNKNOWN')
            for line in listing.stdout.decode('ascii').splitlines():
                pid, group, uid = map(int, line.split())
                if group not in groups or uid != os.getuid():
                    continue
                registered = [actor for actor in journal.get('actors', {}).values() if actor['pid'] == pid]
                self.cleanup_process_context = {'phase': 'owned-group-scan', 'actor': registered[0] if len(registered) == 1 else {'pid': pid}}
                current = self.observe_process(pid, 'stop-owned-group', registered[0] if len(registered) == 1 else None)
                if current['status'] == 'absent':
                    continue
                demand(str(pid) + ':' + current['start'] in journal.get('actors', {}), 'UNREGISTERED_GROUP_ACTOR_UNKNOWN')
        # Persisted JSON sorts actor keys; that is not parent/child order.
        # Order only the already registered actors, without adding signal
        # authority. Every actual signal still needs a fresh exact identity.
        pending, rows = list(journal.get('actors', {}).values()), []
        while pending:
            pids = {actor['pid'] for actor in pending}
            ready = [actor for actor in pending if actor['ppid'] not in pids]
            demand(ready, 'OWNED_ACTOR_PARENT_CYCLE')
            rows.extend(ready)
            pending = [actor for actor in pending if actor['ppid'] in pids]
        if force:
            for sig in (signal.SIGTERM, signal.SIGKILL):
                # Give descendants a graceful stop first. Escalation must stop
                # the proved parent first: a live parent can retain an exited
                # child, whose native identity stays unknown until reaped.
                for actor in (reversed(rows) if sig == signal.SIGTERM else rows):
                    self.cleanup_process_context = {'phase': 'pre-signal-' + sig.name, 'actor': actor}
                    if self.same_actor(actor):
                        entry = {'actor': actor, 'signal': sig.name, 'sent': False}
                        self.cleanup_signal_count += 1
                        self.cleanup_signal_ledger = (self.cleanup_signal_ledger + [entry])[-8:]
                        try:
                            self.send_owned_signal(actor['pid'], sig)
                            entry['sent'] = True
                        except OSError as error:
                            entry['errorErrno'] = error.errno
                            raise
                deadline = time.monotonic() + 3
                while time.monotonic() < deadline:
                    def still_running(actor):
                        self.cleanup_process_context = {'phase': 'post-signal-' + sig.name + '-wait', 'actor': actor}
                        return self.same_actor(actor)
                    if not any(still_running(x) for x in rows):
                        break
                    time.sleep(0.1)
        def final_running(actor):
            self.cleanup_process_context = {'phase': 'final-stop-verification', 'actor': actor}
            return self.same_actor(actor)
        demand(not any(final_running(x) for x in rows), 'OWNED_ACTOR_STILL_RUNNING')
        self.cleanup_process_context = {'phase': 'actors-stopped'}

    def audit(self, name):
        value = self.helper_call('audit')
        identity = creation_record(self.config, self.run, value['keychain'])
        verify_created_file(Path(self.config['keychainPath']), identity, self.config['uid'])
        # Fixed read-only system metadata command; no password, unlock or item access.
        value['nativeSettings'] = self.helper_call('settings')
        path = self.run / ('audit-' + name + '.json')
        durable(path, value)
        self.verify('seal' if name == 'sealed' else 'audit', path)
        return value

    def mutate(self, operation, journal, expected_paths, secret=None):
        if operation in ('select-default', 'select-search'):
            identity = creation_record(self.config, self.run, journal.get('privateIdentity'))
            verify_created_file(Path(self.config['keychainPath']), identity, self.config['uid'])
        before = self.helper_call('snapshot')
        owned_transition(journal['original'], before, self.config['keychainPath'], journal['allowedStates'])
        journal['intent'] = operation
        expected_options = [expected_paths]
        if operation == 'create':
            # SecKeychainCreate may leave the user list unchanged. The only
            # alternate allowed state is this call's explicitly appended path.
            expected_options.append(state_paths(before))
        for option in expected_options:
            if option not in journal['allowedStates']:
                journal['allowedStates'].append(option)
        durable(self.journal_path, journal)
        result = self.helper_call(operation, secret)
        if operation == 'create':
            identity = creation_record(self.config, self.run, result['keychain'])
            verify_created_file(Path(self.config['keychainPath']), identity, self.config['uid'])
            initial = read_creation_marker(self.run / 'created-keychain.plist')['identity']
            demand(transition_chain(self.config, self.run, initial)['count'] == 2, 'CREATE_TRANSITIONS_INCOMPLETE')
            verify_creation_permissions(result['creationPermissions'], initial)
            # Persist returned identity before subsequent state/contract checks can fail.
            journal['privateIdentity'] = result['keychain']
            journal['creationPermissions'] = result['creationPermissions']
            durable(self.journal_path, journal)
        after = result['snapshot'] if operation == 'create' else result
        owned_transition(journal['original'], after, self.config['keychainPath'], journal['allowedStates'])
        demand(state_paths(after) in expected_options, 'MUTATION_POSTCONDITION_' + operation)
        journal['intent'] = None
        journal['lastSnapshot'] = after
        journal['completed'].append(operation)
        durable(self.journal_path, journal)
        return result

    def select_private(self, journal):
        # An unspecified user search list follows the current default. Pin the
        # exact owned list first so changing default cannot also derive a list.
        expected = state_paths(journal['lastSnapshot'])
        expected['user'] = [self.config['keychainPath']]
        expected['effective'] = expected['dynamic'] + expected['user'] + expected['common']
        selected = self.mutate('select-search', journal, copy.deepcopy(expected))
        expected = state_paths(selected)
        expected['userDefault'] = expected['effectiveDefault'] = self.config['keychainPath']
        return self.mutate('select-default', journal, expected)

    def configure_partitions(self, journal, identities, password, module):
        """Keep the predecessor FD alive through the registered child and audit."""
        self.partition_observation = {'phase': 'before', 'commandExitCode': None, 'expectedPartitionCount': 3}
        self.require_guardian()
        current = creation_record(self.config, self.run, journal.get('privateIdentity'))
        initial = read_creation_marker(self.run / 'created-keychain.plist')['identity']
        chain = transition_chain(self.config, self.run, initial)
        demand(chain['count'] == 2, 'PARTITION_TRANSITION_ORDER')
        private = Path(self.config['keychainPath'])
        info = verify_created_file(private, current, self.config['uid'])
        demand(stat.S_IMODE(info.st_mode) == 0o600, 'PARTITION_PRIVATE_MODE')
        fd = os.open(private, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            before = os.fstat(fd)
            verify_transition_predecessor(before, current)
            audit = self.helper_call('inspect-item')
            item = item_proof_from_audit(audit, self.config)
            demand(item == chain['item'] and audit['keychain'] == journal['privateIdentity'], 'PARTITION_BEFORE_ITEM_CHANGED')
            verify_created_file(private, current, self.config['uid'])
            partitions = sorted('cdhash:' + value['cdhash'] for value in identities)
            self.partition_observation['before'] = partition_metadata(item)
            # The system command updates existing partition entries. Missing
            # or broad initial ACLs are rejected before that command launches.
            validate_partition_continuity(item, item, partitions)
            start = {**transition_binding(self.config, 'M6_PRIVATE_KEYCHAIN_TRANSITION_INTENT'), 'step': 3,
                     'operation': 'partition', 'previousRecordSha256': marker_hash(chain['record']),
                     'previousIdentity': current, 'itemBefore': item, 'expectedPartitions': partitions}
            write_transition_marker(self.run / transition_name(3), start)
            journal['intent'] = 'configure-private-item-partitions'
            journal['partitionLaunchPending'] = True
            durable(self.journal_path, journal)

            def register_partition(pid):
                actor = self.python_barrier(pid, 'PARTITION_BARRIER')
                actor['allowedExecutables'] = [self.config['pythonIdentity']['runtime']['path'], '/usr/bin/security']
                journal.setdefault('ownedGroups', []).append(pid)
                journal['actors'][str(pid) + ':' + actor['start']] = actor
                journal['partitionLaunchPending'] = None
                durable(self.journal_path, journal)

            result = module.set_partitions(self.config['keychainPath'], self.config['label'],
                                           [value['cdhash'] for value in identities], password, register_partition)
            self.partition_observation.update(phase='after-command', commandExitCode=result.get('exitCode'))
            demand(result.get('status') == 'PASS_EXACT_PARTITION_COMMAND' and result.get('exitCode') == 0 and
                   result.get('target') == self.config['keychainPath'], 'PARTITION_OPERATION_NOT_CONFIRMED')
            after = self.helper_call('inspect-item')
            observed = item_proof_from_audit(after, self.config)
            self.partition_observation.update(after=partition_metadata(observed),
                ownerUnchanged=item['acl']['owner'] == observed['acl']['owner'],
                itemReferenceUnchanged=item['persistentReferenceSha256'] == observed['persistentReferenceSha256'])
            validate_partition_continuity(item, observed, partitions)
            # Reuse the independent exact native ACL validator, without requiring
            # default/search selection that intentionally happens only afterward.
            proof_path = self.run / 'partition-transition-audit.json'
            durable(proof_path, after)
            self.verify('partition-transition', proof_path)
            successor = private.lstat()
            successor_id = stat_identity(private, successor)
            newfd = os.open(private, os.O_RDONLY | os.O_NOFOLLOW)
            try:
                verify_transition_predecessor(os.fstat(newfd), successor_id)
                disposition = transition_file_state(current, os.fstat(fd), successor_id)
                demand(after['keychain'] == {k: v for k, v in successor_id.items() if k != 'nlink'}, 'PARTITION_AUDIT_FILE_CHANGED')
                verify_created_file(private, successor_id, self.config['uid'])
                finish = {**transition_binding(self.config, 'M6_PRIVATE_KEYCHAIN_TRANSITION_COMPLETE'),
                          **{key: start[key] for key in ('step', 'operation', 'previousRecordSha256', 'previousIdentity')},
                          'intentSha256': marker_hash(self.run / transition_name(3)), 'identity': successor_id,
                          'apiSucceeded': True, 'semanticChecksPassed': True, 'previousFileState': disposition,
                          'itemAfter': observed}
                write_transition_marker(self.run / transition_name(3, True), finish)
            finally:
                os.close(newfd)
            demand(creation_record(self.config, self.run) == successor_id, 'PARTITION_COMPLETION_CHANGED')
            journal['privateIdentity'] = after['keychain']
            journal['intent'] = None
            journal['completed'].append('configure-private-item-partitions')
            durable(self.journal_path, journal)
            self.partition_observation['phase'] = 'complete'
            return result
        finally:
            os.close(fd)

    def delete_created(self, journal, restored):
        private = Path(self.config['keychainPath'])
        identity = creation_record(self.config, self.run, journal.get('privateIdentity'), allow_journal_ancestor=True)
        permissions = None
        if os.path.lexists(private):
            verify_created_file(private, identity, self.config['uid'])
            demand(all(private.as_posix() not in json.dumps(x) for x in restored.values()), 'PRIVATE_STILL_SELECTED')
            # Fixed native operation rechecks both markers and the opened FD. It
            # may finish a killed create's exact chmod, never repair an audit.
            permissions = self.helper_call('secure-created')
            verify_creation_permissions(permissions, identity)
            info = verify_created_file(private, identity, self.config['uid'])
            demand(stat.S_IMODE(info.st_mode) == 0o600, 'PRIVATE_KEYCHAIN_PERMISSIONS')
            journal['privateIdentity'] = permissions['keychain']
            journal['creationPermissions'] = permissions
            durable(self.journal_path, journal)
            self.helper_call('delete')
        demand(not os.path.lexists(private) and self.helper_call('snapshot') == journal['original'], 'DELETE_OR_FINAL_RESTORE_UNKNOWN')
        return permissions

    def restore(self, abnormal=False):
        import fcntl
        lock = os.open(self.run / 'restore.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        earlier_restoring = getattr(self, 'restoring', False)
        self.restoring = True
        try:
            acquire_restore_lock(lock, time.monotonic() + RESTORE_LOCK_WAIT_SECONDS, fcntl)
            if (self.run / 'cleanup.json').exists():
                result = read(self.run / 'cleanup.json')
                demand(result.get('restoreVerified') and result.get('privateKeychainDeletionVerified'), 'EARLIER_CLEANUP_FAILED')
                demand(self.helper_call('snapshot') == read(self.run / 'original.json'), 'RESTORED_STATE_DRIFT')
                return result
            journal = read(self.journal_path)
            self.tracking = journal
            result = {'restoreVerified': False, 'privateKeychainDeletionVerified': False,
                      'allOwnedActorsStopped': False, 'abnormalOwnerExit': abnormal}
            try:
                self.stop_actors(journal, abnormal)
                result['allOwnedActorsStopped'] = True
                current = self.helper_call('snapshot')
                owned_transition(journal['original'], current, self.config['keychainPath'], journal['allowedStates'])
                wanted = state_paths(current)
                wanted['userDefault'] = state_paths(journal['original'])['userDefault']
                wanted['effectiveDefault'] = state_paths(journal['original'])['effectiveDefault']
                self.mutate('restore-default', journal, copy.deepcopy(wanted))
                wanted = state_paths(journal['original'])
                restored = self.mutate('restore-search', journal, wanted)
                demand(restored == journal['original'], 'EXACT_RESTORATION_FAILED')
                result['restoreVerified'] = True
                result['restoredConfiguration'] = restored
                result['creationPermissions'] = self.delete_created(journal, restored)
                result['privateKeychainDeletionVerified'] = True
            except Exception as error:
                result['error'] = str(error)[:160]
                result['processDiagnostics'] = self.cleanup_process_diagnostics()
                durable(self.run / 'cleanup.json', result)
                raise
            durable(self.run / 'cleanup.json', result)
            return result
        finally:
            self.restoring = earlier_restoring
            os.close(lock)

    def start_worker(self, name, journal, role=None, sequence=0):
        """Durable intent -> blocked Python -> exact registration -> release to fixed Node."""
        self.require_guardian()
        if name == 'probe':
            demand(type(sequence) is int and 0 <= sequence <= 3 and role == ('A', 'B', 'D', 'A')[sequence], 'WORKER_PROBE_ORDER_REFUSED')
            output = self.run / ('probe-' + str(sequence) + '-' + role + '.json')
            extra = [role, str(sequence)]
            timeout = 100
        elif name == 'roundtrip':
            output = Path(self.config['roundtripOutput'])
            extra = []
            timeout = 1500
        elif name == 'disabled':
            output = Path(self.config['disabledOutput'])
            extra = []
            timeout = 1000
        else:
            raise RuntimeError('WORKER_REFUSED')
        self.verify_python_binding()
        journal['workerLaunchPending'] = {'name': name, 'role': role, 'sequence': sequence, 'phase': 'before-spawn'}
        durable(self.journal_path, journal)
        fault_worker = self.config.get('fault', {}).get('caseId') == 'KF02-worker-native-ready' and name == 'probe' and role == 'A' and sequence == 0
        launcher = 'keychain-fault-child.py' if fault_worker else 'mac-keychain-child.py'
        child = subprocess.Popen([self.config['pythonExecutable'], '-B', str(HERE / launcher),
                                  str(self.config_path), 'worker-' + name, *extra], stdin=subprocess.PIPE,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=self.env,
                                 start_new_session=True, cwd=self.config['projectRoot'])
        self.active_fault_child = child
        try:
            journal['workerLaunchPending'].update({'pid': child.pid, 'phase': 'spawned-awaiting-registration'})
            durable(self.journal_path, journal)
            actor = self.python_barrier(child.pid, 'WORKER_BARRIER')
            actor['finalExecutable'] = os.path.realpath(self.config['nodeExecutable'])
            actor['allowedExecutables'] = [self.config['pythonIdentity']['runtime']['path'], actor['finalExecutable']]
            actor['execTransitionComplete'] = False
            journal.setdefault('ownedGroups', []).append(child.pid)
            journal['actors'][str(actor['pid']) + ':' + actor['start']] = actor
            journal['workerLaunchPending'] = None
            durable(self.journal_path, journal)
            child.stdin.write(b'1')
            child.stdin.flush()
        finally:
            # EOF before release makes the blocked launcher exit without executing Node.
            child.stdin.close()
        return child, actor, output, timeout

    def worker(self, name, journal, role=None, sequence=0):
        self.audit('before-' + name + '-' + str(sequence))
        child, actor, output, timeout = self.start_worker(name, journal, role, sequence)
        self.active_fault_child = child
        deadline = time.monotonic() + timeout
        while child.poll() is None and time.monotonic() < deadline:
            demand(self.same_actor(journal['guardian']), 'GUARDIAN_LOST')
            self.observe_tree(actor, journal)
            if self.config.get('fault', {}).get('caseId') == 'KF02-worker-native-ready' and (self.run / 'fault-worker-ready.json').exists():
                ready = json.loads(FAULT_CHECKPOINT.private_bytes(self.run / 'fault-worker-ready.json'))
                demand(ready.get('status') == 'PAUSED_NATIVE_APPLICATION' and ready.get('nonce') == self.config['fault']['nonce'] and
                       ready.get('configSha256') == self.config['configSha256ForHooks'], 'FAULT_WORKER_READY_CHANGED')
                self.fault_checkpoint('worker.native-ready.after-actor-journal', journal, worker=actor)
            time.sleep(0.25)
        if child.poll() is None:
            self.stop_actors(journal, True)
            child.wait(timeout=5)
            raise RuntimeError('WORKER_TIMEOUT_' + name)
        self.stop_actors(journal, False)
        if name == 'probe' and child.returncode != 0 and output.exists():
            self.failed_probe = read(output)
        demand(child.returncode == 0, 'WORKER_FAILED_' + name + '_' + str(child.returncode))
        self.audit('after-' + name + '-' + str(sequence))
        report = read(output)
        if name == 'probe':
            demand(report['status'] == 'PASS_REAL_SAFESTORAGE', 'PROBE_FAILED')
            return report
        hook = report.get('keychainFixture')
        demand(hook and hook.get('scenario') == SCENARIO and hook.get('sealedPolicyUnchanged') is True and
               hook.get('configSha256') == self.config['configSha256ForHooks'], 'BUSINESS_FIXTURE_HOOKS_MISSING')
        return {'name': name, 'exitCode': 0, 'fixtureHooksVerified': True,
                'reportSha256': hashlib.sha256(output.read_bytes()).hexdigest()}


def guardian(config_path):
    lease = Lease(config_path)
    original_owner = read(lease.journal_path)['owner']
    durable(lease.run / 'guardian-ready.json', lease.python_actor)
    while True:
        if (lease.run / 'done.json').exists():
            try:
                result = lease.restore()
                durable(lease.run / 'guardian.json', {'status': 'PASS_INDEPENDENT_RESTORE_OBSERVATION', 'cleanup': result})
            except Exception as error:
                durable(lease.run / 'guardian.json', {'status': 'FAIL_CLEANUP_UNKNOWN', 'error': str(error)[:160]})
            return
        if not lease.same_actor(original_owner):
            try:
                result = lease.restore(abnormal=True)
                durable(lease.run / 'guardian.json', {'status': 'OWNER_EXITED_RECOVERY_ONLY', 'cleanup': result})
            except Exception as error:
                durable(lease.run / 'guardian.json', {'status': 'FAIL_CLEANUP_UNKNOWN', 'error': str(error)[:160]})
            return
        if time.monotonic() > read(lease.journal_path)['deadline']:
            if lease.same_actor(original_owner):
                os.kill(original_owner['pid'], signal.SIGTERM)
            time.sleep(3)
            if lease.same_actor(original_owner):
                os.kill(original_owner['pid'], signal.SIGKILL)
        time.sleep(0.2)


def execute(config_path, mode):
    import fcntl
    lease = Lease(config_path)
    demand(mode in ('gate', 'business'), 'MODE_REFUSED')
    demand('fault' not in lease.config or mode == 'gate', 'FAULT_BUSINESS_REFUSED')
    lock_path = Path(os.environ['HOME']) / 'Library/Keychains/.multizen-m6-keychain-fixture.lock'
    lock = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    info = os.fstat(lock)
    demand(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1 and info.st_mode & 0o077 == 0, 'ACCOUNT_LEASE_FILE')
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    report = {'schemaVersion': 1, 'scenario': SCENARIO, 'mode': mode, 'status': 'RUNNING', **lease.config['context'],
              'preprovisionedBeforeBusiness': False, 'nativeFixtureExecuted': False, 'applicationFirstSystemItemCreateCovered': False,
              'existingLoginItemUpgradeCovered': False, 'developerIdNoPromptCovered': False,
              'nativeGate': {'status': 'NOT_EXECUTED', 'probes': []}, 'business': [], 'cleanupErrors': [],
              'policyUnchangedWhileSealed': False, 'sourceSha256': lease.config['sourceSha256']}
    report_path = Path(lease.config['output'])
    durable(report_path, report)
    guard = None
    original = lease.helper_call('snapshot')
    report['originalKeychainConfiguration'] = original
    demand(original['dynamic'] == [], 'DYNAMIC_PRECEDENCE_NOT_SUPPORTED')
    durable(lease.run / 'original.json', original)
    private_plist(lease.run / 'original.plist', original)
    journal = {'owner': lease.python_actor, 'original': original, 'allowedStates': [state_paths(original)],
               'completed': [], 'actors': {}, 'intent': None, 'deadline': time.monotonic() + 3300}
    durable(lease.journal_path, journal)
    # Inherited flock FD keeps the account lease held if the owner is killed.
    lease.verify_python_binding()
    guard = subprocess.Popen([lease.config['pythonExecutable'], '-B', str(HERE / 'mac-keychain-lease.py'), 'guardian', str(lease.config_path)],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             start_new_session=True, pass_fds=(lock,), env=lease.env)
    lease.guardian_process = guard
    def interrupted(_signum, _frame):
        raise RuntimeError('LEASE_OWNER_INTERRUPTED')
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    password, key = bytearray(base64.b64encode(os.urandom(32))), bytearray(base64.b64encode(os.urandom(16)))
    try:
        deadline = time.monotonic() + 10
        while not (lease.run / 'guardian-ready.json').exists() and time.monotonic() < deadline:
            demand(guard.poll() is None, 'GUARDIAN_START_FAILED')
            time.sleep(0.05)
        journal['guardian'] = read(lease.run / 'guardian-ready.json')
        lease.require_python_actor(journal['guardian'], 'GUARDIAN_PYTHON_IDENTITY', pid=guard.pid, parent=os.getpid(), group=guard.pid)
        demand(lease.same_actor(journal['guardian']), 'GUARDIAN_NOT_ARMED')
        durable(lease.journal_path, journal)
        lease.tracking = journal
        lease.guardian_required = True
        ids = lease.helper_call('identities')
        durable(lease.run / 'identities.json', ids)
        lease.verify('identities', lease.run / 'identities.json')
        report['identities'] = ids
        before = state_paths(original)
        expected = copy.deepcopy(before)
        # SecKeychainCreate normally appends its new file to the saved user list.
        expected['user'].append(lease.config['keychainPath'])
        expected['effective'] = expected['dynamic'] + expected['user'] + expected['common']
        secret = struct.pack('!I', len(password)) + password + struct.pack('!I', len(key)) + key
        created = lease.mutate('create', journal, expected, secret)
        report['nativeFixtureExecuted'] = True
        secret = None
        report['accessTemplate'] = created['accessTemplate']
        report['creationPermissions'] = created['creationPermissions']
        durable(lease.run / 'access-template.json', report['accessTemplate'])
        lease.verify('access-template', lease.run / 'access-template.json')
        spec = importlib.util.spec_from_file_location('owned_partition_pty', HERE / 'mac-keychain-partition-pty.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        report['partitionPreparation'] = lease.configure_partitions(journal, ids, password, module)
        report['partitionObservation'] = lease.partition_observation
        lease.select_private(journal)
        report['sealedAudit'] = lease.audit('sealed')
        durable(lease.run / 'sealed-ready.json', {'status': 'SEALED', 'scenario': SCENARIO,
                'configSha256': lease.config['configSha256ForHooks'], 'sealedSha256': hashlib.sha256((lease.run / 'sealed.json').read_bytes()).hexdigest(),
                'owner': journal['owner'], 'guardian': journal['guardian']})
        report['preprovisionedBeforeBusiness'] = True
        durable(report_path, report)
        lease.fault_checkpoint('sealed.ready.before-worker', journal)
        for index, role in enumerate(('A', 'B', 'D')):
            report['nativeGate']['probes'].append(lease.worker('probe', journal, role, index))
            durable(report_path, report)
        denied = lease.helper_call('deny')
        demand(denied['status'] == 'PASS_UNAUTHORIZED_READ_DENIED' and denied['returnedBytes'] == 0, 'UNAUTHORIZED_READ_NOT_DENIED')
        report['nativeGate']['denied'] = denied
        report['nativeGate']['probes'].append(lease.worker('probe', journal, 'A', 3))
        report['nativeGate']['status'] = 'PASS_NATIVE_FIXTURE_GATE'
        if mode == 'business':
            for name in ('roundtrip', 'disabled'):
                report['business'].append(lease.worker(name, journal))
                durable(report_path, report)
        lease.audit('final-business')
        report['policyUnchangedWhileSealed'] = True
    except Exception as error:
        report['error'] = str(error)[:200]
        report['diagnostics'] = {'lastNativeObservation': lease.last_observation, 'nativeFailure': lease.native_failure,
                                 'nativeSettingsObservation': getattr(lease, 'native_settings_observation', None),
                                 'processObservations': getattr(lease, 'process_observations', []),
                                 'processRechecks': getattr(lease, 'process_rechecks', []),
                                 'ownedPopenPolls': getattr(lease, 'owned_popen_polls', []),
                                 'contractFailure': lease.contract_failure, 'failedNativeProbe': lease.failed_probe,
                                 'partitionObservation': getattr(lease, 'partition_observation', None)}
        report['status'] = 'FAIL'
    finally:
        for value in (password, key):
            value[:] = b'\x00' * len(value)
        try:
            report['cleanup'] = lease.restore(abnormal=report['status'] == 'FAIL')
        except Exception as error:
            report['cleanupErrors'].append(str(error)[:200])
        durable(lease.run / 'done.json', {'completed': True})
        try:
            guard.wait(timeout=15)
            independent = read(lease.run / 'guardian.json')
            report['guardianEvidence'] = independent
            demand(independent['status'] == 'PASS_INDEPENDENT_RESTORE_OBSERVATION', 'GUARDIAN_RESTORE_NOT_CONFIRMED')
            report.setdefault('cleanup', {})['guardianObservedCompletion'] = True
        except Exception as error:
            report['cleanupErrors'].append(str(error)[:200])
        durable(report_path, report)
        os.close(lock)
    if report['status'] != 'FAIL':
        try:
            lease.verify('final', report_path)
            report['status'] = 'PASS_PREPROVISIONED_NATIVE_KEYCHAIN_' + mode.upper()
        except Exception as error:
            report['status'] = 'FAIL'
            report['error'] = str(error)[:200]
    report['processRechecks'] = getattr(lease, 'process_rechecks', [])
    durable(report_path, report)
    demand(report['status'].startswith('PASS_'), 'FIXTURE_FAILED')


if __name__ == '__main__':
    try:
        operation, config_path = sys.argv[1:3]
        if operation == 'guardian':
            guardian(config_path)
        elif operation == 'execute':
            execute(config_path, sys.argv[3])
        elif operation == 'audit':
            lease = Lease(config_path)
            name = 'hook-' + str(os.getpid()) + '-' + str(time.monotonic_ns())
            lease.audit(name)
            path = lease.run / ('audit-' + name + '.json')
            print(json.dumps({'status': 'PASS_READ_ONLY_SEALED_AUDIT',
                              'auditReport': {'path': str(path), 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()},
                              'configSha256': lease.config['configSha256ForHooks'],
                              'sealedSha256': hashlib.sha256((lease.run / 'sealed.json').read_bytes()).hexdigest()}))
        elif operation == 'recover':
            lease = Lease(config_path)
            owner = read(lease.journal_path)['owner']
            demand((lease.run / 'done.json').exists() or not lease.same_actor(owner), 'REFUSE_RECOVERY_WHILE_OWNER_RUNNING')
            lease.restore(abnormal=True)
        else:
            raise RuntimeError('OPERATION_REFUSED')
    except Exception as error:
        print(json.dumps({'status': 'FAIL', 'error': str(error)[:200]}))
        sys.exit(1)
