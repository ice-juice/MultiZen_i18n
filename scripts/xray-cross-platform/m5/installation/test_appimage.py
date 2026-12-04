"""Pure guards, temporary fixtures and fake policy state only. No Linux actions."""
import copy
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

BASE = Path(__file__).resolve().parent


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    result = importlib.util.module_from_spec(spec); spec.loader.exec_module(result); return result


S = load('appimage_test_support', BASE / 'support.py')
RUN = load('appimage_test_runner', BASE / 'run-appimage.py')
POLICY = load('appimage_test_policy', BASE / 'mounted-policy.py')
CI = load('appimage_test_stage', BASE / 'ci-stage.py')
POLICY_API = load('appimage_shared_policy_contract', BASE.parent / 'linux/apparmor-policy.py')
UUID = '9a21d7b1-7d05-4e2a-9e38-a04dfb5c636f'
TEMP = '/repo/apps/desktop/release/xray-appimage-installation/' + UUID + '/挂载 路径'
MOUNT = TEMP + '/.mount_MultiZabc123'
EXE = MOUNT + '/multizen'


def compiled_fixture(name):
    """Small SD-format fixture for the real shared binary proof validator."""
    def string(code, value):
        encoded = value.encode() + b'\0'
        return bytes([code]) + len(encoded).to_bytes(2, 'little') + encoded
    return string(4, 'version') + b'\x02' + (0x01000009).to_bytes(4, 'little') + string(4, 'profile') + b'\x07' + string(5, name) + b'\x08'


def mount_line(**overrides):
    values = {'id': 44, 'mount': MOUNT.replace(' ', r'\040'), 'options': 'ro,nosuid,nodev,relatime',
              'fstype': 'fuse.AppImage', 'root': '/', 'source': '/repo/AppImage\\040安装/MultiZen.AppImage'}
    values.update(overrides)
    return f"{values['id']} 1 0:99 {values['root']} {values['mount']} {values['options']} - {values['fstype']} {values['source']} ro,user_id=1001,group_id=1001\n"


