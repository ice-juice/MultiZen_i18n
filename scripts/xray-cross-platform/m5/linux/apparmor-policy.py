"""Canonical, add-only AppArmor lease. Native mutation is only the privileged worker.

Importing this module and exercising PolicyLease with fake operations has no OS
side effects. The worker never invokes the production overwrite/remove script.
"""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import select
import signal
import stat
import subprocess
import sys
import time
import uuid

PROFILE = 'multizen-cloakbrowser'
PROFILE_PATH = Path('/etc/apparmor.d') / PROFILE
LOCK_PATH = Path('/run/lock/multizen-xray-ci-apparmor.lock')
SECURITY = Path('/sys/kernel/security/apparmor')
INSTALLER_RELATIVE = 'apps/desktop/resources/linux/install-apparmor-profile.sh'
# Exact LF bytes in the reviewed production Git blob, not a Windows CRLF hash.
INSTALLER_SHA256 = 'ede2fcd041818063c3f6eef95bf2646576fb3a1115ea85541f196cc67de942e7'
TEMPLATE = 'abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile ${PROFILE_NAME} ${attach_path} flags=(unconfined) {\n  userns,\n}'
FORBIDDEN_SWITCHES = {'--no-sandbox', '--disable-setuid-sandbox', '--disable-seccomp-filter-sandbox',
                      '--disable-namespace-sandbox', '--disable-gpu-sandbox', '--no-zygote-sandbox'}


