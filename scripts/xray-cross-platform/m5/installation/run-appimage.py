"""Actual read-only AppImage mount and desktop-equivalent product cold start.

Consumes one normal unified package output (AppImage plus unpacked candidate).
Never extracts AppImage as a substitute, installs prerequisites or alters sysctl.
"""
import argparse
import ctypes.util
import importlib.util
import json
import os
from pathlib import Path
import platform
import re
import select
import shutil
import signal
import stat
import subprocess
import sys
import time
import uuid

BASE = Path(__file__).resolve().parent
ROOT = BASE.parents[3]
DESKTOP = ROOT / 'apps/desktop'


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module); return module


S = load('appimage_guards', BASE / 'support.py')
MAC = load('appimage_inventory', ROOT / 'scripts/xray-cross-platform/m4/installation/run-macos.py')
POLICY = load('appimage_mounted_policy', BASE / 'mounted-policy.py')
need, digest = S.need, S.digest
FORBIDDEN_ENV = {'APPIMAGE_EXTRACT_AND_RUN', 'APPIMAGE_EXIT_AFTER_INSTALL', 'APPIMAGE_SILENT_INSTALL',
                 'CHROME_DEVEL_SANDBOX', 'ELECTRON_DISABLE_SANDBOX', 'NODE_OPTIONS', 'NODE_PATH', 'DEBUG'}


def portable(value):
    if isinstance(value, str): return value.replace(str(ROOT), '<repo>')
    if isinstance(value, list): return [portable(v) for v in value]
    if isinstance(value, dict): return {k: portable(v) for k, v in value.items()}
    return value


def write(path, value):
    path.write_text(json.dumps(portable(value), indent=2, ensure_ascii=False) + '\n', encoding='utf-8')


def smoke_paths(output):
    paths = {'outer': output, 'product': output.parent / 'product-smoke.json',
             'environment': output.parent / 'mounted-environment.json'}
    need(len({path.absolute() for path in paths.values()}) == len(paths), 'SMOKE_REPORT_PATH_COLLISION')
    return paths


def check_context(candidate):
    key = candidate['platformKey']
    need(sys.platform == 'linux' and key in S.TARGETS and os.geteuid() > 0
         and platform.machine() == S.TARGETS[key][0], 'ORDINARY_NATIVE_LINUX_REQUIRED')
    need(os.environ.get('GITHUB_ACTIONS') == 'true' and os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted'
         and os.environ.get('RUNNER_OS') == 'Linux' and os.environ.get('RUNNER_ARCH') == key.split('-')[1].upper(), 'DISPOSABLE_NATIVE_HOSTED_RUNNER_REQUIRED')
    need(os.environ.get('PRODUCT_PHASE') == 'm5' and os.environ.get('PRODUCT_PLATFORM') == key, 'EXPLICIT_M5_APPIMAGE_JOB_REQUIRED')
    need(Path(os.environ.get('GITHUB_WORKSPACE', '/nonexistent')).resolve() == ROOT, 'CHECKOUT_ROOT_MISMATCH')
    need(os.environ.get('GITHUB_RUN_ID', '').isdigit() and os.environ.get('GITHUB_RUN_ATTEMPT', '').isdigit(), 'CI_RUN_IDENTITY_REQUIRED')
    need(re.fullmatch(r'desktop-[0-9a-f]{32}', os.environ.get('XRAY_M5_SESSION_ID', '')), 'SAME_PRIVATE_SESSION_ID_REQUIRED')
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True, timeout=5).strip()
    need(commit == candidate['sourceCommit'] == os.environ.get('GITHUB_SHA'), 'EXACT_CANDIDATE_COMMIT_REQUIRED')
    release = dict(line.split('=', 1) for line in Path('/etc/os-release').read_text().splitlines() if '=' in line)
    need(release.get('ID', '').strip('"') == 'ubuntu' and release.get('VERSION_ID', '').strip('"') == S.TARGETS[key][1], 'DECLARED_UBUNTU_REQUIRED')
    need(not any(os.environ.get(key) for key in FORBIDDEN_ENV), 'UNSAFE_INHERITED_ENVIRONMENT_REFUSED')


def fuse_prerequisites():
    device = Path('/dev/fuse')
    need(device.exists() and stat.S_ISCHR(device.stat().st_mode)
         and os.access(device, os.R_OK | os.W_OK), 'ACCESSIBLE_FUSE_DEVICE_REQUIRED')
    library = ctypes.util.find_library('fuse')
    need(library and library.endswith('.so.2'), 'APPIMAGE_FUSE2_LIBRARY_REQUIRED')
    tool = next((Path(p) for p in ('/usr/bin/fusermount3', '/usr/bin/fusermount', '/bin/fusermount') if Path(p).is_file()), None)
    need(tool and os.access(tool, os.X_OK), 'FUSE_UNMOUNTER_REQUIRED')
    return {'status': 'PASS_FUSE_PREREQUISITES', 'device': '/dev/fuse', 'library': library,
            'unmounter': str(tool), 'scope': 'Read-only prerequisites; actual mount remains separately required'}


def table(): return S.mounts(Path('/proc/self/mountinfo').read_text())