class Guards(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='appimage-logic-')
        self.root = Path(self.temporary.name).resolve()
    def tearDown(self): self.temporary.cleanup()

    def test_actual_mount_identity_is_new_readonly_nosuid_and_owned(self):
        rows = S.mounts(mount_line()); self.assertEqual(rows[0]['mountpoint'], MOUNT)
        selected = S.owned_mount(rows, MOUNT, TEMP, {1, 2})
        self.assertEqual(selected['id'], 44); S.same_mount(selected, copy.deepcopy(selected))

    def test_mount_refuses_old_ids_writable_noexec_unowned_and_duplicate(self):
        cases = [({'options': 'rw,nosuid,nodev'}, set()), ({'options': 'ro,nodev'}, set()),
                 ({'options': 'ro,nosuid,nodev,noexec'}, set()), ({'fstype': 'ext4'}, set()),
                 ({'root': '/subdir'}, set()), ({}, {44})]
        for overrides, before in cases:
            with self.subTest(overrides=overrides), self.assertRaises(RuntimeError):
                S.owned_mount(S.mounts(mount_line(**overrides)), MOUNT, TEMP, before)
        with self.assertRaisesRegex(RuntimeError, 'OUTSIDE'):
            S.owned_mount(S.mounts(mount_line()), MOUNT, '/tmp', set())
        with self.assertRaisesRegex(RuntimeError, 'DUPLICATE'):
            S.mounts(mount_line() + mount_line())

    def test_changed_mount_identity_cannot_be_unmounted_as_owned(self):
        row = S.mounts(mount_line())[0]
        for key, value in [('id', 45), ('source', '/other.AppImage'), ('device', '0:100'), ('options', ['rw'])]:
            with self.subTest(key=key), self.assertRaisesRegex(RuntimeError, 'IDENTITY_CHANGED'):
                S.same_mount(row, {**row, key: value})

    def test_mount_escape_parser_preserves_spaces_and_rejects_unknown_escapes(self):
        self.assertEqual(S.unescape_mount(r'a\040b\134c'), 'a b\\c')
        with self.assertRaisesRegex(RuntimeError, 'ESCAPE'): S.unescape_mount(r'a\041b')

    def test_native_elf_architecture_and_appimage_type_are_required(self):
        path = self.root / 'fixture'; data = bytearray(64); data[:6] = b'\x7fELF\x02\x01'; data[8:11] = b'AI\x02'; data[18:20] = (62).to_bytes(2, 'little'); path.write_bytes(data)
        S.elf(path, 'linux-x64', appimage=True)
        with self.assertRaisesRegex(RuntimeError, 'NATIVE_ELF'): S.elf(path, 'linux-arm64', appimage=True)
        data[10] = 1; path.write_bytes(data)
        with self.assertRaisesRegex(RuntimeError, 'TYPE2'): S.elf(path, 'linux-x64', appimage=True)

    def test_desktop_requires_separator_one_url_and_no_sandbox_flags(self):
        good = '[Desktop Entry]\nExec=AppRun -- %U\nType=Application\n'
        self.assertEqual(S.audit_desktop(good, 'multizen')['urlPlaceholderCount'], 1)
        for value in [good.replace('-- %U', '--no-sandbox %U'), good.replace('%U', '%U %U'),
                      good + 'Exec=AppRun -- %U\n', good.replace('-- %U', '--enable-sandbox %U')]:
            with self.assertRaises(RuntimeError): S.audit_desktop(value, 'multizen')

    def test_audited_apprun_has_exact_product_exec_and_no_eula_branch(self):
        template = (BASE / 'research/AppRun-5.0.0-alpha.10.sh').read_text(encoding='utf-8')
        rendered = S.expected_apprun(template, 'multizen').decode()
        self.assertIn('BIN="$APPDIR/multizen"', rendered)
        self.assertIn('exec "$BIN" "${args[@]}"', rendered)
        self.assertNotIn('{{', rendered); self.assertNotIn('EULA_MARK_DIR', rendered)
        self.assertNotIn('--no-sandbox', rendered)
        # Actual pinned LinuxPackager name from the scoped desktop package.
        self.assertIn('BIN="$APPDIR/@multizendesktop"', S.expected_apprun(template, '@multizendesktop').decode())
        S.audit_desktop('''[Desktop Entry]
Exec=AppRun -- %U
''', '@multizendesktop')

    def test_payload_must_match_candidate_and_extras_are_limited(self):
        source = [{'path': '.', 'type': 'directory', 'executeBits': 0o111}, {'path': 'multizen', 'type': 'file', 'sha256': 'a'}]
        extras = [{'path': 'AppRun', 'type': 'file'}, {'path': 'multizen.desktop', 'type': 'file'}]
        self.assertEqual(len(S.compare_payload(source, source + extras, 'multizen')), 2)
        for mounted in [source[:-1] + extras, source + extras + [{'path': 'unknown', 'type': 'file'}],
                        [source[0], {**source[1], 'sha256': 'b'}] + extras]:
            with self.assertRaises(RuntimeError): S.compare_payload(source, mounted, 'multizen')

    def test_policy_quotes_only_one_unicode_exact_attach_path(self):
        text = S.policy_text(UUID, EXE)
        self.assertIn('"' + EXE + '" flags=(unconfined)', text)
        self.assertEqual(text.count('userns,'), 1); self.assertNotIn('**', text)
        for path in [EXE + '/*', EXE + '"', EXE.replace('/multizen', '/../other'), EXE.replace('/multizen', '//multizen'), EXE + '\n']:
            with self.assertRaises(RuntimeError): S.policy_text(UUID, path)

    def test_fuse_reader_drops_all_six_ids_and_groups_in_required_order(self):
        system = Mock(); system.getresuid.return_value = (1001,) * 3; system.getresgid.return_value = (1002,) * 3
        POLICY.drop_reader_identity(1001, 1002, system)
        self.assertEqual([(call[0], call[1]) for call in system.mock_calls[:3]],
            [('setgroups', ([],)), ('setresgid', (1002, 1002, 1002)), ('setresuid', (1001, 1001, 1001))])
        system.getresuid.return_value = (0, 1001, 0)
        with self.assertRaisesRegex(RuntimeError, 'IDENTITY_MISMATCH'): POLICY.drop_reader_identity(1001, 1002, system)

    def test_fuse_reader_parent_never_executes_the_read_or_drops_its_own_ids(self):
        operation = Mock(side_effect=AssertionError('must run only in fork'))
        result = json.dumps({'ok': True, 'uid': [1001] * 3, 'gid': [1002] * 3, 'value': {'sha256': 'a' * 64}}).encode()
        with patch.object(POLICY.sys, 'platform', 'linux'), patch.dict(os.environ, {'SUDO_UID': '1001', 'SUDO_GID': '1002'}), \
             patch.object(POLICY.os, 'getresuid', return_value=(0, 0, 0), create=True), patch.object(POLICY.os, 'pipe', return_value=(10, 11)), \
             patch.object(POLICY.os, 'fork', return_value=1234, create=True), patch.object(POLICY.os, 'close'), \
             patch.object(POLICY.select, 'select', return_value=([10], [], [])), patch.object(POLICY.os, 'read', side_effect=[result, b'']), \
             patch.object(POLICY.os, 'waitpid', return_value=(1234, 0), create=True), patch.object(POLICY.os, 'WNOHANG', 1, create=True), \
             patch.object(POLICY.signal, 'SIGKILL', 9, create=True), patch.object(POLICY.os, 'kill') as kill, patch.object(POLICY.os, 'setresuid', create=True) as change:
            self.assertEqual(POLICY.read_as_owner(1001, operation), {'sha256': 'a' * 64})
        operation.assert_not_called(); change.assert_not_called(); kill.assert_not_called()

    def test_fuse_reader_timeout_keeps_original_error_and_bounds_unknown_child_exit(self):
        with patch.object(POLICY.sys, 'platform', 'linux'), patch.dict(os.environ, {'SUDO_UID': '1001', 'SUDO_GID': '1002'}), \
             patch.object(POLICY.os, 'getresuid', return_value=(0, 0, 0), create=True), patch.object(POLICY.os, 'pipe', return_value=(10, 11)), \
             patch.object(POLICY.os, 'fork', return_value=1234, create=True), patch.object(POLICY.os, 'close'), \
             patch.object(POLICY.select, 'select', return_value=([], [], [])), patch.object(POLICY.os, 'kill') as kill, \
             patch.object(POLICY.signal, 'SIGKILL', 9, create=True), \
             patch.object(POLICY.time, 'monotonic', side_effect=[0, 0, 1, 7]):
            with self.assertRaisesRegex(RuntimeError, 'FUSE_OWNER_READ_TIMEOUT; FUSE_OWNER_READER_CLEANUP_UNCONFIRMED'):
                POLICY.read_as_owner(1001, Mock())
        kill.assert_called_once_with(1234, 9)

    def test_normal_unmount_records_stderr_and_never_accepts_unknown_disappearance(self):
        expected = S.mounts(mount_line())[0]
        command = Mock(returncode=1, stdout='', stderr='fixture busy mount')
        with patch.object(RUN, 'table', side_effect=[[expected], [expected]]), patch.object(RUN.subprocess, 'run', return_value=command) as run:
            with self.assertRaisesRegex(RuntimeError, 'EXACT_FUSE_UNMOUNT_FAILED') as caught:
                RUN.normal_fuse_unmount(expected, '/usr/bin/fusermount3')
        self.assertEqual(run.call_args.args[0], ['/usr/bin/fusermount3', '-u', '--', MOUNT])
        self.assertEqual(caught.exception.unmount_record['stderr'], 'fixture busy mount')
        self.assertFalse(caught.exception.unmount_record['forced']); self.assertFalse(caught.exception.unmount_record['lazy'])
        with patch.object(RUN, 'table', return_value=[]), patch.object(RUN.subprocess, 'run') as run:
            with self.assertRaisesRegex(RuntimeError, 'NOT_PRESENT_BEFORE'): RUN.normal_fuse_unmount(expected, '/usr/bin/fusermount3')
            run.assert_not_called()

    def test_successful_unmount_needs_actual_absence_and_rejects_replacement_mount(self):
        expected = S.mounts(mount_line())[0]; command = Mock(returncode=0, stdout='', stderr='')
        with patch.object(RUN, 'table', side_effect=[[expected], []]), patch.object(RUN.subprocess, 'run', return_value=command):
            self.assertTrue(RUN.normal_fuse_unmount(expected, '/usr/bin/fusermount3')['confirmed'])
        with patch.object(RUN, 'table', side_effect=[[expected], [{**expected, 'id': 99}]]), patch.object(RUN.subprocess, 'run', return_value=command):
            with self.assertRaisesRegex(RuntimeError, 'REMOVAL_UNCONFIRMED'): RUN.normal_fuse_unmount(expected, '/usr/bin/fusermount3')

    def test_keepalive_requires_one_same_owner_read_write_fifo_and_exact_mount_root_descriptor(self):
        reader = {'fd': 3, 'device': 5, 'inode': 6, 'uid': 1001, 'access': os.O_RDONLY}
        writer = {**reader, 'fd': 4, 'access': os.O_WRONLY}
        controller = {'pipes': [reader], 'mounted': [{'fd': 1023, 'mountId': 44, 'directory': True, 'access': os.O_RDONLY, 'device': 9, 'inode': 10}]}
        daemon = {'pipes': [writer], 'mounted': []}
        self.assertEqual(RUN.select_runtime_keepalive(controller, daemon, 44, (9, 10), 1001), (reader, writer))
        cases = [(dict(controller, pipes=[reader, {**reader, 'fd': 7}]), daemon),
                 (dict(controller, pipes=[{**reader, 'access': os.O_WRONLY}]), daemon),
                 (controller, dict(daemon, pipes=[{**writer, 'uid': 0}])),
                 (controller, dict(daemon, pipes=[{**writer, 'inode': 99}])),
                 (dict(controller, mounted=[{**controller['mounted'][0], 'fd': 1022}]), daemon),
                 (controller, dict(daemon, mounted=controller['mounted']))]
        for first, second in cases:
            with self.subTest(first=first, second=second), self.assertRaises(RuntimeError):
                RUN.select_runtime_keepalive(first, second, 44, (9, 10), 1001)

    def test_keepalive_copy_must_remain_readonly_cloexec_and_the_same_fifo(self):
        keeper = RUN.RuntimeKeepalive({'uid': 1001}, [], S.mounts(mount_line())[0]); keeper.fd = 9
        keeper.daemon = {'pid': 1234}; keeper.reader = {'device': 5, 'inode': 6}; keeper.writer = {'fd': 4}
        module = Mock(); module.F_GETFL = 3; module.fcntl.return_value = os.O_RDONLY
        metadata = Mock(st_mode=RUN.stat.S_IFIFO | 0o600, st_uid=1001, st_dev=5, st_ino=6)
        with patch.dict('sys.modules', {'fcntl': module}), patch.object(RUN.S, 'same_process', return_value=True), \
             patch.object(RUN.os, 'O_ACCMODE', 3, create=True), \
             patch.object(RUN.os, 'fstat', return_value=metadata), patch.object(RUN.os, 'get_inheritable', return_value=False) as inherited, \
             patch.object(RUN, 'runtime_fd_snapshot', return_value={'pipes': [keeper.writer]}):
            keeper.verify()
            module.fcntl.return_value = os.O_WRONLY
            with self.assertRaisesRegex(RuntimeError, 'COPY_IDENTITY_CHANGED'): keeper.verify()
            module.fcntl.return_value = os.O_RDONLY; inherited.return_value = True
            with self.assertRaisesRegex(RuntimeError, 'COPY_IDENTITY_CHANGED'): keeper.verify()
            inherited.return_value = False; metadata.st_ino = 99
            with self.assertRaisesRegex(RuntimeError, 'COPY_IDENTITY_CHANGED'): keeper.verify()

    def test_keepalive_cannot_be_released_before_exact_mount_disappears(self):
        expected = S.mounts(mount_line())[0]; keeper = RUN.RuntimeKeepalive({}, [], expected); keeper.fd = 9
        with patch.object(RUN, 'table', return_value=[expected]), patch.object(RUN.os, 'close') as close:
            with self.assertRaisesRegex(RuntimeError, 'BEFORE_UNMOUNT_REFUSED'): keeper.release_after_unmount()
            close.assert_not_called()
        with patch.object(RUN, 'table', return_value=[]), patch.object(RUN.os, 'close') as close:
            keeper.release_after_unmount(); close.assert_called_once_with(9)
        self.assertIsNone(keeper.fd); self.assertTrue(keeper.evidence['releasedAfterNormalUnmount'])

    def test_cleanup_releases_controller_handle_but_holds_daemon_through_normal_unmount(self):
        verifier = RUN.Verifier.__new__(RUN.Verifier); order = []
        verifier.close_policy = Mock(); verifier.policy_cleanup_confirmed = True; verifier.matrix_cleanup_confirmed = True
        verifier.verify_mount = Mock()
        verifier.report = {'cleanupErrors': [], 'commands': [], 'productCleanup': {'confirmed': True}, 'harnessCleanup': {'confirmed': True}}
        verifier.controller = Mock(); verifier.controller.poll.return_value = None; verifier.controller_identity = {'pid': 1234}
        def stopped(): order.append('controller-stop'); verifier.controller.poll.return_value = 0
        verifier.controller.terminate.side_effect = stopped
        verifier.mount = S.mounts(mount_line())[0]; verifier.fuse = {'unmounter': '/usr/bin/fusermount3'}
        verifier.runtime_processes = []; verifier.temp = self.root / 'mounts'; verifier.mount_errors = None
        verifier.source = verifier.candidate_path = verifier.source_image = verifier.image = self.root / 'fixture'
        verifier.original = []; verifier.original_permissions = {}; verifier.permissions = Mock(return_value={})
        verifier.candidate_sha = verifier.image_sha = 'a' * 64
        verifier.source_image_identity = verifier.image_identity = {}; verifier.frozen_sources = {}
        keeper = Mock(); keeper.evidence = {}; keeper.fd = 9
        keeper.acquire.side_effect = lambda: order.append('hold-read-pipe')
        keeper.verify.side_effect = lambda: order.append('verify-daemon')
        def released(): order.append('release-pipe'); keeper.fd = None
        keeper.release_after_unmount.side_effect = released
        def unmount(_expected, _tool):
            self.assertEqual(verifier.controller.poll(), 0); self.assertEqual(keeper.fd, 9); order.append('unmount')
            return {'confirmed': True, 'exitCode': 0, 'forced': False, 'lazy': False}
        with patch.object(RUN, 'normal_fuse_unmount', side_effect=unmount), patch.object(RUN, 'table', return_value=[]), \
             patch.object(RUN, 'RuntimeKeepalive', return_value=keeper), \
             patch.object(RUN.S, 'same_process', return_value=True), patch.object(RUN, 'same_image_processes', return_value=[]), \
             patch.object(RUN.MAC, 'inventory', return_value=[]), patch.object(RUN, 'digest', return_value='a' * 64), \
             patch.object(RUN, 'file_metadata', return_value={}):
            verifier.cleanup()
        self.assertEqual(order, ['hold-read-pipe', 'controller-stop', 'verify-daemon', 'unmount', 'release-pipe'])
        self.assertEqual(verifier.report['cleanupErrors'], []); self.assertTrue(verifier.report['mountCleanup']['confirmed'])

    def test_local_context_refuses_before_any_native_command(self):
        with patch.object(RUN.sys, 'platform', 'win32'), patch.object(RUN.subprocess, 'check_output') as command:
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_LINUX'): RUN.check_context({'platformKey': 'linux-x64'})
            command.assert_not_called()

    def test_unknown_product_spawn_state_never_signals_a_process(self):
        verifier = RUN.Verifier.__new__(RUN.Verifier); verifier.product_token = UUID
        verifier.product_record = self.root / 'process.json'
        verifier.product_record.write_text(json.dumps({'status': 'SPAWNING', 'token': UUID, 'product': None}))
        with patch.object(RUN.os, 'killpg', create=True) as kill:
            with self.assertRaisesRegex(RuntimeError, 'IDENTITY_UNKNOWN'): verifier.cleanup_product()
            kill.assert_not_called()

    def test_owned_output_path_rejects_parent_traversal(self):
        with self.assertRaisesRegex(RuntimeError, 'TRAVERSAL'):
            S.path_in(self.root, self.root / '..' / 'escaped-report.json')

    def test_outer_ci_report_cannot_overwrite_inner_product_smoke_evidence(self):
        paths = RUN.smoke_paths(self.root / 'mounted-smoke.json')
        self.assertEqual(paths['product'].name, 'product-smoke.json')
        RUN.write(paths['product'], {'status': 'PASS_PACKAGED_MULTIZEN_SMOKE', 'checks': [1, 2, 3]})
        checksum = S.digest(paths['product'])
        RUN.write(paths['outer'], {'status': 'PASS_APPIMAGE_MOUNTED_SMOKE',
            'productSmokeArtifact': {'fileName': paths['product'].name, 'sha256': checksum}})
        self.assertEqual(S.digest(paths['product']), checksum)
        self.assertEqual(S.read(paths['product'])['checks'], [1, 2, 3])
        self.assertEqual(S.read(paths['outer'])['productSmokeArtifact']['sha256'], checksum)
        with self.assertRaisesRegex(RuntimeError, 'PATH_COLLISION'): RUN.smoke_paths(self.root / 'product-smoke.json')

    def test_missing_spawn_receipt_is_not_reported_as_no_process(self):
        verifier = RUN.Verifier.__new__(RUN.Verifier)
        verifier.product_record = self.root / 'never-created.json'
        with self.assertRaisesRegex(RuntimeError, 'RECORD_MISSING'): verifier.cleanup_product()

    def test_product_cleanup_failure_still_closes_harness_and_policy(self):
        verifier = RUN.Verifier.__new__(RUN.Verifier); verifier.report = {'cleanupErrors': []}
        verifier.cleanup_product = Mock(side_effect=RuntimeError('owned-product-unconfirmed'))
        verifier.close_policy = Mock()
        child = Mock(); child.poll.return_value = None
        verifier.finish_smoke(child)
        child.terminate.assert_called_once(); child.wait.assert_called_once()
        verifier.close_policy.assert_called_once()
        self.assertTrue(verifier.report['harnessCleanup']['confirmed'])
        self.assertFalse(verifier.report['productCleanup']['confirmed'])
        self.assertEqual(verifier.report['cleanupErrors'], ['owned-product-unconfirmed'])

    def test_failed_policy_receipt_is_retained_and_controls_mount_cleanup(self):
        verifier = RUN.Verifier.__new__(RUN.Verifier); verifier.report = {'cleanupErrors': []}
        policy = Mock(); policy.finished = {'status': 'FAIL', 'cleanup': {'confirmed': False}, 'reasonCode': 'fixture-policy'}
        policy.close.side_effect = RuntimeError('cleanup-unconfirmed'); policy.cleanup_confirmed.return_value = False
        verifier.policy = policy; verifier.close_policy()
        self.assertIsNone(verifier.policy); self.assertFalse(verifier.policy_cleanup_confirmed)
        self.assertEqual(verifier.report['mountedPolicy']['finished'], policy.finished)
        self.assertFalse(verifier.report['mountedPolicy']['cleanupConfirmed'])


