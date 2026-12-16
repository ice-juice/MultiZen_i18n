"""Authenticated metadata and hostile ZIP contract checks; no remote service calls."""
import hashlib
import importlib.util
import json
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch
import urllib.error
import zipfile

spec = importlib.util.spec_from_file_location('native_intake', Path(__file__).with_name('intake-native-artifacts.py'))
M = importlib.util.module_from_spec(spec)
spec.loader.exec_module(M)


class IntakeTests(unittest.TestCase):
    def test_missing_newer_failed_job_cannot_fall_back_to_old_pass(self):
        attempts = {'win32-x64': 1, 'darwin-arm64': 2}
        job = {'run_id': 200, 'run_attempt': 2, 'name': 'native-desktop / PRODUCT darwin-arm64'}
        page = {'total_count': 1, 'jobs': [job]}
        original = dict(job, name='native-desktop / PRODUCT win32-x64', id=20, run_attempt=1,
                        started_at='2026-12-16T15:00:00Z', completed_at='2026-12-16T15:30:00Z',
                        head_sha='b'*64, conclusion='success', steps=[{'name':'verified','conclusion':'success'}])
        def history(n):
            return page if n == 2 else {'total_count':1, 'jobs':[original]}
        M.verify_partial_rerun(attempts, 200, 2, history)
        job.update(original, id=30, run_attempt=2)
        M.verify_partial_rerun(attempts, 200, 2, history)
        job.update(completed_at='2026-12-16T15:59:00Z')
        with self.assertRaisesRegex(ValueError, 'NEWER_PRODUCER_WITHOUT_ARTIFACT'):
            M.verify_partial_rerun(attempts, 200, 2, history)
        job.update(name='native-desktop / PRODUCT win32-x64', conclusion='failure')
        with self.assertRaisesRegex(ValueError, 'NEWER_PRODUCER_WITHOUT_ARTIFACT'):
            M.verify_partial_rerun(attempts, 200, 2, history)
        page['total_count'] = 2
        with self.assertRaisesRegex(ValueError, 'INCOMPLETE_RERUN_JOB_HISTORY'):
            M.verify_partial_rerun(attempts, 200, 2, history)

    def test_partial_rerun_selects_each_latest_producer_without_resurrecting_expired_artifacts(self):
        targets = ('win32-x64', 'darwin-x64', 'darwin-arm64')
        rows = self.metadata()
        arm = next(row for row in rows if 'darwin-arm64' in row['name'])
        rows.extend([{**arm, 'id': 30, 'name': 'xray-native-release-darwin-arm64-3'},
                     {**arm, 'id': 40, 'name': 'xray-native-release-darwin-arm64-4'}])
        attempts = M.producer_attempts(rows, targets, 3)
        self.assertEqual(attempts, {'win32-x64': 2, 'darwin-x64': 2, 'darwin-arm64': 3})
        self.assertEqual(M.select_artifacts(rows, 123, 3, 'b'*64, targets, attempts)['darwin-arm64']['id'], 30)
        rows[-2]['expired'] = True
        with self.assertRaisesRegex(ValueError, 'AVAILABLE_EXACT_ARTIFACT'):
            M.select_artifacts(rows, 123, 3, 'b'*64, targets, attempts)
        with self.assertRaisesRegex(ValueError, 'NO_NATIVE_ARTIFACT'):
            M.producer_attempts(rows, targets, 1)

    def test_only_successful_original_job_on_exact_release_tag_can_supply_a_platform(self):
        repo = {'full_name': M.REPOSITORY}
        run = {'id': 111, 'run_attempt': 2, 'head_sha': 'a'*64, 'head_branch': 'v1.0.0',
               'status': 'completed', 'path': '.github/workflows/release.yml', 'event': 'workflow_dispatch',
               'repository': repo, 'head_repository': repo, 'conclusion': 'failure'}
        job = {'id': 999, 'run_id': 111, 'run_attempt': 2, 'head_sha': 'a'*64,
               'name': 'native-desktop / PRODUCT win32-x64', 'status': 'completed', 'conclusion': 'success',
               'steps': [{'name': 'Enforce the complete receipt when invoked for a release candidate',
                          'conclusion': 'success'}]}
        original = {'run': {'id': '111', 'attempt': '2', 'jobId': 999, 'job': job['name']},
                    'candidate': {'sourceCommit': 'a'*64}, 'platformKey': 'win32-x64',
                    'status': 'PASS_NATIVE_RELEASE_RECEIPT'}
        args = (111, 2, 'a'*64, 'win32-x64', 'v1.0.0')
        M.validate_producer(run, job, original, *args)
        for changes in ({'head_branch': 'main'}, {'event': 'pull_request'}, {'path': '.github/workflows/test.yml'},
                        {'head_repository': {'full_name': 'other/repo'}}, {'head_sha': 'c'*64}):
            with self.assertRaises(ValueError):
                M.validate_producer({**run, **changes}, job, original, *args)
        for changes in ({'id': 1000}, {'run_attempt': 1}, {'steps': []}, {'conclusion': 'failure'},
                        {'conclusion': 'cancelled'}, {'steps': [{**job['steps'][0], 'conclusion': 'skipped'}]}):
            with self.assertRaises(ValueError):
                M.validate_producer(run, {**job, **changes}, original, *args)

    @patch.object(M.time, 'sleep')
    def test_download_retry_is_bounded_and_does_not_hide_permission_or_integrity_errors(self, sleep):
        from unittest.mock import Mock
        read = Mock(side_effect=[TimeoutError(), urllib.error.HTTPError('url', 502, '', {}, None), b'ok'])
        self.assertEqual(M.read_with_retry(read), b'ok')
        self.assertEqual(sleep.call_count, 2)
        for error in (urllib.error.HTTPError('url', 403, '', {}, None), ValueError('bad digest')):
            read = Mock(side_effect=error)
            with self.assertRaises(type(error)):
                M.read_with_retry(read)
            self.assertEqual(read.call_count, 1)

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
