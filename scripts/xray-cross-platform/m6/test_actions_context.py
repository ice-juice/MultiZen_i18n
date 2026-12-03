"""Identity/admission tests with synthetic HTTP bodies, without network or tokens."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('actions_context', Path(__file__).with_name('collect-actions-context.py'))
M = importlib.util.module_from_spec(spec)
spec.loader.exec_module(M)


class ContextTests(unittest.TestCase):
    def setUp(self):
        self.env = {'GITHUB_ACTIONS': 'true', 'RUNNER_ENVIRONMENT': 'github-hosted', 'GITHUB_REPOSITORY': M.REPOSITORY,
                    'GITHUB_API_URL': 'https://api.github.com', 'GITHUB_SHA': 'a' * 64, 'PRODUCT_PLATFORM': 'linux-arm64',
                    'GITHUB_RUN_ID': '123', 'GITHUB_RUN_ATTEMPT': '2', 'GITHUB_JOB': 'linux-product', 'RUNNER_NAME': 'Owned runner 1'}
        self.expected = M.context(self.env)
        self.run = {'id': 123, 'run_attempt': 2, 'head_sha': 'a' * 64, 'repository': {'full_name': M.REPOSITORY},
                    'status': 'in_progress', 'conclusion': None}
        self.job = {'id': 456, 'run_id': 123, 'run_attempt': 2, 'head_sha': 'a' * 64, 'name': 'M5 UNPACKED + APPIMAGE linux-arm64',
                    'runner_name': 'Owned runner 1', 'status': 'in_progress', 'conclusion': None}

    def test_exact_raw_bytes_are_retained_without_granting_acceptance(self):
        raw_run = (json.dumps(self.run, indent=2) + '\r\n').encode()
        raw_job = (json.dumps(self.job, indent=2) + '\n').encode()
        pages = json.dumps({'total_count': 1, 'jobs': [self.job]}).encode()
        def request(path):
            if path.endswith('/jobs/456'):
                return raw_job
            if '?per_page=' in path:
                return pages
            return raw_run
        with tempfile.TemporaryDirectory(prefix='xray-actions-context-') as directory:
            output = Path(directory).resolve() / 'context'
            result = M.collect(output, self.env, request)
            self.assertEqual((output / 'run.json').read_bytes(), raw_run)
            self.assertEqual((output / 'job.json').read_bytes(), raw_job)
            self.assertFalse(result['acceptanceGranted'])
            self.assertEqual(result['jobId'], 456)
            with self.assertRaisesRegex(ValueError, 'NEW_CONTEXT_DIRECTORY_REQUIRED'):
                M.collect(output, self.env, request)

    def test_wrong_run_attempt_source_repository_and_runner_are_refused(self):
        for key, value in [('id', 124), ('run_attempt', 1), ('head_sha', 'b' * 64), ('repository', {'full_name': 'another/repo'})]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                M.validate_run({**self.run, key: value}, self.expected)
        for key, value in [('run_id', 124), ('run_attempt', 1), ('head_sha', 'b' * 64), ('runner_name', 'Another runner'), ('name', 'PRODUCT darwin-arm64')]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                M.select_job([{**self.job, key: value}], self.expected)

    def test_ambiguous_reusable_jobs_and_duplicate_pages_are_refused(self):
        reused = {**self.job, 'name': 'Linux validation / ' + self.job['name']}
        self.assertEqual(M.select_job([reused], self.expected)['id'], 456)
        with self.assertRaisesRegex(ValueError, 'ONE_EXACT_NATIVE_JOB_REQUIRED'):
            M.select_job([self.job, reused], self.expected)
        with tempfile.TemporaryDirectory(prefix='xray-actions-context-') as directory:
            def request(path):
                return json.dumps({'total_count': 2, 'jobs': [self.job, self.job]} if '?per_page=' in path else self.run).encode()
            with self.assertRaisesRegex(ValueError, 'COMPLETE_UNIQUE_JOB_LIST_REQUIRED'):
                M.collect(Path(directory).resolve() / 'context', self.env, request)

    def test_non_hosted_and_external_api_contexts_are_refused(self):
        for key, value in [('GITHUB_ACTIONS', 'false'), ('RUNNER_ENVIRONMENT', 'self-hosted'), ('GITHUB_API_URL', 'https://example.invalid'),
                           ('GITHUB_SHA', 'a' * 40), ('GITHUB_JOB', 'publisher'), ('PRODUCT_PLATFORM', 'linux-riscv64')]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                M.context({**self.env, key: value})
        with self.assertRaisesRegex(ValueError, 'API_REDIRECT_REFUSED'):
            M.NoRedirect().redirect_request(None, None, 302, 'Found', {}, 'https://example.invalid')


if __name__ == '__main__':
    unittest.main()