class FakePolicyOps:
    def __init__(self, namespace):
        self.namespace = namespace; self.calls = []; self.exists = False; self.created = False; self.identity = None
        self.state = {'revision': 5, 'loaded': [], 'policy': None}; self.running = False
        self.attach = EXE; self.kernel_hash_override = None
    def acquire_lock(self): self.calls.append('lock')
    def verify_inputs(self): self.calls.append('verify')
    def profile_exists(self): return self.exists
    def creation_started(self): return self.created
    def kernel_state(self): return copy.deepcopy(self.state)
    def syntax_check(self, body):
        self.calls.append('syntax'); assert body == S.policy_text(UUID, EXE).encode()
        name = S.profile_name(UUID)
        self.compiled = self.namespace['compiled_policy_proof'](compiled_fixture(name), body, name)
        return self.compiled
    def create_profile(self, body):
        self.calls.append('create'); self.exists = self.created = True; self.identity = {'sha256': self.namespace['sha'](body), 'inode': 99}; return copy.deepcopy(self.identity)
    def load_profile(self):
        self.calls.append('load'); name = S.profile_name(UUID)
        self.state = {'revision': 6, 'loaded': [{'name': name, 'mode': 'unconfined'}],
                      'policy': {'name': name, 'mode': 'unconfined', 'attach': self.attach,
                                 'sha256': self.kernel_hash_override or self.compiled['kernelProfileSha256']}}
    def current_file_identity(self): return copy.deepcopy(self.identity)
    def observe_browser(self, pid, start): return {'pid': pid, 'start': start}
    def process_stopped(self, pid, start): return not self.running
    def active_attached(self): return [123] if self.running else []
    def unload_profile(self): self.calls.append('unload'); self.state = {'revision': 7, 'loaded': [], 'policy': None}
    def remove_profile(self): self.calls.append('remove'); self.exists = False