def need(value, reason):
    if not value: raise RuntimeError(reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def plain_absolute(value):
    need(isinstance(value, str) and re.fullmatch(r'/[A-Za-z0-9_./-]+', value), 'PLAIN_ABSOLUTE_PATH_REQUIRED')
    path = PurePosixPath(value)
    need(path.as_posix() == value and '..' not in value and all(part not in ('.', '..') for part in path.parts), 'PATH_ALIAS_OR_TRAVERSAL')
    return path


def attach_for_user_data(root, data):
    base, path = plain_absolute(root), plain_absolute(data)
    prefix = base / 'apps/desktop/release/network-acceptance/runs'
    need(path.parent.parent == prefix and path.name == 'userData', 'EXACT_RUN_USERDATA_REQUIRED')
    try: run = uuid.UUID(path.parent.name)
    except ValueError: raise RuntimeError('CANONICAL_RUN_UUID_REQUIRED')
    need(str(run) == path.parent.name and run.version == 4, 'CANONICAL_RUN_UUID_REQUIRED')
    return str(path / 'chromium/cloakbrowser/**/chrome')


def canonical_text(attach):
    return TEMPLATE.replace('${PROFILE_NAME}', PROFILE).replace('${attach_path}', attach) + '\n'


def verify_installer(data):
    need(sha(data) == INSTALLER_SHA256, 'PRODUCTION_INSTALLER_SOURCE_CHANGED')
    body = data.decode('utf-8')
    match = re.search(r'canonical="\$\(cat <<EOF\n(.*?)\nEOF\n\)"', body, re.S)
    need(match and match.group(1) == TEMPLATE, 'PRODUCTION_CANONICAL_TEMPLATE_CHANGED')
    need('PROFILE_PATH="/etc/apparmor.d/multizen-cloakbrowser"' in body and 'PROFILE_NAME="multizen-cloakbrowser"' in body, 'PRODUCTION_PROFILE_IDENTITY_CHANGED')


def matching_loaded(text, profile_name=None):
    expected = PROFILE if profile_name is None else profile_name
    matches = []
    for line in text.splitlines():
        match = re.fullmatch(r'(.+) \(([^()]+)\)', line)
        need(match is not None, 'LIVE_PROFILE_LIST_MALFORMED')
        name, mode = match.groups()
        if name == expected or name.startswith(expected + '//'):
            matches.append({'name': name, 'mode': mode})
    return matches


def stat_identity(raw):
    # Linux /proc/PID/stat field 22: preserve the kernel start-tick identity.
    end = raw.rfind(')')
    need(end > 0, 'PROCESS_STAT_INVALID')
    fields = raw[end + 2:].split()
    need(len(fields) >= 20 and fields[19].isdigit(), 'PROCESS_STAT_INVALID')
    return {'start': fields[19], 'state': fields[0]}


def verify_argv(raw):
    arguments = raw.rstrip(b'\0').split(b'\0')
    need(arguments and arguments[0], 'PROCESS_ARGV_UNREADABLE')
    need(not any(item.decode('utf-8', errors='strict').split('=', 1)[0] in FORBIDDEN_SWITCHES for item in arguments), 'BROWSER_SANDBOX_DISABLED')


def chromium_entries(receipt):
    all_entries = {item['path']: item for item in receipt['files']}
    need(len(all_entries) == len(receipt['files']), 'DUPLICATE_ENGINE_RECEIPT_ENTRY')
    entries = {}
    for name, item in all_entries.items():
        need(isinstance(name, str), 'ENGINE_RECEIPT_PATH_INVALID')
        path = PurePosixPath(name)
        need(path.as_posix() == name and not path.is_absolute()
             and '..' not in path.parts and '\\' not in name and ':' not in name, 'ENGINE_RECEIPT_PATH_INVALID')
        if path.parts[:2] == ('chromium', 'cloakbrowser'):
            need(item['type'] in ('file', 'link'), 'ENGINE_RECEIPT_TYPE_INVALID')
            entries[name] = item
    need(entries, 'CHROMIUM_RECEIPT_INVENTORY_EMPTY')
    return entries


def inventory_sha(entries):
    return sha(json.dumps([entries[name] for name in sorted(entries)], sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode())


def helper_asset_contract(source, copied, relative):
    original, copy = chromium_entries(source), chromium_entries(copied)
    need(original == copy, 'SOURCE_COPY_CHROMIUM_RECEIPT_MISMATCH')
    expected = (PurePosixPath(relative).parent / 'chrome-sandbox').as_posix()
    # Never interpret an alternate or additional helper name as absence.
    aliases = [name for name in original if any('sandbox' in part.casefold() for part in PurePosixPath(name).parts[2:])]
    need(not aliases or aliases == [expected], 'UNEXPECTED_CHROMIUM_HELPER_LAYOUT')
    if aliases: need(original[expected]['type'] == 'file', 'CHROMIUM_HELPER_MUST_BE_REGULAR')
    return {'kind': 'shipped' if aliases else 'not-distributed', 'expectedRelative': expected,
            'inventorySha256': inventory_sha(original), 'inventoryEntries': len(original)}


def verify_chromium_tree(root, receipt, note=None):
    """Verify the complete sealed Chromium subtree, including proven absences."""
    root = Path(root); directory = root / 'chromium/cloakbrowser'
    expected = chromium_entries(receipt)
    need(directory.is_dir() and directory.resolve(strict=True) == directory and not directory.is_symlink(), 'REAL_CHROMIUM_CACHE_REQUIRED')
    actual = {}
    for parent, folders, files in os.walk(directory, followlinks=False):
        for name in [*folders, *files]:
            path = Path(parent) / name; relative = path.relative_to(root).as_posix()
            if note: note(path)
            if any('sandbox' in part.casefold() for part in PurePosixPath(relative).parts[2:]):
                need(relative in expected, 'UNDECLARED_CHROMIUM_HELPER_PATH')
            observed = path.lstat()
            if stat.S_ISLNK(observed.st_mode):
                target = os.readlink(path)
                need(not Path(target).is_absolute() and path.resolve(strict=True).is_relative_to(directory), 'CHROMIUM_LINK_ESCAPES_INVENTORY')
                actual[relative] = {'path': relative, 'type': 'link', 'target': target}
            elif stat.S_ISREG(observed.st_mode):
                value = hashlib.sha256()
                with path.open('rb') as stream:
                    for block in iter(lambda: stream.read(1024 * 1024), b''): value.update(block)
                actual[relative] = {'path': relative, 'type': 'file', 'sha256': value.hexdigest()}
            else: need(stat.S_ISDIR(observed.st_mode), 'CHROMIUM_SPECIAL_FILE_REJECTED')
    changed = sorted(name for name in set(actual) | set(expected) if actual.get(name) != expected.get(name))
    if changed and note: note(root / changed[0])
    need(not changed, 'CHROMIUM_CACHE_INVENTORY_MISMATCH')
    return {'sha256': inventory_sha(actual), 'entries': len(actual), 'complete': True}


def verify_receipts(source, copied, source_sha, target, relative, chrome_sha, helper_sha, helper_contract=None):
    for receipt in (source, copied):
        need(receipt['schemaVersion'] == 1 and receipt['task'] == 'xray-cross-platform' and receipt['platformKey'] == target
             and receipt['verification'] == 'owned-file-inventory-sha256', 'ENGINE_RECEIPT_IDENTITY_MISMATCH')
    origin, copy_origin = source['provenance'], copied['provenance']
    need(origin['verified'] is True and origin['source'] == 'fresh-production-bootstrap-system-route'
         and origin['userSettingsRead'] is False and origin['userProfilesRead'] is False, 'FRESH_SOURCE_RECEIPT_REQUIRED')
    need(copy_origin['verified'] is True and copy_origin['source'] == 'copied-owned-cache'
         and copy_origin['sourceReceiptSha256'] == source_sha, 'COPIED_RECEIPT_SOURCE_MISMATCH')
    engine = origin['engines']['cloakbrowser']; path = PurePosixPath(relative)
    need(engine['status'] == 'ready' and re.fullmatch(r'[0-9]+(?:\.[0-9]+){2,5}', engine['version'])
         and engine['binaryRelative'] == relative and engine['binarySha256'] == chrome_sha
         and path.parts[:2] == ('chromium', 'cloakbrowser') and engine['version'] in path.parts and path.name == 'chrome', 'EXACT_ENGINE_VERSION_AND_HASH_REQUIRED')
    contract = helper_asset_contract(source, copied, relative)
    if helper_sha is None:
        need(contract['kind'] == 'not-distributed' and helper_contract == contract, 'EXPLICIT_UPSTREAM_HELPER_ABSENCE_REQUIRED')
        release = engine.get('publicRelease', {})
        need(release.get('distribution') == 'public-github-archive' and re.fullmatch('[0-9a-f]{64}', release.get('archiveSha256', '')), 'VERIFIED_PUBLIC_ARCHIVE_REQUIRED_FOR_ABSENCE')
    else:
        need(contract['kind'] == 'shipped', 'DECLARED_HELPER_ASSET_REQUIRED')
    for receipt in (source, copied):
        entries = {item['path']: item for item in receipt['files']}
        need(len(entries) == len(receipt['files']), 'DUPLICATE_ENGINE_RECEIPT_ENTRY')
        selected = [(relative, chrome_sha)] + ([(contract['expectedRelative'], helper_sha)] if helper_sha is not None else [])
        for name, expected in selected:
            need(entries[name]['type'] == 'file' and entries[name]['sha256'] == expected, 'RECEIPT_BROWSER_OR_HELPER_HASH_MISMATCH')


def read_bounded(path, limit=8192):
    fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        data = os.read(fd, limit + 1)
        need(len(data) <= limit, 'BOUNDED_FILE_TOO_LARGE')
        return data
    finally: os.close(fd)


def read_text(path, limit=8192):
    return read_bounded(path, limit).decode('utf-8').strip()


def file_identity(path, expected_uid=None):
    fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
    try:
        observed = os.fstat(fd)
        need(stat.S_ISREG(observed.st_mode) and observed.st_nlink == 1, 'SINGLE_REGULAR_FILE_REQUIRED')
        if expected_uid is not None: need(observed.st_uid == observed.st_gid == expected_uid, 'FILE_OWNER_CHANGED')
        value = hashlib.sha256()
        while block := os.read(fd, 1024 * 1024): value.update(block)
        after = os.fstat(fd)
        need((observed.st_size, observed.st_mode, observed.st_uid, observed.st_gid, observed.st_mtime_ns, observed.st_ctime_ns)
             == (after.st_size, after.st_mode, after.st_uid, after.st_gid, after.st_mtime_ns, after.st_ctime_ns), 'FILE_CHANGED_DURING_IDENTITY_READ')
        return {'device': observed.st_dev, 'inode': observed.st_ino, 'bytes': observed.st_size,
                'uid': observed.st_uid, 'gid': observed.st_gid, 'mode': stat.S_IMODE(observed.st_mode),
                'mtimeNs': observed.st_mtime_ns, 'ctimeNs': observed.st_ctime_ns, 'sha256': value.hexdigest()}
    finally: os.close(fd)


def compiled_policy_proof(data, source_text, profile_name=PROFILE):
    """Bind a single serialized profile using the kernel's profile-hash recipe.

    AppArmor 4.0.1 SD tokens and Linux 7.0 aa_calc_profile_hash are retained in
    research/. Reject namespaces, extra profiles, unknown/truncated tokens and
    trailing bytes. Never infer ownership from an opaque attach string alone.
    """
    need(isinstance(data, bytes) and 0 < len(data) <= 2 * 1024 * 1024, 'COMPILED_POLICY_SIZE_INVALID')
    position = 0
    def take(size):
        nonlocal position
        need(type(size) is int and size >= 0 and position + size <= len(data), 'COMPILED_POLICY_TRUNCATED')
        result = data[position:position + size]; position += size; return result
    def number(size): return int.from_bytes(take(size), 'little')
    def text_token(code):
        need(number(1) == code, 'COMPILED_POLICY_TOKEN_MISMATCH')
        raw = take(number(2))
        need(raw and raw[-1:] == b'\0' and b'\0' not in raw[:-1], 'COMPILED_POLICY_STRING_INVALID')
        return raw[:-1].decode('utf-8')
    need(text_token(4) == 'version' and number(1) == 2, 'COMPILED_POLICY_HEADER_INVALID')
    version = take(4)
    start = position
    need(text_token(4) == 'profile' and number(1) == 7, 'SINGLE_COMPILED_PROFILE_REQUIRED')
    need(text_token(5) == profile_name, 'COMPILED_PROFILE_NAME_MISMATCH')
    stack = [8]; tokens = 0
    while stack:
        tokens += 1
        need(tokens <= 100000 and len(stack) <= 64, 'COMPILED_POLICY_STRUCTURE_LIMIT')
        code = number(1)
        if code in (0, 1, 2, 3): take((1, 2, 4, 8)[code])
        elif code in (4, 5):
            raw = take(number(2))
            need(raw and raw[-1:] == b'\0', 'COMPILED_POLICY_STRING_INVALID')
        elif code == 6: take(number(4))
        elif code in (7, 9, 11):
            if code == 11: take(2)
            stack.append({7: 8, 9: 10, 11: 12}[code])
        elif code in (8, 10, 12): need(code == stack.pop(), 'COMPILED_POLICY_STRUCTURE_MISMATCH')
        else: raise RuntimeError('COMPILED_POLICY_UNKNOWN_TOKEN')
    need(position == len(data), 'SINGLE_COMPILED_PROFILE_REQUIRED')
    return {'status': 'PASS_SINGLE_COMPILED_POLICY', 'profileName': profile_name, 'sourceTextSha256': sha(source_text),
            'compiledSha256': sha(data), 'compiledBytes': len(data), 'interfaceVersion': int.from_bytes(version, 'little'),
            'kernelProfileSha256': sha(version + data[start:]),
            'hashRecipe': 'Linux aa_calc_profile_hash: original interface u32 little-endian followed by exact serialized profile body'}


def exact_profile(state, attach, compiled, profile_name=None):
    expected = PROFILE if profile_name is None else profile_name
    need(state['loaded'] == [{'name': expected, 'mode': 'unconfined'}], 'EXACT_LIVE_PROFILE_REQUIRED')
    value = state['policy']
    need(value and value['name'] == expected and value['mode'] == 'unconfined' and value['attach'] in (attach, '<unknown>'), 'KERNEL_PROFILE_ATTACHMENT_MISMATCH')
    need(re.fullmatch(r'[0-9a-f]{64}', value['sha256']), 'KERNEL_PROFILE_HASH_REQUIRED')
    need(compiled['status'] == 'PASS_SINGLE_COMPILED_POLICY' and compiled['profileName'] == expected
         and value['sha256'] == compiled['kernelProfileSha256'], 'COMPILED_KERNEL_POLICY_HASH_MISMATCH')


class ProfileSpec:
    """Internal, frozen-code role specification; never deserialized from JSON."""
    def __init__(self, name, render):
        need(bool(re.fullmatch(r'multizen-cloakbrowser|multizen-xray-appimage-[0-9a-f-]{36}', name)), 'FIXED_PROFILE_ROLE_REQUIRED')
        self.name, self.path, self.render = name, Path('/etc/apparmor.d') / name, render


class RevisionLedger:
    """One lock holder owns every authorized namespace revision transition."""
    ORDER = [('add', 'electron'), ('add', 'product'), ('remove', 'product'),
             ('add', 'shared'), ('remove', 'shared'), ('remove', 'electron')]

    def __init__(self, root=None):
        self.expected = self.initial = None
        self.root = str(root) if root is not None else None
        self.active, self.entries = {}, []
        self.pending = None; self.aborting = False

    @staticmethod
    def identity(state): return {key: value for key, value in state.items() if key != 'revision'}

    def portable(self, value):
        if isinstance(value, str): return value.replace(self.root, '<repo>') if self.root else value
        if isinstance(value, list): return [self.portable(item) for item in value]
        if isinstance(value, dict): return {key: self.portable(item) for key, item in value.items()}
        return value

    def snapshot(self, revision=None, exclude=None):
        expected = self.expected if revision is None else revision
        result = {}
        for role, lease in self.active.items():
            if role == exclude: continue
            state = lease.ops.kernel_state()
            need(state['revision'] == expected, 'LEDGER_UNEXPECTED_NAMESPACE_REVISION')
            need(self.identity(state) == self.identity(lease.kernel)
                 and lease.ops.current_file_identity() == lease.owned_file, 'LEDGER_ACTIVE_PROFILE_CHANGED')
            result[role] = {'kernelIdentity': state, 'fileIdentity': lease.owned_file, 'compiledPolicy': lease.compiled}
        return result

    def begin(self, operation, lease):
        need(self.pending is None, 'LEDGER_OPERATION_ALREADY_PENDING')
        if not self.aborting:
            need(len(self.entries) < len(self.ORDER) and (operation, lease.role) == self.ORDER[len(self.entries)], 'LEDGER_OPERATION_OUT_OF_ORDER')
        else:
            need(operation == 'remove' and list(self.active)[-1:] == [lease.role], 'LEDGER_ABORT_REMOVAL_ORDER')
        current = lease.ops.kernel_state()
        if operation == 'add': need(current == lease.before, 'LEDGER_NEW_PROFILE_BASELINE_CHANGED')
        if self.expected is None:
            need(operation == 'add' and lease.role == 'electron' and not self.active, 'LEDGER_INITIAL_ROLE_REQUIRED')
            self.initial = self.expected = current['revision']
        need(current['revision'] == self.expected, 'LEDGER_UNEXPECTED_NAMESPACE_REVISION')
        before = self.snapshot()
        need((operation == 'add' and lease.role not in self.active) or
             (operation == 'remove' and self.active.get(lease.role) is lease), 'LEDGER_ROLE_GENERATION_MISMATCH')
        self.pending = {'operation': operation, 'role': lease.role, 'beforeRevision': self.expected, 'before': before}

    def commit(self, operation, lease, state):
        pending = self.pending
        need(pending and (pending['operation'], pending['role']) == (operation, lease.role), 'LEDGER_OPERATION_NOT_PENDING')
        revision = self.expected + 1
        need(state['revision'] == revision, 'LEDGER_MUTATION_NOT_EXACTLY_ONE_REVISION')
        self.snapshot(revision, exclude=lease.role if operation == 'remove' else None)
        if operation == 'add':
            need(lease.ready and lease.ops.current_file_identity() == lease.owned_file, 'LEDGER_NEW_PROFILE_NOT_VERIFIED')
            self.active[lease.role] = lease
        else:
            need(not state['loaded'] and state['policy'] is None and not lease.ops.profile_exists(), 'LEDGER_REMOVAL_NOT_VERIFIED')
            del self.active[lease.role]
        after = self.snapshot(revision)
        entry = self.portable({**pending, 'seq': len(self.entries) + 1, 'afterRevision': revision, 'after': after,
                 'profileName': lease.spec.name, 'attachPath': lease.attach,
                 'aborting': self.aborting, 'previousSha256': self.entries[-1]['sha256'] if self.entries else '0' * 64}
        )
        entry['sha256'] = sha(json.dumps(entry, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode())
        self.entries.append(entry); self.expected = revision; self.pending = None

    def cancel_absent(self, lease):
        if self.pending and self.pending['role'] == lease.role:
            state = lease.ops.kernel_state()
            need(state['revision'] == self.expected and not state['loaded'] and state['policy'] is None, 'LEDGER_LOAD_OUTCOME_UNKNOWN')
            self.snapshot(); self.pending = None

    def report(self):
        return {'status': 'PASS_POLICY_REVISION_LEDGER' if not self.aborting and self.pending is None and not self.active
                and [(v['operation'], v['role']) for v in self.entries] == self.ORDER else 'FAIL_POLICY_REVISION_LEDGER',
                'initialRevision': self.initial, 'finalRevision': self.expected, 'entries': self.entries,
                'activeRoles': list(self.active), 'pending': self.pending, 'globalPolicyChanged': False}


class PolicyLease:
    """The same lifecycle is exercised by pure fake-OS tests and the native worker."""
    def __init__(self, ops, attach, authority=None, role=None):
        self.ops, self.attach = ops, attach
        self.spec = getattr(ops, 'profile_spec', ProfileSpec(PROFILE, canonical_text))
        self.authority, self.role = authority, role
        need(authority is None or isinstance(authority, RevisionLedger) and role in ('electron', 'product', 'shared'), 'INTERNAL_REVISION_AUTHORITY_REQUIRED')
        self.before = self.owned_file = self.kernel = self.after_load = self.compiled = None
        self.observed = {}
        self.ready = False

    def start(self):
        if self.authority is None: self.ops.acquire_lock()
        else: self.ops.verify_lock()
        self.ops.verify_inputs()
        need(not self.ops.profile_exists(), 'PREEXISTING_PROFILE_FILE_REFUSED')
        self.before = self.ops.kernel_state()
        need(not self.before['loaded'] and self.before['policy'] is None, 'PREEXISTING_LOADED_PROFILE_REFUSED')
        body = self.spec.render(self.attach).encode('utf-8')
        self.compiled = self.ops.syntax_check(body)
        need(self.compiled['sourceTextSha256'] == sha(body), 'COMPILED_POLICY_SOURCE_MISMATCH')
        # Re-observe immediately before exclusive creation and add-only load.
        need(not self.ops.profile_exists() and self.ops.kernel_state() == self.before, 'PROFILE_STATE_CHANGED_BEFORE_CREATE')
        if self.authority: self.authority.begin('add', self)
        self.owned_file = self.ops.create_profile(body)
        self.ops.load_profile()
        current = self.ops.kernel_state()
        self.after_load = current
        exact_profile(current, self.attach, self.compiled, self.spec.name)
        need(current['revision'] == self.before['revision'] + 1, 'POLICY_REVISION_CHANGED_DURING_LOAD')
        self.kernel = current
        need(self.ops.current_file_identity() == self.owned_file, 'CREATED_PROFILE_IDENTITY_CHANGED')
        self.ready = True
        if self.authority: self.authority.commit('add', self, current)
        return {'status': 'ACTIVE_TASK_APPARMOR', 'preexistingFile': False, 'preexistingProfile': False,
                'attachPath': self.attach, 'fileIdentity': self.owned_file, 'kernelIdentity': self.kernel,
                'compiledPolicy': self.compiled, 'attachmentProof': 'Exact locally compiled policy hash; securityfs attach may be opaque'}

    def observe(self, pid, start):
        need(self.ready and type(pid) is int and pid > 1 and isinstance(start, str) and re.fullmatch(r'[1-9][0-9]*', start), 'SAVED_BROWSER_IDENTITY_REQUIRED')
        need(len(self.observed) < 64 or (pid, start) in self.observed, 'CHECKPOINT_OBSERVATION_LIMIT')
        if self.authority:
            need(self.authority.active.get(self.role) is self, 'LEDGER_ROLE_GENERATION_MISMATCH'); self.authority.snapshot()
        else: need(self.ops.current_file_identity() == self.owned_file and self.ops.kernel_state() == self.kernel, 'ACTIVE_POLICY_IDENTITY_CHANGED')
        observed = self.ops.observe_browser(pid, start)
        self.observed[(pid, start)] = observed
        return observed

    def cleanup(self):
        if self.owned_file is None:
            need(not self.ops.creation_started(), 'PARTIAL_PROFILE_CREATION_UNVERIFIED')
            if self.authority: self.authority.cancel_absent(self)
            return {'confirmed': True, 'profileMutated': False}
        need(self.ops.current_file_identity() == self.owned_file, 'CLEANUP_PROFILE_FILE_IDENTITY_CHANGED')
        current = self.ops.kernel_state()
        if self.kernel is None:
            # A failed add with an observable loaded profile is ambiguous. Never
            # retry it or infer that another writer's same-name policy is ours.
            need(current == self.before and not current['loaded'] and current['policy'] is None, 'LOAD_OUTCOME_OR_KERNEL_OWNERSHIP_UNKNOWN')
        else:
            if not self.authority: need(current == self.kernel, 'CLEANUP_KERNEL_POLICY_IDENTITY_CHANGED')
            need(all(self.ops.process_stopped(pid, start) for pid, start in self.observed), 'OBSERVED_BROWSER_STILL_RUNNING')
            need(not self.ops.active_attached(), 'ATTACHED_PROCESSES_STILL_RUNNING')
            if self.authority: self.authority.begin('remove', self)
            self.ops.unload_profile()
            after = self.ops.kernel_state()
            need(not after['loaded'] and after['policy'] is None and after['revision'] == current['revision'] + 1, 'PROFILE_UNLOAD_NOT_CONFIRMED')
        need(self.ops.current_file_identity() == self.owned_file, 'CLEANUP_PROFILE_FILE_REPLACED')
        self.ops.remove_profile()
        need(not self.ops.profile_exists(), 'PROFILE_FILE_REMOVAL_NOT_CONFIRMED')
        if self.authority:
            if self.kernel is None: self.authority.cancel_absent(self)
            else: self.authority.commit('remove', self, after)
        return {'confirmed': True, 'profileMutated': True, 'onlyOwnedFileRemoved': True,
                'kernelUnloaded': self.kernel is not None, 'observedBrowserCount': len(self.observed),
                'forcedBrowserTermination': False}


class NativeOps:
    @property
    def profile_spec(self): return getattr(self, '_profile_spec', None) or ProfileSpec(PROFILE, canonical_text)

    def __init__(self, request):
        self.request = request
        self.root, self.data = Path(request['root']), Path(request['userData'])
        self.attach = attach_for_user_data(str(self.root), str(self.data))
        self.chrome = Path(request['chrome'])
        self.lock_fd = self.profile_fd = None
        self.parser = Path('/usr/sbin/apparmor_parser')

    def acquire_lock(self):
        import fcntl
        need(sys.platform == 'linux' and os.geteuid() == 0, 'PRIVILEGED_NATIVE_LINUX_WORKER_REQUIRED')
        need(int(os.environ.get('SUDO_UID', '-1')) == self.request['requestingUid'] > 0, 'REQUESTING_RUNNER_UID_MISMATCH')
        parent = LOCK_PATH.parent.stat()
        need(parent.st_uid == 0 and stat.S_ISDIR(parent.st_mode), 'ROOT_LOCK_DIRECTORY_REQUIRED')
        self.lock_fd = os.open(LOCK_PATH, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        item = os.fstat(self.lock_fd)
        need(stat.S_ISREG(item.st_mode) and item.st_uid == item.st_gid == 0 and item.st_nlink == 1
             and stat.S_IMODE(item.st_mode) == 0o600 and item.st_size == 0, 'EXCLUSIVE_LOCK_FILE_INVALID')
        try: fcntl.flock(self.lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError: raise RuntimeError('CANONICAL_PROFILE_LOCK_BUSY')

    def verify_inputs(self):
        self.verify_lock()
        need(self.request['schemaVersion'] == 1 and self.root.resolve(strict=True) == self.root, 'CHECKPOINT_REQUEST_INVALID')
        need(self.request['target'] in ('linux-x64', 'linux-arm64'), 'NATIVE_LINUX_TARGET_REQUIRED')
        need(os.uname().machine == {'linux-x64': 'x86_64', 'linux-arm64': 'aarch64'}[self.request['target']], 'NATIVE_LINUX_ARCH_MISMATCH')
        need(self.data.resolve(strict=True) == self.data and self.chrome.resolve(strict=True) == self.chrome, 'TASK_PATH_SYMLINK_REFUSED')
        need(self.chrome.is_relative_to(self.data / 'chromium/cloakbrowser') and self.chrome.name == 'chrome', 'EXACT_COPIED_CHROME_REQUIRED')
        plain_absolute(str(self.chrome))
        installer = self.root / INSTALLER_RELATIVE
        need(installer.resolve(strict=True) == installer, 'INSTALLER_PATH_SYMLINK_REFUSED')
        verify_installer(read_bounded(installer, 65536))
        source_cache = Path(self.request['sourceCache'])
        need(source_cache.is_relative_to(self.root / 'scripts/xray-cross-platform') and source_cache.resolve(strict=True) == source_cache, 'TASK_SOURCE_CACHE_REQUIRED')
        source_receipt, copied_receipt = source_cache / 'engine-cache.json', self.data / 'engine-cache.json'
        source = json.loads(read_bounded(source_receipt, 8 * 1024 * 1024))
        copied = json.loads(read_bounded(copied_receipt, 8 * 1024 * 1024))
        relative = self.chrome.relative_to(self.data).as_posix()
        contract = helper_asset_contract(source, copied, relative)
        need(self.request['helperContract'] == contract, 'HELPER_ASSET_CONTRACT_CHANGED')
        helper = self.chrome.parent / 'chrome-sandbox'
        expected_files = {str(self.chrome), str(source_receipt), str(copied_receipt)}
        if contract['kind'] == 'shipped': expected_files.add(str(helper))
        need(len(self.request['files']) == len(expected_files) and {item['path'] for item in self.request['files']} == expected_files, 'EXACT_CHECKPOINT_INPUT_SET_REQUIRED')
        for item in self.request['files']:
            path = Path(item['path']); need(path.is_relative_to(self.root) and path.resolve(strict=True) == path, 'BOUND_FILE_OUTSIDE_CHECKOUT')
            need(file_identity(path) == item['identity'], 'BOUND_RECEIPT_OR_BROWSER_CHANGED')
            need(item['identity']['uid'] in (0, self.request['requestingUid']) and not (item['identity']['mode'] & 0o022), 'BOUND_FILE_OWNER_OR_MODE_INVALID')
        need(any(item['path'] == str(self.chrome) for item in self.request['files']), 'COPIED_CHROME_IDENTITY_MISSING')
        identities = {item['path']: item['identity'] for item in self.request['files']}
        verify_receipts(source, copied, identities[str(source_receipt)]['sha256'], self.request['target'], relative,
                        identities[str(self.chrome)]['sha256'], identities[str(helper)]['sha256'] if contract['kind'] == 'shipped' else None,
                        contract if contract['kind'] == 'not-distributed' else None)
        for tree, receipt in ((source_cache, source), (self.data, copied)):
            observed_inventory = verify_chromium_tree(tree, receipt)
            need(observed_inventory['sha256'] == contract['inventorySha256'] and observed_inventory['entries'] == contract['inventoryEntries'], 'BOUND_CHROMIUM_INVENTORY_CHANGED')
        preflight_path = Path(self.request['preflight'])
        need(preflight_path.is_relative_to(self.root / 'scripts/xray-cross-platform/evidence/m5')
             and preflight_path.resolve(strict=True) == preflight_path, 'BOUND_PREFLIGHT_SCOPE_REQUIRED')
        need(file_identity(preflight_path)['sha256'] == self.request['preflightSha256'], 'BOUND_PREFLIGHT_CHANGED')
        preflight = json.loads(read_bounded(preflight_path, 1024 * 1024))
        need(preflight['status'] == 'PASS_LINUX_SANDBOX_PREFLIGHT' and preflight['engineStrategy'] == 'scoped-apparmor'
             and preflight['usernsRoute'] == 'apparmor-restricted' and preflight['platformKey'] == self.request['target']
             and preflight['sourceCommit'] == self.request['sourceCommit'] and preflight['runId'] == self.request['runId']
             and preflight['runAttempt'] == self.request['runAttempt'], 'SAME_RUN_SCOPED_PREFLIGHT_REQUIRED')
        with self.chrome.open('rb') as stream: header = stream.read(64)
        need(header[:6] == b'\x7fELF\x02\x01' and int.from_bytes(header[18:20], 'little') == (62 if self.request['target'] == 'linux-x64' else 183), 'COPIED_CHROME_ELF_MISMATCH')
        release = dict(line.split('=', 1) for line in read_text('/etc/os-release').splitlines() if '=' in line)
        need(release.get('ID', '').strip('"') == 'ubuntu'
             and release.get('VERSION_ID', '').strip('"') == ('22.04' if self.request['target'] == 'linux-x64' else '24.04'), 'DECLARED_UBUNTU_REQUIRED')
        clone = Path('/proc/sys/kernel/unprivileged_userns_clone')
        need(not clone.exists() or read_text(clone) == '1', 'USERNS_CLONE_DISABLED_OR_UNKNOWN')
        need(read_text('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') == '1'
             and read_text('/sys/module/apparmor/parameters/enabled') == 'Y', 'APPARMOR_RESTRICTED_KERNEL_REQUIRED')
        need(read_text('/sys/module/apparmor/parameters/hash_policy') == 'Y', 'KERNEL_POLICY_HASH_CAPABILITY_REQUIRED')
        need(read_text('/proc/self/attr/current') == 'unconfined', 'ROOT_POLICY_NAMESPACE_CONTEXT_REQUIRED')
        parser = self.parser.resolve(strict=True); mode = parser.stat()
        need(stat.S_ISREG(mode.st_mode) and mode.st_uid == 0 and not (mode.st_mode & 0o022), 'ROOT_OWNED_PARSER_REQUIRED')
        directory = self.profile_spec.path.parent
        need(directory.resolve(strict=True) == directory and directory.stat().st_uid == 0 and not (directory.stat().st_mode & 0o022), 'ROOT_PROFILE_DIRECTORY_REQUIRED')

    def profile_exists(self):
        return os.path.lexists(self.profile_spec.path)

    def verify_lock(self):
        need(self.lock_fd is not None, 'OWNED_LOCK_DESCRIPTOR_REQUIRED')
        held, path = os.fstat(self.lock_fd), LOCK_PATH.lstat()
        need((held.st_dev, held.st_ino) == (path.st_dev, path.st_ino) and stat.S_ISREG(path.st_mode)
             and path.st_uid == path.st_gid == 0 and path.st_nlink == 1 and path.st_size == 0
             and stat.S_IMODE(path.st_mode) == 0o600, 'CANONICAL_PROFILE_LOCK_IDENTITY_CHANGED')

    def creation_started(self):
        return self.profile_fd is not None

    def kernel_state(self):
        self.verify_lock()
        revision = read_text(SECURITY / 'revision', 64)
        need(re.fullmatch(r'[0-9]+', revision), 'KERNEL_POLICY_REVISION_UNREADABLE')
        loaded = matching_loaded(read_text(SECURITY / 'profiles', 1024 * 1024), self.profile_spec.name)
        policies = []
        # These are kernel-provided policy directories, reached through the
        # kernel's documented magic policy symlink, never caller-supplied paths.
        for directory in (SECURITY / 'policy/profiles').iterdir():
            if read_text(directory / 'name') != self.profile_spec.name: continue
            item = directory.stat()
            policies.append({'directory': directory.name, 'device': item.st_dev, 'inode': item.st_ino,
                             **{name: read_text(directory / name) for name in ('name', 'mode', 'attach', 'sha256')}})
        need(len(policies) <= 1, 'KERNEL_PROFILE_IDENTITY_AMBIGUOUS')
        need(read_text(SECURITY / 'revision', 64) == revision, 'KERNEL_POLICY_CHANGED_DURING_READ')
        return {'revision': int(revision), 'loaded': loaded, 'policy': policies[0] if policies else None}

    def parser_command(self, arguments, data=None):
        # -K disables cache reads/writes; no persistent AppArmor cache is touched.
        self.verify_lock()
        if self.profile_fd is not None: os.lseek(self.profile_fd, 0, os.SEEK_SET)
        result = subprocess.run([str(self.parser), *arguments], input=data, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=12, check=False,
                                pass_fds=() if self.profile_fd is None else (self.profile_fd,))
        need(result.returncode == 0, 'APPARMOR_PARSER_' + ('SYNTAX' if '-Q' in arguments else 'ADD' if '-a' in arguments else 'REMOVE') + '_FAILED')

    def syntax_check(self, body):
        self.parser_command(['-Q', '-K'], body)
        # Compile reviewed text once without a kernel write. The identical byte
        # buffer is subsequently loaded with -B -a, so the expected kernel hash
        # is not a second, potentially different compilation of the input.
        self.verify_lock()
        child = subprocess.run([str(self.parser), '-S', '-K'], input=body, capture_output=True, timeout=12, check=False)
        need(child.returncode == 0, 'APPARMOR_PARSER_COMPILE_FAILED')
        self.compiled_bytes = child.stdout
        self.compiled_proof = compiled_policy_proof(self.compiled_bytes, body, self.profile_spec.name)
        return self.compiled_proof

    def create_profile(self, body):
        self.profile_fd = os.open(self.profile_spec.path, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        os.fchmod(self.profile_fd, 0o644)
        written = 0
        while written < len(body):
            count = os.write(self.profile_fd, body[written:])
            need(count > 0, 'PROFILE_WRITE_MADE_NO_PROGRESS')
            written += count
        os.fsync(self.profile_fd)
        result = self.current_file_identity()
        need(result['sha256'] == sha(body) and result['mode'] == 0o644, 'CREATED_PROFILE_BYTES_OR_MODE_MISMATCH')
        return result

    def current_file_identity(self):
        self.verify_lock()
        need(self.profile_fd is not None, 'OWNED_PROFILE_DESCRIPTOR_REQUIRED')
        held = os.fstat(self.profile_fd); current = file_identity(self.profile_spec.path, expected_uid=0)
        need((held.st_dev, held.st_ino) == (current['device'], current['inode']), 'PROFILE_PATH_REPLACED')
        return current

    def load_profile(self):
        need(self.current_file_identity()['sha256'] == self.compiled_proof['sourceTextSha256']
             and sha(self.compiled_bytes) == self.compiled_proof['compiledSha256'], 'COMPILED_POLICY_CHANGED_BEFORE_LOAD')
        self.parser_command(['-B', '-a', '-K'], self.compiled_bytes)

    def unload_profile(self):
        self.parser_command(['-R', '-K', '/proc/self/fd/' + str(self.profile_fd)])

    def remove_profile(self):
        self.current_file_identity()
        os.unlink(self.profile_spec.path)

    def observe_owned_main(self, pid, start):
        directory = Path('/proc') / str(pid)
        before = stat_identity(read_text(directory / 'stat'))
        need(before['start'] == start and before['state'] not in ('Z', 'X') and directory.stat().st_uid == self.request['requestingUid'], 'SAVED_BROWSER_IDENTITY_CHANGED')
        need(os.readlink(directory / 'exe') == str(self.chrome), 'SAVED_BROWSER_EXECUTABLE_CHANGED')
        expected = next(item['identity'] for item in self.request['files'] if item['path'] == str(self.chrome))
        need(file_identity(self.chrome) == expected, 'COPIED_BROWSER_BYTES_OR_IDENTITY_CHANGED')
        process_exe = (directory / 'exe').stat()
        need((process_exe.st_dev, process_exe.st_ino) == (expected['device'], expected['inode']), 'RUNNING_BROWSER_EXECUTABLE_REPLACED')
        verify_argv(read_bounded(directory / 'cmdline', 128 * 1024))
        label = read_text(directory / 'attr/current')
        after = stat_identity(read_text(directory / 'stat'))
        need(after['start'] == before['start'] and after['state'] not in ('Z', 'X'), 'BROWSER_CHANGED_DURING_OBSERVATION')
        return {'status': 'PASS_OWNED_MAIN_LAUNCH', 'pid': pid, 'start': start,
                'executableSha256': expected['sha256'], 'apparmorLabel': label, 'sandboxDisableSwitchPresent': False,
                'scope': 'Saved main identity and supplementary proc flags/label only; original launch and content confinement are separate'}

    def observe_browser(self, pid, start):
        result = self.observe_owned_main(pid, start)
        need(result['apparmorLabel'] == self.profile_spec.name + ' (unconfined)', 'BROWSER_NOT_ATTACHED_TO_TASK_PROFILE')
        return {**result, 'status': 'PASS_OWNED_CHROMIUM_APPARMOR_ATTACHMENT'}

    def process_stopped(self, pid, start):
        try: observed = stat_identity(read_text(Path('/proc') / str(pid) / 'stat'))
        except (FileNotFoundError, ProcessLookupError): return True
        return observed['start'] != start or observed['state'] in ('Z', 'X')

    def active_attached(self):
        active = []
        for path in Path('/proc').iterdir():
            if not path.name.isdigit(): continue
            try:
                observed = stat_identity(read_text(path / 'stat'))
                if observed['state'] in ('Z', 'X'): continue
                # Kernel threads have no userspace executable and cannot be an
                # attached task-owned Chromium process. Avoid their attr reads.
                os.readlink(path / 'exe')
                label = read_text(path / 'attr/current')
                if label.startswith(self.profile_spec.name + ' (') or label.startswith(self.profile_spec.name + '//'):
                    active.append(int(path.name))
            except (FileNotFoundError, ProcessLookupError): continue
        return active

    def close(self):
        for descriptor in (self.profile_fd, self.lock_fd):
            if descriptor is not None: os.close(descriptor)
        # The stable empty root-owned flock inode remains; unlinking it can
        # split the lock when another opener already holds the old inode.


def emit(value):
    print(json.dumps(value, separators=(',', ':')), flush=True)


class JsonLines:
    def __init__(self, stream):
        self.stream, self.buffer = stream, bytearray()

    def receive(self, deadline):
        while True:
            if b'\n' in self.buffer:
                line, _, rest = self.buffer.partition(b'\n'); self.buffer = bytearray(rest)
                need(len(line) <= 65536, 'CHECKPOINT_MESSAGE_TOO_LARGE')
                return json.loads(line)
            need(len(self.buffer) <= 65536, 'CHECKPOINT_MESSAGE_TOO_LARGE')
            remaining = deadline - time.monotonic()
            need(remaining > 0, 'CHECKPOINT_LEASE_TIMEOUT')
            ready, _, _ = select.select([self.stream], [], [], remaining)
            need(ready, 'CHECKPOINT_LEASE_TIMEOUT')
            data = os.read(self.stream.fileno(), 8192)
            if not data:
                need(not self.buffer, 'CHECKPOINT_PARTIAL_MESSAGE_AT_EOF')
                return {'op': 'eof'}
            self.buffer.extend(data)


def worker_main():
    need(sys.argv[1:] == ['--privileged-worker'] and sys.platform == 'linux' and os.geteuid() == 0, 'PRIVILEGED_WORKER_ENTRY_ONLY')
    reader = JsonLines(sys.stdin)
    request = reader.receive(time.monotonic() + 15)
    need(type(request.get('maxSeconds')) is int and 60 <= request['maxSeconds'] <= 2400, 'BOUNDED_LEASE_REQUIRED')
    ops = NativeOps(request); lease = PolicyLease(ops, ops.attach)
    report = {'schemaVersion': 1, 'status': 'FAIL', 'sourceCommit': request['sourceCommit'], 'runId': request['runId'],
              'runAttempt': request['runAttempt'], 'target': request['target'], 'globalUsernsPolicyChanged': False,
              'productionInstallerExecuted': False, 'observations': [], 'scope': 'One task-owned canonical AppArmor profile lifecycle'}
    def interrupted(_signal, _frame): raise RuntimeError('CHECKPOINT_INTERRUPTED')
    signal.signal(signal.SIGTERM, interrupted); signal.signal(signal.SIGINT, interrupted)
    released = False
    try:
        report['active'] = lease.start()
        emit({'event': 'ready', **report['active']})
        deadline = time.monotonic() + request['maxSeconds']
        while True:
            message = reader.receive(deadline)
            if message.get('op') == 'observe':
                try:
                    value = lease.observe(message.get('pid'), message.get('start'))
                    report['observations'] = list(lease.observed.values()); emit({'event': 'observed', **value})
                except Exception as error:
                    failures = report.setdefault('observationFailures', [])
                    need(len(failures) < 64, 'CHECKPOINT_OBSERVATION_FAILURE_LIMIT')
                    value = {'reasonCode': str(error) if isinstance(error, RuntimeError) else type(error).__name__}
                    failures.append(value)
                    # Keep the lease until the harness closes its browsers and
                    # releases it. A failed observation can never become PASS.
                    emit({'event': 'observation-failed', 'status': 'FAIL', **value})
            elif message.get('op') in ('release', 'eof'):
                released = message['op'] == 'release'
                if not released: report['reasonCode'] = 'CHECKPOINT_INPUT_CLOSED'
                break
            else: raise RuntimeError('CHECKPOINT_OPERATION_INVALID')
    except Exception as error:
        report['reasonCode'] = str(error) if isinstance(error, RuntimeError) else type(error).__name__
    finally:
        report['kernelBefore'] = lease.before
        report['kernelAfterLoad'] = lease.after_load
        report['compiledPolicy'] = lease.compiled
        try: report['cleanup'] = lease.cleanup()
        except Exception as error:
            report['cleanup'] = {'confirmed': False, 'reasonCode': str(error) if isinstance(error, RuntimeError) else type(error).__name__, 'unknownStatePreserved': True}
        finally: ops.close()
    if released and lease.ready and report['cleanup']['confirmed'] and 'reasonCode' not in report and not report.get('observationFailures'):
        report['status'] = 'PASS_TASK_APPARMOR_LIFECYCLE'
    emit({'event': 'finished', **report})
    return 0 if report['status'] == 'PASS_TASK_APPARMOR_LIFECYCLE' else 2


if __name__ == '__main__':
    raise SystemExit(worker_main())
