"""Specialize the reviewed M5 policy lease for one exact mounted Electron path.

No mutation on import. The parent passes frozen source to an isolated privileged
interpreter; the root worker never imports mutable workspace Python files.
"""
import importlib.util
import json
import os
from pathlib import Path
import re
import select
import signal
import stat
import subprocess
import sys
import time

if '_APPIMAGE_SUPPORT_SOURCE' in globals():
    common = {'__name__': 'appimage_inline_guards'}
    exec(compile(_APPIMAGE_SUPPORT_SOURCE, '<frozen-appimage-guards>', 'exec'), common)
    from types import SimpleNamespace
    S = SimpleNamespace(**common)
    ROOT = Path(_APPIMAGE_CHECKOUT_ROOT)
else:
    BASE = Path(__file__).resolve().parent
    ROOT = BASE.parents[3]
    spec = importlib.util.spec_from_file_location('appimage_policy_guards', BASE / 'support.py')
    S = importlib.util.module_from_spec(spec); spec.loader.exec_module(S)


def drop_reader_identity(uid, gid, system=os):
    """FUSE owner access requires all real/effective/saved IDs, not seteuid."""
    S.need(type(uid) is int and uid > 0 and type(gid) is int and gid >= 0, 'ORDINARY_MOUNT_OWNER_IDS_REQUIRED')
    system.setgroups([]); system.setresgid(gid, gid, gid); system.setresuid(uid, uid, uid)
    S.need(system.getresuid() == (uid, uid, uid) and system.getresgid() == (gid, gid, gid), 'FUSE_READER_IDENTITY_MISMATCH')


def read_as_owner(uid, operation):
    # An owner-only FUSE mount rejects saved root IDs too. Permanently drop all
    # IDs in a bounded read-only fork; the privileged parent never changes IDs.
    S.need(sys.platform == 'linux' and os.getresuid() == (0, 0, 0), 'ROOT_FUSE_READER_PARENT_REQUIRED')
    gid = int(os.environ['SUDO_GID'])
    S.need(uid == int(os.environ['SUDO_UID']) > 0, 'FUSE_READER_OWNER_MISMATCH')
    read_fd, write_fd = os.pipe()
    try: pid = os.fork()
    except BaseException:
        os.close(read_fd); os.close(write_fd); raise
    if pid == 0:
        try:
            for raw in os.listdir('/proc/self/fd'):
                descriptor = int(raw)
                if descriptor != write_fd:
                    try: os.close(descriptor)
                    except OSError: pass
            drop_reader_identity(uid, gid)
            value = {'ok': True, 'uid': list(os.getresuid()), 'gid': list(os.getresgid()), 'value': operation()}
        except BaseException as error:
            value = {'ok': False, 'errorType': type(error).__name__, 'error': str(error)[:2048]}
        try:
            data = json.dumps(value, ensure_ascii=False).encode()
            if len(data) > 32768: data = b'{"ok":false,"errorType":"Limit","error":"FUSE_READER_OUTPUT_TOO_LARGE"}'
            while data: data = data[os.write(write_fd, data):]
        finally: os._exit(0 if value.get('ok') else 2)
    os.close(write_fd); deadline = time.monotonic() + 20; data = bytearray(); finished = False
    failure = None; cleanup_failure = None; value = None
    try:
        while True:
            remaining = deadline - time.monotonic(); S.need(remaining > 0, 'FUSE_OWNER_READ_TIMEOUT')
            ready, _, _ = select.select([read_fd], [], [], remaining)
            S.need(ready, 'FUSE_OWNER_READ_TIMEOUT')
            chunk = os.read(read_fd, 8192)
            if not chunk: break
            data.extend(chunk); S.need(len(data) <= 32768, 'FUSE_OWNER_READ_OUTPUT_LIMIT')
        while time.monotonic() < deadline:
            child, status = os.waitpid(pid, os.WNOHANG)
            if child == pid: finished = True; break
            time.sleep(.01)
        S.need(finished, 'FUSE_OWNER_READER_EXIT_UNCONFIRMED')
        result = json.loads(data)
        if not result.get('ok'): raise RuntimeError('FUSE_OWNER_READ_FAILED: ' + result.get('errorType', '') + ': ' + result.get('error', ''))
        S.need(os.waitstatus_to_exitcode(status) == 0 and result['uid'] == [uid] * 3 and result['gid'] == [gid] * 3, 'FUSE_READER_RESULT_IDENTITY_MISMATCH')
        value = result['value']
    except BaseException as error: failure = error
    finally:
        os.close(read_fd)
        if not finished:
            # The unreaped fork PID is still our exact child, never a name scan.
            try: os.kill(pid, signal.SIGKILL)
            except ProcessLookupError: pass
            cleanup_deadline = time.monotonic() + 5
            while time.monotonic() < cleanup_deadline:
                child, _status = os.waitpid(pid, os.WNOHANG)
                if child == pid: finished = True; break
                time.sleep(.01)
            if not finished: cleanup_failure = 'FUSE_OWNER_READER_CLEANUP_UNCONFIRMED pid=' + str(pid)
    if failure: raise RuntimeError(str(failure) + ('; ' + cleanup_failure if cleanup_failure else '')) from failure
    if cleanup_failure: raise RuntimeError(cleanup_failure)
    return value