class ReusedPolicyLifecycle(unittest.TestCase):
    def setUp(self):
        self.namespace = {'__name__': 'frozen_appimage_policy_test'}
        source = (BASE.parent / 'linux/apparmor-policy.py').read_text(encoding='utf-8')
        exec(compile(source, '<reviewed-base-policy>', 'exec'), self.namespace)
        self.namespace['PROFILE'] = S.profile_name(UUID)
        self.namespace['canonical_text'] = lambda path: S.policy_text(UUID, path)
        self.ops = FakePolicyOps(self.namespace); self.lease = self.namespace['PolicyLease'](self.ops, EXE)

    def test_exact_mounted_profile_add_observe_remove_reuses_strict_lifecycle(self):
        active = self.lease.start(); self.assertEqual(active['attachPath'], EXE)
        self.lease.observe(123, '456'); self.assertTrue(self.lease.cleanup()['confirmed'])
        self.assertEqual(self.ops.calls, ['lock', 'verify', 'syntax', 'create', 'load', 'unload', 'remove'])

    def test_preexisting_profile_is_not_overwritten(self):
        self.ops.exists = True
        with self.assertRaisesRegex(RuntimeError, 'PREEXISTING'): self.lease.start()
        self.assertNotIn('create', self.ops.calls)

    def test_opaque_mounted_attach_requires_the_exact_compiled_kernel_hash(self):
        self.ops.attach = '<unknown>'
        active = self.lease.start()
        self.assertEqual(active['compiledPolicy']['sourceTextSha256'], active['fileIdentity']['sha256'])
        self.assertEqual(active['kernelIdentity']['policy']['sha256'], active['compiledPolicy']['kernelProfileSha256'])
        self.assertEqual(self.lease.after_load, active['kernelIdentity'])
        self.assertTrue(self.lease.cleanup()['confirmed'])

    def test_opaque_wrong_hash_is_preserved_as_unknown_not_unloaded(self):
        self.ops.attach = '<unknown>'; self.ops.kernel_hash_override = 'f' * 64
        with self.assertRaisesRegex(RuntimeError, 'COMPILED_KERNEL_POLICY_HASH_MISMATCH'): self.lease.start()
        self.assertEqual(self.lease.after_load['policy']['sha256'], 'f' * 64)
        self.assertIsNotNone(self.lease.compiled); self.assertIsNotNone(self.lease.before)
        with self.assertRaisesRegex(RuntimeError, 'OWNERSHIP_UNKNOWN'): self.lease.cleanup()
        self.assertNotIn('unload', self.ops.calls); self.assertNotIn('remove', self.ops.calls)

    def test_known_different_attach_is_rejected_even_with_matching_compiled_hash(self):
        self.ops.attach = '/different/executable'
        with self.assertRaisesRegex(RuntimeError, 'ATTACHMENT_MISMATCH'): self.lease.start()
        self.assertNotIn('unload', self.ops.calls)

    def test_unknown_nested_revision_change_cannot_be_ignored(self):
        self.lease.start(); self.ops.state['revision'] += 2
        with self.assertRaisesRegex(RuntimeError, 'IDENTITY_CHANGED'): self.lease.cleanup()
        self.assertNotIn('unload', self.ops.calls); self.assertNotIn('remove', self.ops.calls)

    def test_active_product_or_replaced_profile_is_preserved(self):
        self.lease.start(); self.ops.running = True
        with self.assertRaisesRegex(RuntimeError, 'RUNNING'): self.lease.cleanup()
        self.assertNotIn('unload', self.ops.calls)
        self.ops.running = False; self.ops.identity['inode'] = 100
        with self.assertRaisesRegex(RuntimeError, 'FILE_IDENTITY_CHANGED'): self.lease.cleanup()


