"""Byte-selection tests; tiny fixtures do not establish native product acceptance."""
import hashlib
import importlib.util
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('retention', Path(__file__).with_name('retain-native-candidate.py'))
M = importlib.util.module_from_spec(spec)
spec.loader.exec_module(M)


class RetentionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='xray-native-retention-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.context = {'sourceCommit': 'a' * 64, 'runId': 123, 'runAttempt': 2}

    def file(self, path, content=b'fixture-only'):
        path = self.root / path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        return path

    def package(self, target):
        base = f'apps/desktop/release/xray-product-ci/product-ci-123-2/{target}'
        executable = self.file(base + '/unpacked/program')
        candidate = {'sourceCommit': 'a' * 64, 'platformKey': target, 'executable': executable.relative_to(self.root).as_posix()}
        return base, candidate

    def test_exact_installed_nsis_is_selected_and_mutation_refused(self):
        path = self.file('apps/desktop/release/installation/tested.exe')
        installation = {'producer': {'installer': path.relative_to(self.root).as_posix()}, 'installed': {'installerSha256': M.digest(path)}}
        candidate = {'sourceCommit': 'a' * 64, 'platformKey': 'win32-x64'}
        self.assertEqual(M.choose_artifacts(self.root, 'win32-x64', self.context, candidate, installation), {'nsis': path})
        path.write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'INSTALLED_NSIS_BYTES_CHANGED'):
            M.choose_artifacts(self.root, 'win32-x64', self.context, candidate, installation)

    def test_two_mac_archives_and_single_linux_image_use_accepted_hashes(self):
        for target in ('darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'):
            base, candidate = self.package(target)
            roles = {'appimage': '.AppImage'} if target.startswith('linux') else {'dmg': '.dmg', 'zip': '.zip'}
            files = {role: self.file(base + '/already-tested' + extension, (target + role).encode()) for role, extension in roles.items()}
            hashes = {role: M.digest(path) for role, path in files.items()}
            installation = {'artifactSha256': hashes['appimage'] if target.startswith('linux') else hashes}
            self.assertEqual(M.choose_artifacts(self.root, target, self.context, candidate, installation), files)

    def test_duplicate_or_absent_matching_image_does_not_choose_arbitrarily(self):
        base, candidate = self.package('linux-arm64')
        original = self.file(base + '/one.AppImage')
        installation = {'artifactSha256': M.digest(original)}
        self.file(base + '/two.AppImage')
        with self.assertRaisesRegex(ValueError, 'ONE_ALREADY_TESTED_DISTRIBUTION_REQUIRED'):
            M.choose_artifacts(self.root, 'linux-arm64', self.context, candidate, installation)
        installation['artifactSha256'] = hashlib.sha256(b'absent').hexdigest()
        with self.assertRaisesRegex(ValueError, 'ONE_ALREADY_TESTED_DISTRIBUTION_REQUIRED'):
            M.choose_artifacts(self.root, 'linux-arm64', self.context, candidate, installation)

    def test_another_source_attempt_or_escaped_installer_is_refused(self):
        base, candidate = self.package('darwin-arm64')
        with self.assertRaisesRegex(ValueError, 'CANDIDATE_IDENTITY_MISMATCH'):
            M.choose_artifacts(self.root, 'darwin-arm64', self.context, {**candidate, 'sourceCommit': 'b' * 64}, {})
        with self.assertRaises((ValueError, FileNotFoundError)):
            M.choose_artifacts(self.root, 'darwin-arm64', {**self.context, 'runAttempt': 3}, candidate, {})
        with self.assertRaisesRegex(ValueError, 'OWNED_DISTRIBUTION_PATH_REQUIRED'):
            M.exact_file(self.root, '../other.exe')


if __name__ == '__main__':
    unittest.main()
