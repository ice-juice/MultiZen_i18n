"""Byte-selection tests; tiny fixtures do not establish native product acceptance."""
import hashlib
import importlib.util
import copy
import json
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

    def windows_package(self):
        base, candidate = self.package('win32-x64')
        path = self.file(base + '/MultiZen-0.4.7-windows-x64-setup.exe')
        config = self.file('scripts/xray-cross-platform/m4/.runtime/task/builder.json', json.dumps({
            'extends': str(self.root / 'apps/desktop/packaging/windows/x64.json')}).encode())
        candidate['nsisInstaller'] = {'path': path.relative_to(self.root).as_posix(), 'sha256': M.digest(path),
            'bytes': path.stat().st_size, 'config': config.relative_to(self.root).as_posix(),
            'configSha256': M.digest(config), 'publish': 'never'}
        installation = {'producer': {'mode': 'normal-package-existing-installer', 'installer': candidate['nsisInstaller']['path'],
            'installerSha256': M.digest(path), 'configSha256': M.digest(config), 'publish': 'never'},
            'installed': {'installerSha256': M.digest(path)}}
        return path, config, candidate, installation

    def test_exact_installed_nsis_is_selected_and_mutation_refused(self):
        path, _, candidate, installation = self.windows_package()
        self.assertEqual(M.choose_artifacts(self.root, 'win32-x64', self.context, candidate, installation), {'nsis': path})
        path.write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'INSTALLED_NSIS_BYTES_CHANGED'):
            M.choose_artifacts(self.root, 'win32-x64', self.context, candidate, installation)

    def test_repackaged_or_another_nsis_cannot_replace_the_accepted_normal_output(self):
        path, _, candidate, installation = self.windows_package()
        for changed in ('mode', 'installer'):
            bad = copy.deepcopy(installation)
            bad['producer'][changed] = 'legacy-repackage' if changed == 'mode' else 'another.exe'
            with self.assertRaisesRegex(ValueError, 'ORIGINAL_NORMAL_NSIS_REQUIRED'):
                M.choose_artifacts(self.root, 'win32-x64', self.context, candidate, bad)
        self.file(path.parent.relative_to(self.root) / 'another.exe')
        with self.assertRaisesRegex(ValueError, 'ONE_SAME_JOB_NORMAL_NSIS_REQUIRED'):
            M.choose_artifacts(self.root, 'win32-x64', self.context, candidate, installation)

    def test_null_provider_or_changed_build_configuration_is_rejected(self):
        _, config, candidate, installation = self.windows_package()
        config.write_text(json.dumps({'extends': str(self.root / 'apps/desktop/packaging/windows/x64.json'), 'publish': None}))
        candidate['nsisInstaller']['configSha256'] = installation['producer']['configSha256'] = M.digest(config)
        with self.assertRaisesRegex(ValueError, 'NORMAL_NSIS_CONFIGURATION_CHANGED'):
            M.choose_artifacts(self.root, 'win32-x64', self.context, candidate, installation)

    def test_normal_installer_cannot_claim_a_publishing_build(self):
        _, _, candidate, installation = self.windows_package()
        for owner in (candidate['nsisInstaller'], installation['producer']):
            owner['publish'] = 'always'
            with self.assertRaisesRegex(ValueError, 'NSIS_PUBLISH_MODE_CHANGED'):
                M.choose_artifacts(self.root, 'win32-x64', self.context, candidate, installation)
            owner['publish'] = 'never'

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