def runtime_fd_snapshot(saved, mount_id):
    """Metadata only for two already saved task-runtime PIDs; never FD data."""
    need(sys.platform == 'linux' and os.geteuid() == saved['uid'] > 0 and S.same_process(saved), 'OWNED_RUNTIME_FD_INSPECTION_REQUIRED')
    directory = Path('/proc') / str(saved['pid']); descriptors = list((directory / 'fd').iterdir())
    need(len(descriptors) <= 256, 'BOUNDED_RUNTIME_DESCRIPTOR_SET_REQUIRED')
    pipes, mounted = [], []; deadline = time.monotonic() + 5
    for descriptor in descriptors:
        need(time.monotonic() < deadline, 'RUNTIME_FD_INSPECTION_TIMEOUT')
        if not descriptor.name.isdigit(): continue
        try:
            with (directory / 'fdinfo' / descriptor.name).open() as stream: raw = stream.read(4097)
            need(len(raw) <= 4096, 'RUNTIME_FDINFO_TOO_LARGE')
            fields = dict(line.split(':', 1) for line in raw.splitlines() if ':' in line)
            value = descriptor.stat(); flags = int(fields['flags'].strip(), 8)
            row = {'fd': int(descriptor.name), 'device': value.st_dev, 'inode': value.st_ino, 'uid': value.st_uid,
                   'access': flags & os.O_ACCMODE, 'mountId': int(fields['mnt_id'].strip()), 'directory': stat.S_ISDIR(value.st_mode)}
            if stat.S_ISFIFO(value.st_mode) and os.readlink(descriptor) == 'pipe:[' + str(value.st_ino) + ']': pipes.append(row)
            if row['mountId'] == mount_id: mounted.append(row)
        except (FileNotFoundError, ProcessLookupError): continue
    need(S.same_process(saved), 'RUNTIME_IDENTITY_CHANGED_DURING_FD_AUDIT')
    return {'pipes': pipes, 'mounted': mounted}


def select_runtime_keepalive(controller, daemon, mount_id, mount_root, uid):
    held = controller['mounted']
    need(len(held) == 1 and held[0]['fd'] == 1023 and held[0]['mountId'] == mount_id and held[0]['directory'] and held[0]['access'] == os.O_RDONLY
         and (held[0]['device'], held[0]['inode']) == mount_root, 'EXACT_RUNTIME_MOUNT_ROOT_FD_REQUIRED')
    need(daemon['mounted'] == [], 'DAEMON_MOUNT_REFERENCE_REFUSED')
    pairs = [(read, write) for read in controller['pipes'] for write in daemon['pipes']
             if read['access'] == os.O_RDONLY and write['access'] == os.O_WRONLY
             and read['uid'] == write['uid'] == uid
             and (read['device'], read['inode']) == (write['device'], write['inode'])]
    need(len(pairs) == 1, 'UNIQUE_OWNED_RUNTIME_KEEPALIVE_REQUIRED')
    return pairs[0]