def worker_main():
    S.need(sys.platform == 'linux' and os.geteuid() == 0 and sys.argv[1:] == ['--mounted-worker'], 'PRIVILEGED_MOUNTED_WORKER_REQUIRED')
    native = {'__name__': 'appimage_reviewed_lease'}
    exec(compile(_APPIMAGE_BASE_SOURCE, '<frozen-reviewed-policy-lease>', 'exec'), native)
    reader = native['JsonLines'](sys.stdin)
    request = reader.receive(time.monotonic() + 15)
    S.need(type(request.get('maxSeconds')) is int and 60 <= request['maxSeconds'] <= 600, 'BOUNDED_MOUNTED_LEASE_REQUIRED')
    name = S.profile_name(request['taskRunId'])
    # Retain the canonical worker's same flock: mounted Electron is sequential
    # with CloakBrowser, never an overlapping independent namespace mutation.
    native.update(PROFILE=name, PROFILE_PATH=Path('/etc/apparmor.d') / name)
    native['canonical_text'] = lambda attach: S.policy_text(request['taskRunId'], attach)

    class Ops(native['NativeOps']):
        def __init__(self, value):
            self.request = value; self.root = ROOT; self.chrome = Path(value['executable']); self.data = self.chrome.parent
            self.attach = str(self.chrome); self.lock_fd = self.profile_fd = None; self.parser = Path('/usr/sbin/apparmor_parser')

        def as_owner(self, operation):
            owner = {'user_id=' + str(self.request['requestingUid']), 'group_id=' + os.environ['SUDO_GID']}
            S.need(int(os.environ['SUDO_UID']) == self.request['requestingUid'] and owner.issubset(self.request['mountIdentity']['superOptions']), 'FIXED_FUSE_OWNER_IDS_REQUIRED')
            current = S.owned_mount(S.mounts(Path('/proc/self/mountinfo').read_text()), str(self.chrome.parent), str(self.chrome.parent.parent), set())
            S.same_mount(self.request['mountIdentity'], current)
            return read_as_owner(self.request['requestingUid'], operation)

        def verify_inputs(self):
            self.verify_lock()
            canonical = Path('/etc/apparmor.d/multizen-cloakbrowser')
            S.need(not os.path.lexists(canonical), 'CANONICAL_CLOAK_PROFILE_NOT_RELEASED')
            loaded = native['read_text'](native['SECURITY'] / 'profiles', 1024 * 1024).splitlines()
            S.need(not any(line.startswith('multizen-cloakbrowser (') or line.startswith('multizen-cloakbrowser//') for line in loaded),
                   'CANONICAL_CLOAK_KERNEL_PROFILE_NOT_RELEASED')
            S.need(self.request['schemaVersion'] == 1 and self.request['root'] == str(ROOT)
                   and self.request['sourceCommit'] == _APPIMAGE_SOURCE_COMMIT, 'MOUNTED_POLICY_SOURCE_MISMATCH')
            target = self.request['target']
            S.need(target in S.TARGETS and os.uname().machine == S.TARGETS[target][0], 'NATIVE_MOUNTED_ARCH_REQUIRED')
            task = ROOT / 'apps/desktop/release/xray-appimage-installation' / self.request['taskRunId']
            temp = task / '挂载 路径'; image = task / 'AppImage 安装/MultiZen.AppImage'
            S.need(Path(self.request['image']) == image and self.chrome.parent.parent == temp
                   and re.fullmatch(r'[A-Za-z0-9@._-]+', self.chrome.name), 'EXACT_OWNED_MOUNTED_PATH_REQUIRED')
            current = S.owned_mount(S.mounts(Path('/proc/self/mountinfo').read_text()), str(self.chrome.parent), str(temp), set())
            S.same_mount(self.request['mountIdentity'], current)
            S.policy_text(self.request['taskRunId'], self.attach)
            self.as_owner(lambda: S.need(self.chrome.resolve(strict=True) == self.chrome, 'MOUNTED_EXECUTABLE_ALIAS_REFUSED'))
            S.need(len(self.request['files']) == 2 and {v['path'] for v in self.request['files']} == {str(image), str(self.chrome)}, 'EXACT_POLICY_INPUT_SET_REQUIRED')
            for item in self.request['files']:
                observed = self.as_owner(lambda: native['file_identity'](Path(item['path'])))
                S.need(observed == item['identity'] and observed['uid'] in (0, self.request['requestingUid'])
                       and not (observed['mode'] & 0o022), 'MOUNTED_POLICY_BOUND_FILE_CHANGED')
            self.as_owner(lambda: S.elf(self.chrome, target))
            release = dict(line.split('=', 1) for line in native['read_text']('/etc/os-release').splitlines() if '=' in line)
            S.need(release.get('ID', '').strip('"') == 'ubuntu' and release.get('VERSION_ID', '').strip('"') == S.TARGETS[target][1], 'DECLARED_UBUNTU_REQUIRED')
            clone = Path('/proc/sys/kernel/unprivileged_userns_clone')
            S.need(not clone.exists() or native['read_text'](clone) == '1', 'USERNS_CLONE_DISABLED')
            S.need(native['read_text']('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') == '1'
                   and native['read_text']('/sys/module/apparmor/parameters/enabled') == 'Y'
                   and native['read_text']('/sys/module/apparmor/parameters/hash_policy') == 'Y', 'OBSERVABLE_RESTRICTED_APPARMOR_REQUIRED')
            S.need(native['read_text']('/proc/self/attr/current') == 'unconfined', 'ROOT_POLICY_NAMESPACE_CONTEXT_REQUIRED')
            parser = self.parser.resolve(strict=True); mode = parser.stat()
            S.need(stat.S_ISREG(mode.st_mode) and mode.st_uid == 0 and not mode.st_mode & 0o022, 'ROOT_OWNED_PARSER_REQUIRED')
            directory = native['PROFILE_PATH'].parent; mode = directory.stat()
            S.need(directory.resolve(strict=True) == directory and mode.st_uid == 0 and not mode.st_mode & 0o022, 'ROOT_PROFILE_DIRECTORY_REQUIRED')

        def observe_browser(self, pid, start):
            result = self.as_owner(lambda: super(Ops, self).observe_browser(pid, start))
            return {**result, 'status': 'PASS_MOUNTED_ELECTRON_APPARMOR_ATTACHMENT',
                    'scope': 'Exact mounted Electron main PID/start/executable/kernel label; not a renderer sandbox claim'}

    ops = Ops(request); lease = native['PolicyLease'](ops, ops.attach)
    worker_identity = {'pid': os.getpid(), 'start': native['stat_identity'](native['read_text']('/proc/self/stat'))['start'],
                       'uid': os.getuid(), 'euid': os.geteuid()}
    report = {'schemaVersion': 1, 'status': 'FAIL', 'profile': name, 'sourceCommit': request['sourceCommit'],
              'target': request['target'], 'taskRunId': request['taskRunId'], 'globalPolicyChanged': False,
              'nestedPolicyChangesAllowed': False, 'observations': [], 'workerIdentity': worker_identity}
    def emit(value): print(json.dumps(value, ensure_ascii=False), flush=True)
    def interrupted(_signal, _frame): raise RuntimeError('MOUNTED_POLICY_INTERRUPTED')
    signal.signal(signal.SIGTERM, interrupted); signal.signal(signal.SIGINT, interrupted)
    released = False
    try:
        report['active'] = lease.start(); report['initialRevision'] = lease.before['revision']
        emit({'event': 'ready', 'profile': name, 'workerIdentity': worker_identity, **report['active']})
        deadline = time.monotonic() + request['maxSeconds']
        while True:
            message = reader.receive(deadline)
            if message.get('op') == 'observe':
                result = lease.observe(message.get('pid'), message.get('start'))
                report['observations'].append(result); emit({'event': 'observed', **result})
            elif message.get('op') in ('release', 'eof'):
                released = message['op'] == 'release'; break
            else: raise RuntimeError('MOUNTED_POLICY_OPERATION_INVALID')
    except Exception as error: report['reasonCode'] = str(error)
    finally:
        # Retain the compile/load boundary even if ownership verification fails.
        # Cleanup must not erase the evidence explaining an unknown outcome.
        report['kernelBefore'] = lease.before
        report['kernelAfterLoad'] = lease.after_load
        report['compiledPolicy'] = lease.compiled
        try:
            report['cleanup'] = lease.cleanup()
            if lease.before is not None: report['finalRevision'] = ops.kernel_state()['revision']
        except Exception as error:
            report['cleanup'] = {'confirmed': False, 'reasonCode': str(error), 'unknownStatePreserved': True}
        finally: ops.close()
    if released and lease.ready and report['cleanup']['confirmed'] and 'reasonCode' not in report:
        report['status'] = 'PASS_MOUNTED_ELECTRON_POLICY_LIFECYCLE'
    emit({'event': 'finished', **report})
    return 0 if report['status'] == 'PASS_MOUNTED_ELECTRON_POLICY_LIFECYCLE' else 2


