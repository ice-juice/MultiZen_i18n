"""Owned fake ELF/ASAR receipts test validation only; no sudo or native launch."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location('linux_a_helper_guards', HERE / 'baseline-helper.py')
HELPER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(HELPER)


def elf(machine):
    data = bytearray(64)
    data[:6] = b'\x7fELF\x02\x01'
    data[18:20] = machine.to_bytes(2, 'little')
    return data


class OwnedHelperTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='.fixture-', dir=HERE)
        self.addCleanup(self.temporary.cleanup)
        self.temp = Path(self.temporary.name).resolve()
        self.directory = self.temp / 'm6-linux-a-fixture'
        self.source = self.directory / 'source'
        self.package = self.source / 'apps/desktop/release/m6-native-a/linux-arm64-unpacked'
        (self.package / 'resources').mkdir(parents=True)
        self.executable = self.package / '@multizendesktop'
        self.executable.write_bytes(elf(183))
        (self.package / 'chrome-sandbox').write_bytes(elf(183))
        (self.package / 'resources/app.asar').write_bytes(b'unchanged old ASAR fixture')
        self.environment = {'GITHUB_SHA': 'a' * 64, 'GITHUB_RUN_ID': '123', 'GITHUB_RUN_ATTEMPT': '2'}
        self.owner = {'kind': 'M6_PRIVATE_LINUX_BASELINE', 'baselineSourceCommit': HELPER.BASELINE,
                      'verificationSourceCommit': self.environment['GITHUB_SHA'], 'target': 'linux-arm64',
                      'runId': '123', 'runAttempt': '2', 'sourceDirectory': str(self.source)}
        self.marker = self.directory / 'owner.json'
        self.marker.write_text(json.dumps(self.owner), encoding='utf-8')
        self.receipt = {'kind': 'M6_UNSIGNED_GENUINE_LINUX_BASELINE', 'baselineSourceCommit': HELPER.BASELINE,
                        'verificationSourceCommit': self.environment['GITHUB_SHA'], 'ownerMarker': str(self.marker),
                        'executable': str(self.executable), 'package': {'executableSha256': HELPER.HELPERS.digest(self.executable),
                        'appAsarSha256': HELPER.HELPERS.digest(self.package / 'resources/app.asar')}}

    def inspect(self):
        with patch.dict(os.environ, self.environment), patch.object(HELPER.subprocess, 'run', side_effect=AssertionError('No subprocess allowed in the pure guard')):
            return HELPER.owned_package(self.receipt, 'linux-arm64', self.temp)

    def test_exact_owned_old_package_is_read_only(self):
        before = {path: path.read_bytes() for path in self.directory.rglob('*') if path.is_file()}
        package, executable, helper, info = self.inspect()
        self.assertEqual(package, self.package)
        self.assertEqual(executable, self.executable)
        self.assertEqual(helper.name, 'chrome-sandbox')
        self.assertEqual(info.st_nlink, 1)
        self.assertEqual({path: path.read_bytes() for path in before}, before)

    def test_wrong_source_run_or_original_owner_directory_is_refused(self):
        for field, value in [('baselineSourceCommit', 'b' * 64), ('verificationSourceCommit', 'b' * 64),
                             ('runAttempt', '1'), ('target', 'linux-x64'), ('sourceDirectory', str(self.temp))]:
            changed = dict(self.owner)
            changed[field] = value
            self.marker.write_text(json.dumps(changed), encoding='utf-8')
            with self.assertRaises(RuntimeError):
                self.inspect()
        self.marker.write_text(json.dumps(self.owner), encoding='utf-8')
        self.receipt['executable'] = str(self.source / 'unrelated')
        with self.assertRaises(RuntimeError):
            self.inspect()

    def test_asar_changes_architecture_mismatch_and_helper_hardlink_are_refused(self):
        asar = self.package / 'resources/app.asar'
        original = asar.read_bytes()
        asar.write_bytes(b'B must not replace old A')
        with self.assertRaises(RuntimeError):
            self.inspect()
        asar.write_bytes(original)
        self.executable.write_bytes(elf(62))
        self.receipt['package']['executableSha256'] = hashlib.sha256(elf(62)).hexdigest()
        with self.assertRaises(RuntimeError):
            self.inspect()
        self.executable.write_bytes(elf(183))
        self.receipt['package']['executableSha256'] = hashlib.sha256(elf(183)).hexdigest()
        os.link(self.package / 'chrome-sandbox', self.package / 'helper-alias')
        with self.assertRaises(RuntimeError):
            self.inspect()


if __name__ == '__main__':
    unittest.main()