class RuntimeKeepalive:
    def __init__(self, controller, runtimes, mount):
        self.controller, self.runtimes, self.mount = controller, runtimes, mount
        self.fd = None; self.evidence = {'status': 'REFUSED', 'metadataOnly': True, 'contentRead': False, 'contentWritten': False}

    def acquire(self):
        need(sys.platform == 'linux' and os.geteuid() == self.controller['uid'] > 0, 'ORDINARY_RUNTIME_OWNER_REQUIRED')
        others = [row for row in self.runtimes if (row['pid'], row['start']) != (self.controller['pid'], self.controller['start'])]
        need(len(self.runtimes) == 2 and len(others) == 1, 'EXACT_CONTROLLER_AND_DAEMON_REQUIRED')
        self.daemon = others[0]
        need(all(row['uid'] == self.controller['uid'] and row['device'] == self.controller['device']
                 and row['inode'] == self.controller['inode'] and S.same_process(row) for row in self.runtimes), 'SAME_OWNED_RUNTIME_BINARY_REQUIRED')
        root = Path(self.mount['mountpoint']).stat()
        first = runtime_fd_snapshot(self.controller, self.mount['id']); second = runtime_fd_snapshot(self.daemon, self.mount['id'])
        self.reader, self.writer = select_runtime_keepalive(first, second, self.mount['id'], (root.st_dev, root.st_ino), os.geteuid())
        self.evidence.update(controller=self.controller, daemon=self.daemon, mountRootDescriptor=first['mounted'][0],
                             reader=self.reader, writer=self.writer)
        # Open only the uniquely matched read end. NONBLOCK prevents an open
        # race from hanging, CLOEXEC prevents inheritance by fusermount.
        self.fd = os.open('/proc/' + str(self.controller['pid']) + '/fd/' + str(self.reader['fd']), os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
        try: self.verify(); need(S.same_process(self.controller), 'CONTROLLER_CHANGED_BEFORE_KEEPALIVE_ACK')
        except Exception:
            os.close(self.fd); self.fd = None; raise
        self.evidence.update(status='HELD_EXACT_RUNTIME_READ_PIPE', readOnly=True, closeOnExec=True)

    def verify(self):
        import fcntl
        need(self.fd is not None and S.same_process(self.daemon), 'SAVED_FUSE_DAEMON_NOT_RUNNING')
        value = os.fstat(self.fd)
        need(stat.S_ISFIFO(value.st_mode) and value.st_uid == self.controller['uid']
             and (value.st_dev, value.st_ino) == (self.reader['device'], self.reader['inode'])
             and fcntl.fcntl(self.fd, fcntl.F_GETFL) & os.O_ACCMODE == os.O_RDONLY
             and not os.get_inheritable(self.fd), 'READONLY_KEEPALIVE_COPY_IDENTITY_CHANGED')
        current = runtime_fd_snapshot(self.daemon, self.mount['id'])
        need(self.writer in current['pipes'], 'DAEMON_KEEPALIVE_WRITER_CHANGED')

    def release_after_unmount(self):
        need(not any(row['id'] == self.mount['id'] or row['mountpoint'] == self.mount['mountpoint'] for row in table()), 'KEEPALIVE_RELEASE_BEFORE_UNMOUNT_REFUSED')
        need(self.fd is not None, 'KEEPALIVE_NOT_HELD')
        os.close(self.fd); self.fd = None
        self.evidence.update(status='RELEASED_AFTER_NORMAL_UNMOUNT', releasedAfterNormalUnmount=True)


def normal_fuse_unmount(expected, tool):
    """Unmount the exact live lease normally before stopping its daemon."""
    record = {'name': 'normal-owned-fuse-unmount', 'argv': [tool, '-u', '--', expected['mountpoint']],
              'exitCode': None, 'stdout': '', 'stderr': '', 'forced': False, 'lazy': False}
    try:
        current = [row for row in table() if row['id'] == expected['id'] or row['mountpoint'] == expected['mountpoint']]
        S.need(len(current) == 1, 'OWNED_MOUNT_NOT_PRESENT_BEFORE_UNMOUNT'); S.same_mount(expected, current[0])
        record['before'] = current[0]
        result = subprocess.run(record['argv'], capture_output=True, timeout=15, text=True)
        record.update(exitCode=result.returncode, stdout=result.stdout[-8192:], stderr=result.stderr[-8192:])
        after = [row for row in table() if row['id'] == expected['id'] or row['mountpoint'] == expected['mountpoint']]
        record['after'] = after
        need(result.returncode == 0, 'EXACT_FUSE_UNMOUNT_FAILED')
        need(not after, 'MOUNT_REMOVAL_UNCONFIRMED')
        record['confirmed'] = True
        return record
    except Exception as error:
        record.update(confirmed=False, errorType=type(error).__name__, error=str(error))
        if isinstance(error, subprocess.TimeoutExpired):
            record['stderr'] = (error.stderr or b'')[-8192:].decode('utf-8', errors='replace') if isinstance(error.stderr, bytes) else (error.stderr or '')[-8192:]
        error.unmount_record = record
        raise


def read_line(stream, timeout):
    deadline = time.monotonic() + timeout; data = bytearray()
    while time.monotonic() < deadline:
        ready, _, _ = select.select([stream], [], [], max(0, deadline - time.monotonic()))
        if not ready: break
        part = os.read(stream.fileno(), 1)
        need(part, 'CONTROLLER_STDOUT_CLOSED')
        if part == b'\n': return data.decode('utf-8')
        data.extend(part); need(len(data) <= 8192, 'BOUNDED_CONTROL_LINE_REQUIRED')
    raise RuntimeError('CONTROLLER_READY_TIMEOUT')


def same_image_processes(image):
    expected = image.stat(); result = []
    for directory in Path('/proc').iterdir():
        if not directory.name.isdigit(): continue
        try:
            if directory.stat().st_uid != os.geteuid(): continue
            observed = (directory / 'exe').stat()
            if (observed.st_dev, observed.st_ino) == (expected.st_dev, expected.st_ino):
                result.append(S.process_identity(int(directory.name)))
        except (FileNotFoundError, ProcessLookupError): continue
        except PermissionError: continue  # Never signal an unobserved process.
    return result


def regular(path):
    value = path.lstat(); need(stat.S_ISREG(value.st_mode) and not path.is_symlink(), 'REGULAR_INPUT_REQUIRED'); return value


def file_metadata(path):
    value = regular(path)
    return {'device': value.st_dev, 'inode': value.st_ino, 'bytes': value.st_size,
            'mode': stat.S_IMODE(value.st_mode), 'uid': value.st_uid, 'gid': value.st_gid}


class Verifier:
    def __init__(self, options):
        self.options = options
        self.candidate_path = S.path_in(ROOT / 'scripts/xray-cross-platform', options.candidate.resolve())
        self.candidate = S.read(self.candidate_path); check_context(self.candidate)
        self.fuse = fuse_prerequisites()
        self.key = self.candidate['platformKey']; self.source = S.candidate_path(ROOT, self.candidate['executable']).parent
        self.name = Path(self.candidate['executable']).name
        need(re.fullmatch(r'[A-Za-z0-9@._-]+', self.name), 'CANDIDATE_EXECUTABLE_NAME_INVALID')
        need(S.candidate_path(ROOT, self.candidate['resourceDirectory']) == self.source / 'resources/xray', 'CANDIDATE_LAYOUT_MISMATCH')
        self.files = {'executableSha256': self.source / self.name, 'appAsarSha256': self.source / 'resources/app.asar',
            'runtimeManifestSha256': self.source / 'resources/xray/manifest.runtime.json', 'coreSha256': self.source / 'resources/xray/xray',
            'hostSha256': self.source / 'resources/xray/xray-host',
            'packagedSqliteSha256': self.source / 'resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node'}
        for field, path in self.files.items(): regular(path); need(digest(path) == self.candidate[field], 'FROZEN_CANDIDATE_FILE_CHANGED_' + field)
        manifest = S.read(self.files['runtimeManifestSha256'])
        need(manifest['schemaVersion'] == 2 and manifest['platformKey'] == self.key
             and manifest['sourceCommit'] == self.candidate['sourceCommit'] and manifest['core']['sha256'] == self.candidate['coreSha256']
             and manifest['host']['sha256'] == self.candidate['hostSha256'], 'NATIVE_MANIFEST_BINDING_REQUIRED')
        S.elf(self.files['executableSha256'], self.key); S.elf(self.files['coreSha256'], self.key); S.elf(self.files['hostSha256'], self.key)
        receipt = S.candidate_path(ROOT, self.candidate['packageReceipt']); packaged = S.read(receipt)
        entry = S.read(receipt.parents[1] / 'entry-receipt.json')
        need(packaged['status'] == 'VERIFIED_PACKAGE_RESOURCES' and packaged['platformKey'] == self.key
             and packaged['resourceDirectory'] == self.candidate['resourceDirectory'] and packaged['sourceCommit'] == self.candidate['sourceCommit'], 'PACKAGE_RECEIPT_MISMATCH')
        need(entry['status'] == 'PASS_PACKAGE_ENTRY' and entry['target'] == self.key and entry['publish'] == 'never'
             and entry['nativeRebuild'] == 'native-rebuild.json' and entry['isolatedApp'] != 'caller-supplied-validated-stage',
             'UNIFIED_NORMAL_NONPUBLISHING_PACKAGE_REQUIRED')
        output = self.source.parent
        images = list(output.glob('*.AppImage')); need(len(images) == 1, 'ONE_CURRENT_OUTPUT_APPIMAGE_REQUIRED')
        self.source_image = images[0]; regular(self.source_image); S.elf(self.source_image, self.key, appimage=True)
        self.source_image_identity = file_metadata(self.source_image)
        self.original = MAC.inventory(self.source); self.original_hash = MAC.inventory_hash(self.original)
        self.original_permissions = self.permissions()
        self.image_sha = digest(self.source_image); self.candidate_sha = digest(self.candidate_path)
        self.output = S.path_in(ROOT / 'scripts/xray-cross-platform', options.output.absolute())
        need(not self.output.exists(), 'NEW_TASK_REPORT_REQUIRED'); self.output.parent.mkdir(parents=True, exist_ok=True)
        self.task_id = str(uuid.uuid4()); self.task = DESKTOP / 'release/xray-appimage-installation' / self.task_id
        self.task.mkdir(parents=True, exist_ok=False, mode=0o700)
        self.temp = self.task / '挂载 路径'; self.temp.mkdir(mode=0o700)
        image_dir = self.task / 'AppImage 安装'; image_dir.mkdir(mode=0o700)
        self.image = image_dir / 'MultiZen.AppImage'; shutil.copyfile(self.source_image, self.image); self.image.chmod(0o555)
        self.image_identity = file_metadata(self.image)
        need(digest(self.image) == self.image_sha, 'INSTALLED_APPIMAGE_COPY_MISMATCH')
        self.node = Path(options.node).resolve(); regular(self.node)
        node = json.loads(subprocess.check_output([str(self.node), '-p', 'JSON.stringify({version:process.version,platform:process.platform,arch:process.arch})'], text=True, timeout=10))
        need(node == {'version': 'v22.23.5', 'platform': 'linux', 'arch': self.key.split('-')[1]}, 'PINNED_NATIVE_NODE_REQUIRED')
        self.before_mounts = {v['id'] for v in table()}; self.mount = None; self.controller = None; self.runtime_processes = []
        self.mount_errors = None; self.policy = None; self.product_record = None; self.policy_cleanup_confirmed = True
        self.matrix_cleanup_confirmed = True
        self.report = {'schemaVersion': 1, 'status': 'RUNNING', 'platformKey': self.key, 'sourceCommit': self.candidate['sourceCommit'],
            'runId': os.environ['GITHUB_RUN_ID'], 'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'], 'sessionId': os.environ.get('XRAY_M5_SESSION_ID'),
            'candidateSha256': self.candidate_sha, 'artifactSha256': self.image_sha, 'sourceInventorySha256': self.original_hash,
            'packageReceiptSha256': digest(receipt), 'packageEntryReceiptSha256': digest(receipt.parents[1] / 'entry-receipt.json'),
            'taskRunId': self.task_id, 'checks': [], 'cleanupErrors': [], 'commands': [],
            'fusePrerequisites': self.fuse, 'appImageDualBrowserAcceptance': False,
            'scope': 'Actual read-only FUSE mount and AppRun cold start; explicit dual-browser mode additionally requires original ordinary22/shared9, engine sandboxes and coordinated cleanup; no release-trust or UI-renderer-sandbox acceptance'}
        self.frozen_sources = {p.relative_to(ROOT).as_posix(): digest(p) for p in [Path(__file__), BASE / 'support.py', BASE / 'mounted-policy.py',
            BASE / 'smoke-mounted.mjs', BASE / 'budgets.py', BASE / 'research/AppRun-5.0.0-alpha.10.sh',
            ROOT / 'scripts/xray-cross-platform/m5/linux/apparmor-policy.py',
            ROOT / 'scripts/xray-cross-platform/m4/installation/run-macos.py',
            ROOT / 'scripts/xray-cross-platform/m4/product/support.mjs', BASE / 'research/sources.json',
            ROOT / 'apps/desktop/scripts/xray/tests/product-package-smoke.mjs']}

    def permissions(self):
        result = {}
        for row in self.original:
            value = (self.source / row['path']).lstat()
            result[row['path']] = {'mode': stat.S_IMODE(value.st_mode), 'uid': value.st_uid, 'gid': value.st_gid}
        return result

    def verify_mount(self):
        need(self.mount is not None, 'MOUNT_NOT_READY')
        current = S.owned_mount(table(), self.mount['mountpoint'], str(self.temp), self.before_mounts)
        S.same_mount(self.mount, current)
        need(file_metadata(self.image) == self.image_identity and digest(self.image) == self.image_sha, 'ACTIVE_APPIMAGE_IDENTITY_OR_BYTES_CHANGED')

    def mount_image(self):
        need(not same_image_processes(self.image), 'IMAGE_PROCESS_PREEXISTS')
        environment = {**os.environ, 'TMPDIR': str(self.temp)}
        for name in ('APPDIR', 'APPIMAGE', 'ARGV0', 'TARGET_APPIMAGE'): environment.pop(name, None)
        self.mount_errors = (self.output.parent / 'mount.stderr.log').open('xb')
        self.controller = subprocess.Popen([str(self.image), '--appimage-mount'], env=environment,
            cwd=self.task, stdout=subprocess.PIPE, stderr=self.mount_errors, start_new_session=True)
        self.controller_identity = S.process_identity(self.controller.pid)
        path = read_line(self.controller.stdout, 30)
        self.mount = S.owned_mount(table(), path, str(self.temp), self.before_mounts)
        need(Path(path).resolve() == Path(path), 'MOUNT_PATH_ALIAS_REFUSED')
        self.runtime_processes = same_image_processes(self.image)
        need(any(v['pid'] == self.controller.pid and v['start'] == self.controller_identity['start'] for v in self.runtime_processes), 'MOUNT_RUNTIME_IDENTITY_UNOBSERVABLE')
        mounted = Path(path); actual = MAC.inventory(mounted)
        extras = S.compare_payload(self.original, actual, self.name)
        template = (BASE / 'research/AppRun-5.0.0-alpha.10.sh').read_text(encoding='utf-8')
        need((mounted / 'AppRun').read_bytes() == S.expected_apprun(template, self.name), 'UNAUDITED_APPRUN_BYTES_REFUSED')
        desktop = S.audit_desktop((mounted / (self.name + '.desktop')).read_text(), self.name)
        for field, path in self.files.items(): need(digest(mounted / path.relative_to(self.source)) == self.candidate[field], 'MOUNTED_CRITICAL_FILE_CHANGED_' + field)
        self.mounted = mounted; self.mounted_inventory = actual
        self.report.update(mountIdentity=self.mount, runtimeProcesses=self.runtime_processes,
                           mountControllerIdentity=self.controller_identity, imageIdentity=self.image_identity,
                           mountedInventorySha256=MAC.inventory_hash(actual), launcherExtras=extras, desktop=desktop)
        self.mounted_candidate = {**self.candidate, 'executable': (mounted / self.name).relative_to(ROOT).as_posix(),
            'resourceDirectory': (mounted / 'resources/xray').relative_to(ROOT).as_posix(),
            'appImageSha256': self.image_sha, 'mountIdentity': self.mount,
            'scope': 'Valid only while this exact AppImage mount lease remains active'}
        # This file must retain real repository-relative paths for consumers.
        (self.output.parent / 'mounted-candidate.json').write_text(json.dumps(self.mounted_candidate, indent=2) + '\n', encoding='utf-8')
        self.report['checks'].append({'name': 'actual_readonly_appimage_mount_and_payload', 'passed': True})

    def policy_request(self):
        base = load('appimage_policy_identity', ROOT / 'scripts/xray-cross-platform/m5/linux/apparmor-policy.py')
        executable = self.mounted / self.name
        return {'schemaVersion': 1, 'root': str(ROOT), 'taskRunId': self.task_id, 'sourceCommit': self.candidate['sourceCommit'],
            'runId': os.environ['GITHUB_RUN_ID'], 'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'], 'target': self.key,
            'requestingUid': os.geteuid(), 'maxSeconds': 600, 'image': str(self.image), 'executable': str(executable),
            'mountIdentity': self.mount, 'files': [{'path': str(p), 'identity': base.file_identity(p)} for p in (self.image, executable)]}

    def start_policy(self):
        path = Path('/proc/sys/kernel/apparmor_restrict_unprivileged_userns')
        restricted = path.exists() and path.read_text().strip() == '1'
        if not restricted: self.report['mountedPolicy'] = {'required': False}; return
        need(self.options.apply_scoped_policy, 'EXPLICIT_MOUNTED_POLICY_OPT_IN_REQUIRED')
        request = self.policy_request()
        self.policy = POLICY.Controller(request, self.output.parent)
        self.policy_cleanup_confirmed = False
        self.policy.start()
        self.report['mountedPolicy'] = {'required': True, 'active': self.policy.active, 'nestedPolicyChangesAllowed': False}

    def cleanup_product(self):
        if self.product_record is None: return {'confirmed': True, 'spawned': False}
        need(self.product_record.exists(), 'PRODUCT_PROCESS_RECORD_MISSING')
        row = S.read(self.product_record)
        need(row['token'] == self.product_token, 'PRODUCT_PROCESS_RECORD_TOKEN_MISMATCH')
        value = row.get('product')
        need(row['status'] in ('NOT_SPAWNED', 'CAPTURED'), 'PRODUCT_SPAWN_IDENTITY_UNKNOWN')
        if not value: return {'confirmed': True, 'spawned': False}
        pid = value['pid']; forced = False
        for sig, seconds in ((signal.SIGTERM, 3), (signal.SIGKILL, 4)):
            try: current = S.process_stat((Path('/proc') / str(pid) / 'stat').read_text())
            except (FileNotFoundError, ProcessLookupError): current = None
            if current and current['start'] == value['start'] and current['state'] not in ('Z', 'X'):
                need(current['group'] == current['session'] == pid, 'OWNED_PRODUCT_GROUP_CHANGED')
                os.killpg(pid, sig); forced = True
            deadline = time.monotonic() + seconds
            while time.monotonic() < deadline:
                try: os.killpg(pid, 0)
                except ProcessLookupError: return {'confirmed': True, 'spawned': True, 'forced': forced}
                time.sleep(.05)
        raise RuntimeError('PRODUCT_GROUP_CLEANUP_UNCONFIRMED')

    def smoke(self):
        self.verify_mount()
        paths = smoke_paths(self.output)
        need(os.environ.get('DISPLAY') and os.environ.get('DBUS_SESSION_BUS_ADDRESS') and os.environ.get('XDG_RUNTIME_DIR'), 'PRIVATE_DESKTOP_SESSION_REQUIRED')
        self.start_policy()
        self.product_token = str(uuid.uuid4()); self.product_record = self.output.parent / 'mounted-process.json'
        ack = self.output.parent / 'policy-observed.json'; smoke = paths['product']; environment = paths['environment']
        args = [str(self.node), str(BASE / 'smoke-mounted.mjs'), '--target', self.key, '--executable', str(self.mounted / self.name),
                '--appimage', str(self.image), '--output', str(smoke), '--environment-output', str(environment),
                '--process-output', str(self.product_record), '--token', self.product_token]
        if self.policy: args += ['--policy-ack', str(ack), '--profile', self.policy.active['profile']]
        with (self.output.parent / 'smoke.stdout.log').open('xb') as stdout, (self.output.parent / 'smoke.stderr.log').open('xb') as stderr:
            child = subprocess.Popen(args, cwd=self.task, stdout=stdout, stderr=stderr, start_new_session=True)
            deadline = time.monotonic() + 180; observed = False
            try:
                while child.poll() is None and time.monotonic() < deadline:
                    if self.policy and not observed and self.product_record.exists():
                        row = S.read(self.product_record)
                        if row.get('readyForPolicyObservation'):
                            need(row['token'] == self.product_token and row['harnessPid'] == child.pid, 'PRODUCT_HANDSHAKE_MISMATCH')
                            result = self.policy.observe(row['product']['pid'], row['product']['start'])
                            ack.write_text(json.dumps({'token': self.product_token, 'pid': row['product']['pid'], 'start': row['product']['start'], 'observation': result}) + '\n')
                            observed = True
                    time.sleep(.05)
                need(child.poll() is not None, 'MOUNTED_SMOKE_TIMEOUT')
                need(child.returncode == 0, 'MOUNTED_SMOKE_FAILED')
            finally:
                self.finish_smoke(child)
        need(not self.report['cleanupErrors'], 'MOUNTED_SMOKE_CLEANUP_UNCONFIRMED')
        value, extra = S.read(smoke), S.read(environment)
        need(value['status'] == 'PASS_PACKAGED_MULTIZEN_SMOKE' and len(value['checks']) == 3
             and all(item['passed'] for item in value['checks']) and value['cleanupErrors'] == []
             and value['applicationCleanup']['confirmed'] is True
             and value['executable'] == self.mounted_candidate['executable']
             and value['linuxLaunch']['status'] == 'PASS_LINUX_ELECTRON_LAUNCH', 'MOUNTED_PRODUCT_SMOKE_NOT_VERIFIED')
        need(value['sourceSha256'] == {
            'packageSmoke': self.frozen_sources['apps/desktop/scripts/xray/tests/product-package-smoke.mjs'],
            'productHarnessSupport': self.frozen_sources['scripts/xray-cross-platform/m4/product/support.mjs']},
            'MOUNTED_SMOKE_SOURCE_CHANGED')
        need(extra['status'] == 'PASS_MOUNTED_APPIMAGE_DESKTOP' and extra['urlCount'] == 1
             and extra['safeStorageBackend'] not in ('basic_text', 'unknown') and extra['coreVersionVerified']
             and extra['launchProof']['status'] == 'PASS_MOUNTED_ELECTRON_LAUNCH'
             and extra['launchProof']['playwrightVersion'] == '1.60.0'
             and extra['launchProof']['linuxLaunch']['status'] == 'PASS_LINUX_ELECTRON_LAUNCH', 'DESKTOP_STORAGE_CORE_OR_LAUNCH_NOT_VERIFIED')
        launch = extra['launchProof']['linuxLaunch']
        need(launch['actor'] == value['linuxLaunch']['actor']
             and launch['spawn']['originalSha256'] == value['linuxLaunch']['spawn']['originalSha256']
             and launch['commandLine']['executable'] == value['linuxLaunch']['commandLine']['executable'],
             'MOUNTED_APPRUN_AND_PRODUCT_LAUNCH_IDENTITY_MISMATCH')
        self.report['mountedEnvironmentSha256'] = digest(environment)
        self.report['productSmokeSha256'] = digest(smoke)
        self.report['productSmokeArtifact'] = {'fileName': smoke.name, 'sha256': digest(smoke)}
        self.report['mountedEnvironmentArtifact'] = {'fileName': environment.name, 'sha256': digest(environment)}
        need(not self.report['productCleanup'].get('forced'), 'MOUNTED_PRODUCT_REQUIRED_FORCED_CLEANUP')
        self.verify_mount(); need(MAC.inventory(self.mounted) == self.mounted_inventory, 'MOUNTED_PAYLOAD_CHANGED_DURING_SMOKE')
        self.report['checks'].append({'name': 'desktop_equivalent_apprun_cold_start', 'passed': True})

    def close_policy(self):
        if not self.policy: return
        try: self.report.setdefault('mountedPolicy', {})['finished'] = self.policy.close()
        except Exception as error:
            self.report.setdefault('mountedPolicy', {})['finished'] = self.policy.finished
            self.report['cleanupErrors'].append(str(error))
        finally:
            self.policy_cleanup_confirmed = self.policy.cleanup_confirmed()
            self.report.setdefault('mountedPolicy', {})['cleanupConfirmed'] = self.policy_cleanup_confirmed
            self.policy = None

    def finish_smoke(self, child):
        # Stop the harness first so it cannot spawn after its process receipt is
        # inspected. One cleanup failure must not skip the other owned handles.
        try:
            if child.poll() is None:
                child.terminate()
                try: child.wait(timeout=5)
                except subprocess.TimeoutExpired: child.kill(); child.wait(timeout=5)
            self.report['harnessCleanup'] = {'confirmed': True}
        except Exception as error:
            self.report['harnessCleanup'] = {'confirmed': False}
            self.report['cleanupErrors'].append(str(error))
        try: self.report['productCleanup'] = self.cleanup_product()
        except Exception as error:
            self.report['productCleanup'] = {'confirmed': False, 'unknownStatePreserved': True}
            self.report['cleanupErrors'].append(str(error))
        self.close_policy()

    def cleanup(self):
        self.close_policy()
        if self.controller:
            try:
                need(self.policy_cleanup_confirmed and self.report.get('productCleanup', {}).get('confirmed', True)
                     and self.report.get('harnessCleanup', {}).get('confirmed', True) and self.matrix_cleanup_confirmed, 'ACTIVE_MOUNT_CONSUMER_CLEANUP_UNCONFIRMED')
                if self.mount:
                    self.verify_mount()
                    self.keepalive = RuntimeKeepalive(self.controller_identity, self.runtime_processes, self.mount)
                    try: self.keepalive.acquire()
                    finally: self.report['runtimeKeepalive'] = self.keepalive.evidence
                    need(self.controller.poll() is None and S.same_process(self.controller_identity), 'MOUNT_CONTROLLER_IDENTITY_CHANGED')
                    self.controller.terminate(); self.controller.wait(timeout=5)
                    self.report['runtimeKeepalive']['controllerStoppedBeforeUnmount'] = True
                    self.keepalive.verify()  # The exact daemon stays alive after FD1023 closes.
                    try: command = normal_fuse_unmount(self.mount, self.fuse['unmounter'])
                    except Exception as error:
                        if hasattr(error, 'unmount_record'): self.report['commands'].append(error.unmount_record)
                        raise
                    self.report['commands'].append(command)
                    self.keepalive.release_after_unmount()
                elif self.controller.poll() is None:
                    need(S.same_process(self.controller_identity), 'MOUNT_CONTROLLER_IDENTITY_CHANGED')
                    self.controller.terminate(); self.controller.wait(timeout=5)
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline and any(S.same_process(row) for row in self.runtime_processes): time.sleep(.05)
                need(not any(S.same_process(row) for row in self.runtime_processes), 'APPIMAGE_RUNTIME_CLEANUP_UNCONFIRMED')
                need(not any(Path(row['mountpoint']).is_relative_to(self.temp) for row in table()), 'UNKNOWN_TASK_MOUNT_REMAINS')
                need(not same_image_processes(self.image), 'TASK_APPIMAGE_PROCESS_REMAINS')
                self.report['mountCleanup'] = {'confirmed': True, 'forcedUnmount': False}
            except Exception as error:
                self.report['mountCleanup'] = {'confirmed': False, 'unknownStatePreserved': True,
                    'keepaliveHeldUntilProcessExit': getattr(getattr(self, 'keepalive', None), 'fd', None) is not None}
                self.report['cleanupErrors'].append(str(error))
            finally:
                if self.controller.poll() is not None and self.controller.stdout: self.controller.stdout.close()
        if self.mount_errors: self.mount_errors.close()
        try:
            need(MAC.inventory(self.source) == self.original and self.permissions() == self.original_permissions and digest(self.candidate_path) == self.candidate_sha
                 and file_metadata(self.source_image) == self.source_image_identity and file_metadata(self.image) == self.image_identity
                 and digest(self.source_image) == self.image_sha and digest(self.image) == self.image_sha, 'ORIGINAL_PACKAGE_OR_ARTIFACT_CHANGED')
            need(all(digest(ROOT / path) == value for path, value in self.frozen_sources.items()), 'VALIDATION_SOURCE_CHANGED')
            self.report['sourcePackageUnchanged'] = True
        except Exception as error: self.report['cleanupErrors'].append(str(error)); self.report['sourcePackageUnchanged'] = False
        self.report['sourceSha256'] = self.frozen_sources

    def execute(self):
        try:
            self.mount_image()
            if self.options.serve:
                print(json.dumps({'event': 'ready', 'status': 'ACTIVE_APPIMAGE_MOUNT', 'candidate': self.mounted_candidate,
                                  'taskRunId': self.task_id, 'mountIdentity': self.mount}), flush=True)
                self.smoke_ran = False
                while True:
                    message = json.loads(read_line(sys.stdin.buffer, 600))
                    if message == {'op': 'smoke'}:
                        need(not self.smoke_ran, 'ONE_SMOKE_PER_MOUNT_REQUIRED'); self.smoke(); self.smoke_ran = True
                        print(json.dumps({'event': 'smoke-complete'}), flush=True)
                    elif message == {'op': 'release'}: break
                    else: raise RuntimeError('MOUNT_LEASE_OPERATION_INVALID')
                need(self.smoke_ran, 'MOUNT_ONLY_IS_NOT_INSTALLATION_ACCEPTANCE')
            else: self.smoke()
            if self.options.dual_browser:
                need(not self.options.serve and self.options.engine_cache, 'EXPLICIT_OWNED_DUAL_BROWSER_INPUT_REQUIRED')
                module = load('appimage_owned_matrices', BASE / 'matrix-controller.py')
                controller = module.MatrixController(self)
                self.matrix_cleanup_confirmed = False
                matrices = controller.execute(); self.matrix_cleanup_confirmed = matrices['cleanupConfirmed']
                self.report['matrixReport'] = {'fileName': 'product-matrices.json', 'sha256': digest(controller.path)}
                self.report['appImageDualBrowserAcceptance'] = matrices['mountedTwoBrowserAcceptance']
                need(matrices['status'] == 'PASS_MOUNTED_APPIMAGE_PRODUCT_MATRICES' and self.matrix_cleanup_confirmed, 'FULL_MOUNTED_PRODUCT_MATRICES_REQUIRED')
            self.report['status'] = 'PASS_APPIMAGE_MOUNTED_DUAL_BROWSER' if self.options.dual_browser else 'PASS_APPIMAGE_MOUNTED_SMOKE'
        except Exception as error:
            self.report['status'] = 'FAIL_APPIMAGE_MOUNTED_DUAL_BROWSER' if self.options.dual_browser else 'FAIL_APPIMAGE_MOUNTED_SMOKE'
            self.report['error'] = {'type': type(error).__name__, 'message': str(error)}
        finally:
            try: self.cleanup()
            except Exception as error: self.report['cleanupErrors'].append(str(error))
            if self.report['cleanupErrors']: self.report['status'] = 'FAIL_APPIMAGE_MOUNTED_DUAL_BROWSER' if self.options.dual_browser else 'FAIL_APPIMAGE_MOUNTED_SMOKE'
            if self.report['status'] != 'PASS_APPIMAGE_MOUNTED_DUAL_BROWSER': self.report['appImageDualBrowserAcceptance'] = False
            write(self.output, self.report)
        return self.report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--candidate', type=Path, required=True); parser.add_argument('--node', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True); parser.add_argument('--serve', action='store_true')
    parser.add_argument('--apply-scoped-policy', action='store_true')
    parser.add_argument('--dual-browser', action='store_true'); parser.add_argument('--engine-cache', type=Path)
    args = parser.parse_args()
    if sys.platform == 'linux':
        def interrupted(_signal, _frame): raise RuntimeError('APPIMAGE_STAGE_INTERRUPTED')
        signal.signal(signal.SIGTERM, interrupted); signal.signal(signal.SIGINT, interrupted)
    try: result = Verifier(args).execute()
    except Exception as error:
        result = {'status': 'REFUSED_APPIMAGE_INSTALLATION', 'error': str(error)}
        try:
            output = S.path_in(ROOT / 'scripts/xray-cross-platform', args.output.absolute())
            need(not output.exists(), 'NEW_TASK_REPORT_REQUIRED'); output.parent.mkdir(parents=True, exist_ok=True)
            with output.open('x', encoding='utf-8') as stream:
                stream.write(json.dumps(portable(result), indent=2, ensure_ascii=False) + '\n')
        except Exception as report_error: result['reportError'] = str(report_error)
    print(json.dumps({'event': 'finished', 'status': result['status'], 'output': str(args.output)}, ensure_ascii=False), flush=True)
    return 0 if result['status'] in ('PASS_APPIMAGE_MOUNTED_SMOKE', 'PASS_APPIMAGE_MOUNTED_DUAL_BROWSER') else 2


if __name__ == '__main__': raise SystemExit(main())