class Controller:
    def __init__(self, request, output_directory):
        base_path = ROOT / 'scripts/xray-cross-platform/m5/linux/apparmor-policy.py'
        base_source = base_path.read_text(encoding='utf-8')
        own_source = Path(__file__).read_text(encoding='utf-8')
        support_source = (BASE / 'support.py').read_text(encoding='utf-8')
        namespace = {'__name__': 'appimage_parent_policy_api'}; exec(compile(base_source, str(base_path), 'exec'), namespace)
        program = '_APPIMAGE_BASE_SOURCE=' + repr(base_source) + '\n_APPIMAGE_SUPPORT_SOURCE=' + repr(support_source)
        program += '\n_APPIMAGE_CHECKOUT_ROOT=' + repr(str(ROOT)) + '\n_APPIMAGE_SOURCE_COMMIT=' + repr(request['sourceCommit']) + '\n' + own_source
        self.finished = None; self.active = None; self.child = None
        self.errors = (output_directory / 'mounted-policy.stderr.log').open('xb')
        try:
            self.protocol = (output_directory / 'mounted-policy.protocol.jsonl').open('x', encoding='utf-8')
            self.child = subprocess.Popen(['/usr/bin/sudo', '-n', '--', '/usr/bin/python3', '-I', '-u', '-c', program, '--mounted-worker'],
                                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.errors, start_new_session=True)
            self.reader = namespace['JsonLines'](self.child.stdout)
        except Exception:
            self.errors.close()
            if hasattr(self, 'protocol'): self.protocol.close()
            raise
        self.request = request

    def receive(self, deadline):
        message = self.reader.receive(deadline)
        self.protocol.write(json.dumps(message, ensure_ascii=False) + '\n'); self.protocol.flush()
        if message.get('event') == 'finished': self.finished = message
        return message

    def start(self):
        self.send(self.request)
        response = self.receive(time.monotonic() + 60)
        S.need(response.get('event') == 'ready', 'MOUNTED_POLICY_NOT_READY')
        self.active = response

    def send(self, message):
        self.child.stdin.write((json.dumps(message, ensure_ascii=False) + '\n').encode('utf-8')); self.child.stdin.flush()

    def observe(self, pid, start):
        self.send({'op': 'observe', 'pid': pid, 'start': start})
        reply = self.receive(time.monotonic() + 30)
        S.need(reply.get('event') == 'observed' and reply.get('status') == 'PASS_MOUNTED_ELECTRON_APPARMOR_ATTACHMENT', 'MOUNTED_POLICY_OBSERVATION_FAILED')
        return reply

    def close(self):
        try:
            if self.finished is None:
                if self.child.poll() is None:
                    try: self.send({'op': 'release'})
                    except (BrokenPipeError, OSError): pass
                # Startup may have timed out before a delayed ready response.
                # Keep every response, including a failed worker's final receipt.
                deadline = time.monotonic() + 45
                while self.finished is None:
                    response = self.receive(deadline)
                    S.need(response.get('event') in ('ready', 'observed', 'finished'), 'MOUNTED_POLICY_FINAL_REPORT_MISSING')
            S.need(self.finished.get('event') == 'finished', 'MOUNTED_POLICY_FINAL_REPORT_MISSING')
            if self.active:
                S.need(self.finished.get('workerIdentity') == self.active.get('workerIdentity'), 'MOUNTED_POLICY_WORKER_IDENTITY_CHANGED')
            self.child.wait(timeout=10)
            S.need(self.child.returncode == 0 and self.finished.get('status') == 'PASS_MOUNTED_ELECTRON_POLICY_LIFECYCLE'
                   and self.finished['cleanup']['confirmed'], 'MOUNTED_POLICY_CLEANUP_UNCONFIRMED')
            return self.finished
        finally:
            if self.child.stdin:
                try: self.child.stdin.close()
                except (BrokenPipeError, OSError): pass
            try: self.child.wait(timeout=10)
            except subprocess.TimeoutExpired: pass  # Preserve unknown privileged state; never orphan it by killing sudo.
            if self.child.poll() is not None and self.child.stdout: self.child.stdout.close()
            self.protocol.close()
            self.errors.close()

    def cleanup_confirmed(self):
        return bool(self.finished and self.finished.get('cleanup', {}).get('confirmed') and self.child.poll() is not None)


if __name__ == '__main__':
    raise SystemExit(worker_main())
