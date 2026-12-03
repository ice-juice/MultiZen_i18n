"""Authenticated metadata and hostile ZIP contract checks; no remote service calls."""
import hashlib
import importlib.util
import json
from pathlib import Path
import stat
import tempfile
import unittest
import zipfile

spec = importlib.util.spec_from_file_location('native_intake', Path(__file__).with_name('intake-native-artifacts.py'))
M = importlib.util.module_from_spec(spec)
spec.loader.exec_module(M)


class IntakeTests(unittest.TestCase):
    def metadata(self):
        return [{'id': index + 1, 'name': f'xray-native-release-{target}-2', 'expired': False, 'size_in_bytes': 30,
                 'digest': 'sha256:' + 'a' * 64, 'workflow_run': {'id': 123, 'head_sha': 'b' * 64}}
                for index, target in enumerate(M.TARGETS)]

    def test_exact_five_current_attempts_ignore_old_names(self):
        values = self.metadata()
        values.append({**values[0], 'id': 91, 'name': values[0]['name'][:-1] + '1'})
        self.assertEqual(set(M.select_artifacts(values, 123, 2, 'b' * 64)), set(M.TARGETS))

    def test_missing_duplicate_wrong_source_expired_or_digestless_bundle_is_refused(self):
        for change in [lambda rows: rows.pop(), lambda rows: rows.append(rows[0]),
                       lambda rows: rows[0].update(expired=True), lambda rows: rows[0].update(digest=''),
                       lambda rows: rows[0].update(workflow_run={'id': 124, 'head_sha': 'b' * 64}),
                       lambda rows: rows[0].update(workflow_run={'id': 123, 'head_sha': 'c' * 64})]:
            rows = self.metadata()
            change(rows)
            with self.assertRaises(ValueError):
                M.select_artifacts(rows, 123, 2, 'b' * 64)

    def test_digest_verified_archive_preserves_native_bytes(self):
        with tempfile.TemporaryDirectory(prefix='xray-intake-test-') as folder:
            root = Path(folder).resolve()
            archive = root / 'bundle.zip'
            with zipfile.ZipFile(archive, 'w') as bundle:
                bundle.writestr('assets/', b'')
                bundle.writestr('assets/test.AppImage', b'actual-fixture-bytes')
                bundle.writestr('receipt.json', b'{"status":"INCOMPLETE_NATIVE_RELEASE_RECEIPT"}\r\n')
            expected = M.digest(archive)
            result = M.extract_verified(archive, root / 'bundle', expected)
            self.assertEqual((root / 'bundle/assets/test.AppImage').read_bytes(), b'actual-fixture-bytes')
            self.assertEqual((root / 'bundle/receipt.json').read_bytes(), b'{"status":"INCOMPLETE_NATIVE_RELEASE_RECEIPT"}\r\n')
            self.assertEqual(result['archiveSha256'], expected)
            with self.assertRaisesRegex(ValueError, 'DOWNLOADED_ARTIFACT_DIGEST_MISMATCH'):
                M.extract_verified(archive, root / 'second', '0' * 64)

    def test_traversal_case_collision_symlink_or_special_file_is_refused_before_extraction(self):
        with tempfile.TemporaryDirectory(prefix='xray-intake-test-') as folder:
            root = Path(folder).resolve()
            for number, names in enumerate([['../escaped'], ['/absolute'], ['a\\b'], ['C:drive'], ['a//b'], ['RECEIPT.JSON']]):
                archive = root / f'bad-{number}.zip'
                with zipfile.ZipFile(archive, 'w') as bundle:
                    bundle.writestr('receipt.json', b'{}')
                    for name in names:
                        info = zipfile.ZipInfo('placeholder')
                        info.filename = name  # Preserve hostile central-directory spelling on Windows too.
                        bundle.writestr(info, b'bad')
                output = root / f'out-{number}'
                with self.assertRaises(ValueError):
                    M.extract_verified(archive, output, M.digest(archive))
                self.assertFalse(output.exists())
            for kind in (stat.S_IFLNK, stat.S_IFIFO, stat.S_IFCHR):
                archive = root / f'kind-{kind}.zip'
                info = zipfile.ZipInfo('unsafe')
                info.create_system = 3
                info.external_attr = (kind | 0o600) << 16
                with zipfile.ZipFile(archive, 'w') as bundle:
                    bundle.writestr('receipt.json', b'{}')
                    bundle.writestr(info, b'target')
                with self.assertRaises(ValueError):
                    M.extract_verified(archive, root / f'out-{kind}', M.digest(archive))

    def test_download_redirect_stays_https_on_known_artifact_storage_without_userinfo(self):
        self.assertEqual(M.download_url('https://results.blob.core.windows.net/artifact?sig=opaque'),
                         'https://results.blob.core.windows.net/artifact?sig=opaque')
        for url in ['http://results.blob.core.windows.net/a', 'https://example.invalid/a',
                    'https://results.blob.core.windows.net.evil.invalid/a',
                    'https://user:password@results.blob.core.windows.net/a',
                    'https://results.blob.core.windows.net:444/a']:
            with self.assertRaises(ValueError):
                M.download_url(url)


if __name__ == '__main__':
    unittest.main()