class StageContracts(unittest.TestCase):
    def setUp(self):
        self.identity = {'platformKey': 'linux-arm64', 'sourceCommit': 'a' * 64, 'runId': '123', 'runAttempt': '1', 'sessionId': 'desktop-' + '1' * 32}
        self.frozen = {name: 'b' * 64 for name in CI.SOURCE_FILES}
        self.mounted = {'status': 'PASS_APPIMAGE_MOUNTED_SMOKE', **self.identity, 'candidateSha256': 'c' * 64,
            'taskRunId': UUID,
            'productSmokeArtifact': {'fileName': 'product-smoke.json', 'sha256': '5' * 64},
            'mountedEnvironmentArtifact': {'fileName': 'mounted-environment.json', 'sha256': '6' * 64},
            'artifactSha256': 'd' * 64, 'appImageDualBrowserAcceptance': False,
            'checks': [{'name': name, 'passed': True} for name in ('actual_readonly_appimage_mount_and_payload', 'desktop_equivalent_apprun_cold_start')],
            'fusePrerequisites': {'status': 'PASS_FUSE_PREREQUISITES'}, 'cleanupErrors': [],
            'mountCleanup': {'confirmed': True, 'forcedUnmount': False}, 'harnessCleanup': {'confirmed': True},
            'productCleanup': {'confirmed': True, 'forced': False}, 'sourcePackageUnchanged': True,
            'mountedPolicy': {'required': True, 'cleanupConfirmed': True, 'nestedPolicyChangesAllowed': False,
                'finished': {'status': 'PASS_MOUNTED_ELECTRON_POLICY_LIFECYCLE', 'cleanup': {'confirmed': True}}},
            'sourceSha256': {name: self.frozen[name] for name in CI.SOURCE_FILES[1:]}}
        name = S.profile_name(UUID)
        compiled = POLICY_API.compiled_policy_proof(compiled_fixture(name), S.policy_text(UUID, EXE).encode(), name)
        loaded = {'revision': 6, 'loaded': [{'name': name, 'mode': 'unconfined'}],
            'policy': {'name': name, 'mode': 'unconfined', 'attach': '<unknown>', 'sha256': compiled['kernelProfileSha256']}}
        self.mounted['mountedPolicy']['finished'].update(profile=name, compiledPolicy=compiled,
            active={'attachPath': EXE, 'compiledPolicy': copy.deepcopy(compiled), 'fileIdentity': {'sha256': compiled['sourceTextSha256']},
                    'kernelIdentity': copy.deepcopy(loaded)}, kernelAfterLoad=loaded,
            kernelBefore={'revision': 5, 'loaded': [], 'policy': None}, initialRevision=5, finalRevision=7)

    def test_mounted_smoke_requires_same_run_session_candidate_and_all_cleanup(self):
        CI.validate_mounted(self.mounted, self.identity, 'c' * 64, self.frozen)
        for name, value in [('sessionId', 'different'), ('candidateSha256', 'e' * 64), ('appImageDualBrowserAcceptance', True),
                            ('sourcePackageUnchanged', False), ('checks', self.mounted['checks'][:1]), ('cleanupErrors', ['fixture'])]:
            with self.subTest(name=name), self.assertRaises(RuntimeError):
                CI.validate_mounted({**self.mounted, name: value}, self.identity, 'c' * 64, self.frozen)

    def test_unconfirmed_mount_product_harness_or_policy_cannot_pass(self):
        for name in ('mountCleanup', 'productCleanup', 'harnessCleanup'):
            changed = copy.deepcopy(self.mounted); changed[name]['confirmed'] = False
            with self.subTest(name=name), self.assertRaises(RuntimeError): CI.validate_mounted(changed, self.identity, 'c' * 64, self.frozen)
        changed = copy.deepcopy(self.mounted); changed['mountedPolicy']['cleanupConfirmed'] = False
        with self.assertRaises(RuntimeError): CI.validate_mounted(changed, self.identity, 'c' * 64, self.frozen)

    def test_complete_unpacked_and_both_released_canonical_leases_must_precede_mount(self):
        gate = {'status': 'PASS_LINUX_UNPACKED_PRODUCT', **self.identity, 'checks': [{'passed': True}]}
        lifecycle = {'status': 'PASS_LINUX_LIFECYCLE_GATES', 'globalPolicyChanged': False}
        matrix = {'linuxSandbox': {'status': 'PASS_LINUX_ENGINE_SANDBOX', 'strategy': 'scoped-apparmor',
            'apparmor': {'status': 'PASS_TASK_APPARMOR_LIFECYCLE', 'cleanup': {'confirmed': True}, 'worker': {'cleanup': {'confirmed': True}}}}}
        matrices = {'product': copy.deepcopy(matrix), 'shared': copy.deepcopy(matrix)}
        CI.validate_predecessors(gate, lifecycle, matrices, self.identity)
        for kind in ('product', 'shared'):
            changed = copy.deepcopy(matrices); changed[kind]['linuxSandbox']['apparmor']['worker']['cleanup']['confirmed'] = False
            with self.subTest(kind=kind), self.assertRaises(RuntimeError): CI.validate_predecessors(gate, lifecycle, changed, self.identity)
        with self.assertRaises(RuntimeError): CI.validate_predecessors({**gate, 'status': 'FAIL'}, lifecycle, matrices, self.identity)

    def test_compiled_source_kernel_hash_load_snapshot_and_revision_are_required(self):
        paths = [('compiledPolicy', 'sourceTextSha256'), ('compiledPolicy', 'kernelProfileSha256'),
                 ('active', 'fileIdentity', 'sha256'), ('active', 'kernelIdentity', 'policy', 'attach'),
                 ('kernelAfterLoad', 'policy', 'sha256'), ('kernelAfterLoad', 'revision'), ('finalRevision',)]
        for path in paths:
            changed = copy.deepcopy(self.mounted); pointer = changed['mountedPolicy']['finished']
            for name in path[:-1]: pointer = pointer[name]
            pointer[path[-1]] = 9 if path[-1] in ('revision', 'finalRevision') else 'f' * 64
            with self.subTest(path=path), self.assertRaises(RuntimeError): CI.validate_mounted(changed, self.identity, 'c' * 64, self.frozen)

    def test_frozen_source_and_exact_subordinate_report_bindings_are_required(self):
        stage = {'status': 'PASS_APPIMAGE_MOUNTED_SMOKE_STAGE', **self.identity,
            'normalPackageInvocations': 1, 'repackageInvocations': 0, 'appImageDualBrowserAcceptance': False,
            'controllerExitCode': 0, 'controllerCleanupConfirmed': True, 'mountedSmokeSha256': '1' * 64, 'unpackedGateSha256': '2' * 64,
            'candidateSha256': 'c' * 64, 'artifactSha256': 'd' * 64, 'checks': [{'passed': True}, {'passed': True}], 'sourceSha256': self.frozen}
        CI.validate_stage(stage, self.mounted, self.identity, 'c' * 64, self.frozen, '1' * 64, '2' * 64)
        for name, value in [('normalPackageInvocations', 2), ('repackageInvocations', 1), ('controllerExitCode', None),
                            ('mountedSmokeSha256', '3' * 64), ('sourceSha256', {})]:
            with self.subTest(name=name), self.assertRaises(RuntimeError):
                CI.validate_stage({**stage, name: value}, self.mounted, self.identity, 'c' * 64, self.frozen, '1' * 64, '2' * 64)


if __name__ == '__main__': unittest.main(verbosity=2)
