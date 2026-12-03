"""Pure audit/ownership tests: no mounting, product launch, system chmod or installation."""
import contextlib
from enum import IntEnum
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import struct
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import warnings
import zipfile

BASE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('mac_directory_installation', BASE / 'run-macos.py')
installation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installation)


def attachment(image, mountpoint, device='/dev/disk9'):
    return {'image-path': str(image), 'system-entities': [
        {'dev-entry': device, 'content-hint': 'GUID_partition_scheme'},
        {'dev-entry': device + 's1', 'mount-point': str(mountpoint), 'content-hint': 'Apple_HFS'}]}


class InstallationGuards(unittest.TestCase):
    def setUp(self):
        (BASE / '.runtime').mkdir(exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(prefix='logic-', dir=BASE / '.runtime')
        self.root = Path(self.temporary.name).resolve()

    def tearDown(self):
        self.temporary.cleanup()

    def archive(self, entries=(), *, compression=zipfile.ZIP_DEFLATED, include_info=True):
        path = self.root / 'fixture.zip'
        items = [('MultiZen.app/Contents/Info.plist', b'fixture plist', stat.S_IFREG | 0o644)] if include_info else []
        items += list(entries)
        with warnings.catch_warnings(), zipfile.ZipFile(path, 'w') as archive:
            warnings.simplefilter('ignore', UserWarning)
            for name, data, mode in items:
                item = zipfile.ZipInfo(name)
                # Windows ZipInfo normally rewrites backslashes while creating
                # fixtures; preserve the raw hostile name we intend to audit.
                item.filename = name
                item.create_system = 3
                item.external_attr = mode << 16
                item.compress_type = compression
                archive.writestr(item, data)
        return path

    def test_repository_root_and_permission_transform(self):
        self.assertTrue((installation.ROOT / 'apps/desktop/package.json').is_file())
        for original in (0o777, 0o755, 0o644, 0o444):
            result = installation.readonly_mode(stat.S_IFREG | original)
            self.assertEqual(result & 0o222, 0)
            self.assertEqual(result & 0o111, original & 0o111)
            self.assertEqual(result & 0o444, original & 0o444)

    def test_non_mac_refuses_before_running_any_process(self):
        with patch.object(installation.sys, 'platform', 'win32'), patch.object(installation.subprocess, 'check_output') as process:
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_SUPPORTED_MAC_REQUIRED'):
                installation.check_context({'platformKey': 'darwin-arm64'})
            process.assert_not_called()

    def test_mac_context_requires_hosted_runner_and_exact_commit(self):
        candidate = {'platformKey': 'darwin-arm64', 'sourceCommit': 'a' * 40}
        env = {'GITHUB_ACTIONS': 'true', 'RUNNER_OS': 'macOS', 'RUNNER_ARCH': 'ARM64', 'RUNNER_ENVIRONMENT': 'self-hosted',
               'GITHUB_RUN_ID': '12', 'GITHUB_RUN_ATTEMPT': '1', 'GITHUB_WORKSPACE': str(installation.ROOT), 'GITHUB_SHA': 'a' * 40}
        with patch.object(installation.sys, 'platform', 'darwin'), patch.object(installation.platform, 'machine', return_value='arm64'), patch.dict(os.environ, env, clear=True), patch.object(installation.subprocess, 'check_output', return_value='b' * 40) as process:
            with self.assertRaisesRegex(RuntimeError, 'DISPOSABLE_GITHUB_MAC_RUNNER_REQUIRED'):
                installation.check_context(candidate)
            process.assert_not_called()
            os.environ['RUNNER_ENVIRONMENT'] = 'github-hosted'
            with self.assertRaisesRegex(RuntimeError, 'EXACT_CANDIDATE_COMMIT_REQUIRED'):
                installation.check_context(candidate)
            process.return_value = 'a' * 40
            installation.check_context(candidate)

    def test_each_supported_mac_requires_its_exact_native_machine_and_runner(self):
        for key, machine, runner_arch in [('darwin-arm64', 'arm64', 'ARM64'), ('darwin-x64', 'x86_64', 'X64')]:
            candidate = {'platformKey': key, 'sourceCommit': 'a' * 40}
            env = {'GITHUB_ACTIONS': 'true', 'RUNNER_OS': 'macOS', 'RUNNER_ENVIRONMENT': 'github-hosted', 'RUNNER_ARCH': runner_arch,
                   'GITHUB_RUN_ID': '12', 'GITHUB_RUN_ATTEMPT': '1', 'GITHUB_WORKSPACE': str(installation.ROOT), 'GITHUB_SHA': 'a' * 40}
            with self.subTest(key=key), patch.object(installation.sys, 'platform', 'darwin'), patch.object(installation.platform, 'machine', return_value=machine), patch.dict(os.environ, env, clear=True), patch.object(installation.subprocess, 'check_output', return_value='a' * 40) as command:
                installation.check_context(candidate)
                command.assert_called_once_with(['git', 'rev-parse', 'HEAD'], cwd=installation.ROOT, text=True)

    def test_cross_architecture_and_translated_runner_refuse_before_commands(self):
        cases = [('darwin-x64', 'arm64', 'ARM64'), ('darwin-arm64', 'x86_64', 'X64'),
                 ('darwin-x64', 'x86_64', 'ARM64'), ('darwin-arm64', 'arm64', 'X64'),
                 ('darwin-x64', 'x86_64', ''), ('darwin-universal', 'arm64', 'ARM64')]
        for key, machine, runner_arch in cases:
            env = {'GITHUB_ACTIONS': 'true', 'RUNNER_OS': 'macOS', 'RUNNER_ENVIRONMENT': 'github-hosted', 'RUNNER_ARCH': runner_arch}
            with self.subTest(key=key, runner=runner_arch), patch.object(installation.sys, 'platform', 'darwin'), patch.object(installation.platform, 'machine', return_value=machine), patch.dict(os.environ, env, clear=True), patch.object(installation.subprocess, 'check_output') as command:
                with self.assertRaisesRegex(RuntimeError, 'NATIVE_SUPPORTED_MAC_REQUIRED|NATIVE_RUNNER_ARCH_MISMATCH'):
                    installation.check_context({'platformKey': key})
                command.assert_not_called()

    def test_owned_path_rejects_escape(self):
        scope = self.root / 'output'; scope.mkdir()
        target = scope / 'fixture'; target.write_text('fixture', encoding='utf-8')
        with patch.object(installation, 'ROOT', self.root):
            self.assertEqual(installation.owned_path('output/fixture', scope), target)
            for value in ('../fixture', '/fixture', 'C:/fixture', 'output\\fixture'):
                with self.subTest(value=value), self.assertRaises(RuntimeError):
                    installation.owned_path(value, scope)

    def test_inventory_detects_bytes_and_execute_bit_changes(self):
        app = self.root / 'MultiZen.app'; app.mkdir()
        fixture = app / 'fixture'; fixture.write_bytes(b'old')
        original = installation.inventory(app)
        fixture.write_bytes(b'new')
        with self.assertRaisesRegex(RuntimeError, 'APP_BYTES_SYMLINK_OR_EXECUTE_BITS_DIFFER'):
            installation.equal_inventory(original, installation.inventory(app))
        altered = [dict(row) for row in original]
        altered[0]['executeBits'] ^= 0o100
        with self.assertRaises(RuntimeError):
            installation.equal_inventory(original, altered)

    def test_app_inventory_rejects_escaping_symlink(self):
        app = self.root / 'MultiZen.app'; app.mkdir()
        (self.root / 'outside').write_bytes(b'fixture')
        try:
            (app / 'link').symlink_to(Path('..') / 'outside')
        except OSError as error:
            self.skipTest('Host cannot create an unprivileged fixture symlink: ' + type(error).__name__)
        self.assertEqual((app / 'link').resolve(strict=True), self.root / 'outside')
        # This Mac artifact verifier rejects Windows-native backslashes before
        # target resolution; POSIX targets reach the explicit containment check.
        code = 'APP_ABSOLUTE_OR_INVALID_SYMLINK' if os.name == 'nt' else 'APP_SYMLINK_ESCAPE'
        with self.assertRaisesRegex(RuntimeError, code):
            installation.inventory(app)

    def test_zip_preserves_framework_links_without_explicit_directories(self):
        framework = 'MultiZen.app/Contents/Frameworks/Electron Framework.framework'
        path = self.archive([
            (framework + '/Versions/A/Electron Framework', b'fixture binary', stat.S_IFREG | 0o755),
            (framework + '/Versions/Current', b'A', stat.S_IFLNK | 0o777),
            (framework + '/Electron Framework', b'Versions/Current/Electron Framework', stat.S_IFLNK | 0o777),
            ('__MACOSX/MultiZen.app/Contents/._Info.plist', b'fixture metadata', stat.S_IFREG | 0o644)])
        result = installation.audit_zip(path)
        self.assertEqual(result['status'], 'PASS_ZIP_ENTRY_AUDIT')
        self.assertEqual(result['relativeFrameworkSymlinks'], 2)

    def test_zip_rejects_absolute_traversal_and_platform_alias_paths(self):
        for name in ('/outside', '../outside', 'MultiZen.app/../outside', 'MultiZen.app//outside',
                     'MultiZen.app/./outside', 'C:/outside', 'MultiZen.app\\outside', 'MultiZen.app/control\nname'):
            with self.subTest(name=name), self.assertRaises(RuntimeError):
                installation.audit_zip(self.archive([(name, b'fixture', stat.S_IFREG | 0o644)]))

    def test_zip_rejects_duplicate_and_implicit_case_unicode_aliases(self):
        cases = [
            [('MultiZen.app/Contents/Info.plist', b'duplicate', stat.S_IFREG | 0o644)],
            [('MultiZen.app/contents/other', b'case alias', stat.S_IFREG | 0o644)],
            [('MultiZen.app/Conténts/one', b'a', stat.S_IFREG | 0o644),
             ('MultiZen.app/Conte\u0301nts/two', b'b', stat.S_IFREG | 0o644)]]
        for entries in cases:
            with self.subTest(entries=entries), self.assertRaisesRegex(RuntimeError, 'ZIP_DUPLICATE_OR_FILESYSTEM_ALIAS'):
                installation.audit_zip(self.archive(entries))

    def test_zip_rejects_external_dangling_and_cyclic_links(self):
        for target in (b'/Applications', b'../../../outside', b'missing', b'C:/outside', b'link'):
            with self.subTest(target=target), self.assertRaises(RuntimeError):
                installation.audit_zip(self.archive([('MultiZen.app/Contents/link', target, stat.S_IFLNK | 0o777)]))
        with self.assertRaisesRegex(RuntimeError, 'ZIP_SYMLINK_CYCLE'):
            installation.audit_zip(self.archive([
                ('MultiZen.app/Contents/a', b'b', stat.S_IFLNK | 0o777),
                ('MultiZen.app/Contents/b', b'a', stat.S_IFLNK | 0o777)]))

    def test_zip_rejects_file_or_link_as_entry_ancestor(self):
        for mode, data in ((stat.S_IFREG | 0o644, b'file'), (stat.S_IFLNK | 0o777, b'.')):
            with self.subTest(mode=mode), self.assertRaisesRegex(RuntimeError, 'ZIP_NON_DIRECTORY_ANCESTOR'):
                installation.audit_zip(self.archive([
                    ('MultiZen.app/Contents/parent', data, mode),
                    ('MultiZen.app/Contents/parent/child', b'child', stat.S_IFREG | 0o644)]))
        with self.assertRaisesRegex(RuntimeError, 'ZIP_LINK_TRAVERSES_NON_DIRECTORY'):
            installation.audit_zip(self.archive([
                ('MultiZen.app/Contents/link', b'Info.plist/../Info.plist', stat.S_IFLNK | 0o777)]))

    def test_zip_rejects_metadata_links_outside_apps_and_special_files(self):
        entries = [
            ('__MACOSX/MultiZen.app/._link', b'../../outside', stat.S_IFLNK | 0o777),
            ('__MACOSX/Other.app/._file', b'file', stat.S_IFREG | 0o644),
            ('Other.app/file', b'file', stat.S_IFREG | 0o644),
            ('MultiZen.app/Contents/fifo', b'', stat.S_IFIFO | 0o600),
            ('MultiZen.app/Contents/directory', b'', stat.S_IFDIR | 0o755)]
        for entry in entries:
            with self.subTest(entry=entry), self.assertRaises(RuntimeError):
                installation.audit_zip(self.archive([entry]))

    def test_zip_requires_regular_info_plist_and_supported_compression(self):
        with self.assertRaisesRegex(RuntimeError, 'ZIP_APPLICATION_METADATA_MISSING'):
            installation.audit_zip(self.archive([('MultiZen.app/Contents/file', b'file', stat.S_IFREG | 0o644)], include_info=False))
        with self.assertRaisesRegex(RuntimeError, 'ZIP_ENCRYPTED_OR_UNSUPPORTED_COMPRESSION'):
            installation.audit_zip(self.archive(compression=zipfile.ZIP_BZIP2))

    def test_zip_local_central_name_flags_and_extra_disagreement(self):
        for field in ('name', 'flags', 'extra'):
            path = self.archive()
            data = bytearray(path.read_bytes())
            if field == 'name': data[30] = ord('X')
            elif field == 'flags': struct.pack_into('<H', data, 6, 1)
            else: struct.pack_into('<H', data, 28, 65535)
            path.write_bytes(data)
            expected = 'ZIP_EXTRA_FIELD_TRUNCATED' if field == 'extra' else 'ZIP_LOCAL_CENTRAL_HEADER_MISMATCH'
            with self.subTest(field=field), self.assertRaisesRegex(RuntimeError, expected):
                installation.audit_zip(path)

    def test_zip_rejects_alternative_paths_and_unix_link_extra_fields(self):
        filename = 'MultiZen.app/Contents/Info.plist'
        for kind in (0x000d, 0x756e):
            with self.assertRaisesRegex(RuntimeError, 'ZIP_ALTERNATE_UNIX_LINK_METADATA_REJECTED'):
                installation.audit_extra(struct.pack('<HH', kind, 0), filename)
        value = b'\x01' + b'\0' * 4 + b'../other'
        with self.assertRaisesRegex(RuntimeError, 'ZIP_ALTERNATE_UNICODE_PATH'):
            installation.audit_extra(struct.pack('<HH', 0x7075, len(value)) + value, filename)
        with self.assertRaisesRegex(RuntimeError, 'ZIP_EXTRA_FIELD_TRUNCATED'):
            installation.audit_extra(b'\x01', filename)

    def test_zip_streaming_descriptors_and_zip64_local_sizes_are_audited(self):
        class Streaming(io.BytesIO):
            def seek(self, *args):
                raise OSError('nonseekable fixture writer')
        for force_zip64 in (False, True):
            stream = Streaming()
            with zipfile.ZipFile(stream, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
                with archive.open('MultiZen.app/Contents/Info.plist', 'w', force_zip64=force_zip64) as entry:
                    entry.write(b'fixture plist')
            path = self.root / 'streaming.zip'; path.write_bytes(stream.getvalue())
            with self.subTest(force_zip64=force_zip64):
                self.assertEqual(installation.audit_zip(path)['status'], 'PASS_ZIP_ENTRY_AUDIT')
            data = bytearray(path.read_bytes())
            descriptor = data.index(b'PK\x07\x08')
            data[descriptor + 4] ^= 1
            path.write_bytes(data)
            with self.assertRaisesRegex(RuntimeError, 'ZIP_DESCRIPTOR_MISMATCH'):
                installation.audit_zip(path)

    def test_zip_rejects_unaudited_prefix_and_unlisted_local_data(self):
        path = self.archive()
        path.write_bytes(b'PK\x03\x04hidden-prefix' + path.read_bytes())
        with self.assertRaisesRegex(RuntimeError, 'ZIP_UNAUDITED_PREFIX'):
            installation.audit_zip(path)
        path = self.archive()
        with zipfile.ZipFile(path) as archive:
            central = archive.start_dir
        data = path.read_bytes(); hidden = b'PK\x03\x04unlisted-local-entry'
        changed = bytearray(data[:central] + hidden + data[central:])
        end = changed.rindex(b'PK\x05\x06')
        struct.pack_into('<I', changed, end + 16, central + len(hidden))
        path.write_bytes(changed)
        with self.assertRaisesRegex(RuntimeError, 'ZIP_UNLISTED_LOCAL_DATA'):
            installation.audit_zip(path)

    def test_zip_rejects_local_size_mismatch(self):
        path = self.archive(); data = bytearray(path.read_bytes())
        struct.pack_into('<I', data, 18, 1)
        path.write_bytes(data)
        with self.assertRaisesRegex(RuntimeError, 'ZIP_LOCAL_CENTRAL_SIZE_MISMATCH'):
            installation.audit_zip(path)

    def test_artifact_set_is_bound_to_current_output_and_one_architecture(self):
        output = self.root / 'output'; source = output / 'mac-arm64/MultiZen.app'; source.mkdir(parents=True)
        for name in ('MultiZen-mac-arm64.dmg', 'MultiZen-mac-arm64.zip', 'latest-mac.yml'):
            (output / name).write_bytes(b'fixture')
        artifacts = installation.expected_artifacts(output, source, 'darwin-arm64')
        self.assertEqual(set(artifacts), {'dmg', 'zip'})
        with self.assertRaisesRegex(RuntimeError, 'ARTIFACTS_NOT_CURRENT_OUTPUT'):
            installation.expected_artifacts(self.root, source, 'darwin-arm64')
        (output / 'MultiZen-mac-x64.zip').write_bytes(b'wrong target')
        with self.assertRaisesRegex(RuntimeError, 'EXACT_DMG_ZIP_SET_REQUIRED'):
            installation.expected_artifacts(output, source, 'darwin-arm64')

    def test_attachment_requires_exact_unique_image_mount_and_new_devices(self):
        image, mount = self.root / 'fixture.dmg', self.root / 'mount'
        good = attachment(image, mount)
        selected = installation.select_attachment({'images': [good]}, image, mount, {'/dev/disk0'})
        self.assertEqual(selected['detachDevice'], '/dev/disk9')
        cases = [({'images': []}, set()), ({'images': [good, good]}, set()),
                 ({'images': [attachment(image, self.root / 'other')]}, set()),
                 ({'images': [good]}, {'/dev/disk9'}),
                 ({'images': [good, attachment(self.root / 'other.dmg', self.root / 'other')]}, set())]
        for info, previous in cases:
            with self.subTest(info=info), self.assertRaises(RuntimeError):
                installation.select_attachment(info, image, mount, previous)
        changed = installation.select_attachment({'images': [attachment(image, mount, '/dev/disk10')]}, image, mount, set())
        with self.assertRaisesRegex(RuntimeError, 'OWNED_ATTACHMENT_IDENTITY_CHANGED'):
            installation.same_attachment(selected, changed)

    def test_intel_artifacts_require_exact_x64_pair_and_reject_arm_or_universal(self):
        output = self.root / 'intel-output'; source = output / 'mac/MultiZen.app'; source.mkdir(parents=True)
        for name in ('MultiZen-mac-x64.dmg', 'MultiZen-mac-x64.zip', 'latest-mac.yml'):
            (output / name).write_bytes(b'fixture')
        artifacts = installation.expected_artifacts(output, source, 'darwin-x64')
        self.assertEqual(artifacts, {'dmg': output / 'MultiZen-mac-x64.dmg', 'zip': output / 'MultiZen-mac-x64.zip'})
        with self.assertRaisesRegex(RuntimeError, 'NATIVE_SUPPORTED_MAC_REQUIRED'):
            installation.expected_artifacts(output, source, 'darwin-universal')
        (output / 'MultiZen-mac-arm64.dmg').write_bytes(b'wrong target')
        with self.assertRaisesRegex(RuntimeError, 'EXACT_DMG_ZIP_SET_REQUIRED'):
            installation.expected_artifacts(output, source, 'darwin-x64')

    def verifier_for_cleanup(self):
        verifier = installation.Verifier.__new__(installation.Verifier)
        verifier.task = self.root / 'task'; verifier.task.mkdir()
        image = self.root / 'fixture.dmg'; image.write_bytes(b'nonmountable fixture')
        verifier.artifacts = {'dmg': image}
        verifier.artifact_hashes = {'dmg': installation.digest(image)}
        verifier.report = {'cleanupErrors': []}
        return verifier, image, verifier.task / 'owned-mount'

    def test_uncertain_attach_detaches_only_after_live_identity_proof(self):
        verifier, image, mount = self.verifier_for_cleanup()
        verifier.image_info = Mock(side_effect=[{'images': []}, {'images': [attachment(image, mount)]}, {'images': []}])
        def run(name, *args, **kwargs):
            if name == 'dmg-attach': raise RuntimeError('SIMULATED_ATTACH_OUTPUT_FAILURE')
        verifier.run = Mock(side_effect=run)
        with patch.object(installation.os.path, 'ismount', return_value=False), self.assertRaisesRegex(RuntimeError, 'SIMULATED_ATTACH_OUTPUT_FAILURE'):
            verifier.install_dmg(self.root / 'unused.app')
        detaches = [call for call in verifier.run.call_args_list if call.args[0] == 'dmg-detach-owned']
        self.assertEqual(len(detaches), 1)
        self.assertEqual(detaches[0].args[1], ['/usr/bin/hdiutil', 'detach', '/dev/disk9'])
        self.assertTrue(verifier.report['dmgCleanup']['confirmed'])

    def test_changed_attachment_is_never_detached(self):
        verifier, image, mount = self.verifier_for_cleanup()
        first = attachment(image, mount)
        verifier.image_info = Mock(side_effect=[{'images': []}, {'images': [first]}, {'images': [attachment(image, mount, '/dev/disk10')]}])
        verifier.run = Mock(side_effect=lambda name, *args, **kwargs: first if name == 'dmg-attach' else None)
        with patch.object(installation.os.path, 'ismount', return_value=False), self.assertRaisesRegex(RuntimeError, 'DMG_MOUNT_NOT_READ_ONLY'):
            verifier.install_dmg(self.root / 'unused.app')
        self.assertFalse(any(call.args[0] == 'dmg-detach-owned' for call in verifier.run.call_args_list))
        self.assertEqual(verifier.report['cleanupErrors'][0]['errorCode'], 'OWNED_ATTACHMENT_IDENTITY_CHANGED')

    def test_preexisting_image_is_never_attached_or_detached(self):
        verifier, image, mount = self.verifier_for_cleanup()
        verifier.image_info = Mock(return_value={'images': [attachment(image, mount)]})
        verifier.run = Mock()
        with self.assertRaisesRegex(RuntimeError, 'SOURCE_IMAGE_ALREADY_ATTACHED'):
            verifier.install_dmg(self.root / 'unused.app')
        verifier.run.assert_not_called()

    def test_main_preserves_partial_diagnostics_on_source_signature_failure(self):
        output = self.root / 'evidence.json'
        partial = {'schemaVersion': 1, 'status': 'RUNNING', 'checks': [], 'commands': [{'name': 'source-codesign-before', 'passed': False}]}
        verifier = Mock(report=partial)
        verifier.execute.side_effect = RuntimeError('COMMAND_FAILED_SOURCE_CODESIGN_BEFORE')
        with patch.object(installation, 'Verifier', return_value=verifier), contextlib.redirect_stdout(io.StringIO()):
            code = installation.main(['--candidate', str(self.root / 'unused.json'), '--artifacts-directory', str(self.root), '--output', str(output)])
        self.assertEqual(code, 2)
        report = json.loads(output.read_text(encoding='utf-8'))
        self.assertEqual(report['commands'], partial['commands'])
        self.assertEqual(report['errorCode'], 'COMMAND_FAILED_SOURCE_CODESIGN_BEFORE')

    def test_process_record_requires_launch_token_harness_and_exact_product(self):
        record = {'status': 'CAPTURED_PRODUCT_PROCESS', 'launchToken': 'token', 'harnessPid': 100,
                  'executable': 'installed/MultiZen', 'product': {'pid': 200, 'start': '12345', 'pgid': 200}}
        self.assertEqual(installation.validate_process_record(record, 'token', 100, 'installed/MultiZen'), record['product'])
        for token, pid, executable in [('other', 100, 'installed/MultiZen'), ('token', 101, 'installed/MultiZen'), ('token', 100, 'other')]:
            with self.subTest(token=token, pid=pid, executable=executable), self.assertRaisesRegex(RuntimeError, 'PRODUCT_PROCESS_RECORD_BINDING_MISMATCH'):
                installation.validate_process_record(record, token, pid, executable)
        for product in ({'pid': 200, 'start': '0', 'pgid': 200}, {'pid': 200, 'start': '12345', 'pgid': 201}):
            with self.assertRaisesRegex(RuntimeError, 'PRODUCT_PROCESS_IDENTITY_INVALID'):
                installation.validate_process_record({**record, 'product': product}, 'token', 100, 'installed/MultiZen')
        with self.assertRaisesRegex(RuntimeError, 'PRODUCT_PROCESS_IDENTITY_NOT_CAPTURED'):
            installation.validate_process_record({**record, 'status': 'SPAWNING_PRODUCT', 'product': None}, 'token', 100, 'installed/MultiZen')

    def test_controller_timeout_escalates_only_its_owned_group(self):
        class Signals(IntEnum):
            SIGTERM = 15
            SIGKILL = 9
        child = Mock(pid=321)
        child.poll.side_effect = [None, None, -9]
        child.wait.side_effect = [installation.subprocess.TimeoutExpired('fixture', 3), -9]
        with patch.object(installation, 'signal', Signals), patch.object(installation.os, 'getpgid', return_value=321, create=True), patch.object(installation.os, 'killpg', create=True) as kill, patch.object(installation, 'group_exists', return_value=False):
            result = installation.terminate_controller(child)
        self.assertEqual([call.args for call in kill.call_args_list], [(321, 15), (321, 9)])
        self.assertTrue(result['confirmed'])
        self.assertEqual(result['signals'], ['SIGTERM', 'SIGKILL'])

    def test_controller_never_signals_a_changed_process_group(self):
        class Signals(IntEnum):
            SIGTERM = 15
            SIGKILL = 9
        child = Mock(pid=321); child.poll.return_value = None
        with patch.object(installation, 'signal', Signals), patch.object(installation.os, 'getpgid', return_value=777, create=True), patch.object(installation.os, 'killpg', create=True) as kill:
            with self.assertRaisesRegex(RuntimeError, 'OWNED_CONTROLLER_PROCESS_GROUP_CHANGED'):
                installation.terminate_controller(child)
            kill.assert_not_called()

    def test_product_cleanup_checks_identity_before_signalling_independent_group(self):
        class Signals(IntEnum):
            SIGTERM = 15
            SIGKILL = 9
        executable = self.root / 'MultiZen'
        record = self.root / 'process.json'
        record.write_text(json.dumps({'status': 'CAPTURED_PRODUCT_PROCESS', 'launchToken': 'fixture', 'harnessPid': 100,
            'executable': executable.relative_to(installation.ROOT).as_posix(), 'product': {'pid': 200, 'start': '12345', 'pgid': 200}}), encoding='utf-8')
        product = {'record': record, 'token': 'fixture', 'executable': executable, 'host': self.root / 'unexecuted-host'}
        verifier = installation.Verifier.__new__(installation.Verifier)
        verifier.inspect_product_process = Mock(side_effect=[{'pid': 200, 'start': '12345', 'status': 'same-running'}, {'pid': 200, 'status': 'missing'}])
        with patch.object(installation, 'signal', Signals), patch.object(installation.os, 'getpgid', return_value=200, create=True), patch.object(installation.os, 'killpg', create=True) as kill, patch.object(installation, 'group_exists', return_value=False):
            result = verifier.product_cleanup(product, SimpleNamespace(pid=100))
        kill.assert_called_once_with(200, 15)
        self.assertTrue(result['confirmed']); self.assertTrue(result['forced'])
        verifier.inspect_product_process = Mock(return_value={'pid': 200, 'start': '99999', 'status': 'different'})
        with patch.object(installation, 'signal', Signals), patch.object(installation.os, 'killpg', create=True) as kill, patch.object(installation, 'group_exists', return_value=False):
            result = verifier.product_cleanup(product, SimpleNamespace(pid=100))
            kill.assert_not_called()
        self.assertTrue(result['confirmed']); self.assertFalse(result['forced'])

    def test_run_timeout_reports_controller_and_separate_product_cleanup(self):
        verifier = installation.Verifier.__new__(installation.Verifier)
        verifier.output = self.root / 'evidence.json'; verifier.commands = []
        verifier.report = {'cleanupErrors': []}
        verifier.product_cleanup = Mock(return_value={'confirmed': True, 'productSpawned': True, 'forced': True})
        child = Mock(pid=321); child.poll.return_value = None
        child.wait.side_effect = installation.subprocess.TimeoutExpired('fixture', 1)
        with patch.object(installation.subprocess, 'Popen', return_value=child) as popen, patch.object(installation, 'terminate_controller', return_value={'confirmed': True}) as terminate:
            with self.assertRaisesRegex(RuntimeError, 'COMMAND_FAILED_TEST_SMOKE'):
                verifier.run('test-smoke', ['never-executed'], timeout=1, product={'fixture': True})
        self.assertTrue(popen.call_args.kwargs['start_new_session'])
        self.assertNotEqual(popen.call_args.kwargs['stdout'], installation.subprocess.PIPE)
        terminate.assert_called_once_with(child)
        verifier.product_cleanup.assert_called_once_with({'fixture': True}, child)
        self.assertTrue(verifier.commands[0]['timedOut'])
        self.assertTrue(verifier.commands[0]['productCleanup']['confirmed'])
        self.assertFalse(verifier.commands[0]['passed'])

    def test_logs_use_a_bounded_tail(self):
        data, truncated = installation.bounded_tail(io.BytesIO(b'a' * 100000 + b'end'), 100)
        self.assertEqual(len(data), 100); self.assertTrue(data.endswith(b'end')); self.assertTrue(truncated)


if __name__ == '__main__':
    unittest.main()
