"""Identity/admission tests with synthetic HTTP bodies, without network or tokens."""
import importlib.util
import contextlib
import io
import http.client
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
import urllib.error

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


class TransportTests(unittest.TestCase):
    def transport(self, outcomes):
        class Response:
            status = 200
            def getheader(self, name): return None
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self, limit): return b'{"raw": "unchanged"}\r\n'
        state = {'time': 0, 'calls': [], 'delays': []}
        class Opener:
            def open(self, request, timeout):
                state['calls'].append((request.full_url, request.get_header('Authorization'), timeout))
                value = outcomes.pop(0)
                if isinstance(value, BaseException): raise value
                return Response()
        def pause(delay):
            state['delays'].append(delay)
            state['time'] += delay
        return M.authenticated_request('synthetic-token', Opener(), lambda: state['time'], pause), state

    def http(self, code):
        return urllib.error.HTTPError('https://api.github.com/synthetic', code, 'synthetic', {}, None)

    def test_transient_get_retries_same_origin_without_changing_raw_response(self):
        request, state = self.transport([self.http(502), urllib.error.URLError('synthetic'), True])
        with contextlib.redirect_stdout(io.StringIO()) as captured:
            result = request('/repos/' + M.REPOSITORY + '/actions/runs/123/attempts/2/jobs?per_page=100&page=1')
        self.assertEqual(result, b'{"raw": "unchanged"}\r\n')
        self.assertEqual(state['delays'], [1, 2])
        self.assertEqual(len(set(state['calls'])), 1)
        self.assertNotIn('synthetic-token', captured.getvalue())
        self.assertNotIn('https://', captured.getvalue())

    def test_denials_and_redirects_do_not_retry_and_transient_attempts_are_bounded(self):
        for code in (301, 401, 403, 404, 429):
            request, state = self.transport([self.http(code)])
            with self.assertRaisesRegex(ValueError, 'ACTIONS_API_HTTP_' + str(code)):
                request('/repos/' + M.REPOSITORY + '/actions/runs/123')
            self.assertEqual(len(state['calls']), 1)
        request, state = self.transport([self.http(502)] * 3)
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaisesRegex(ValueError, 'ACTIONS_API_HTTP_502'):
            request('/repos/' + M.REPOSITORY + '/actions/runs/123')
        self.assertEqual(len(state['calls']), 3)
        request, state = self.transport([ValueError('API_REDIRECT_REFUSED')])
        with self.assertRaisesRegex(ValueError, 'API_REDIRECT_REFUSED'):
            request('/repos/' + M.REPOSITORY + '/actions/runs/123')
        self.assertEqual(len(state['calls']), 1)

    def test_collection_deadline_is_shared_and_external_paths_are_rejected(self):
        request, state = self.transport([True])
        for path in ('https://example.invalid', '/repos/other/repo/actions/runs/123'):
            with self.assertRaisesRegex(ValueError, 'FIXED_ACTIONS_API_PATH_REQUIRED'): request(path)
        state['time'] = 240
        with self.assertRaisesRegex(ValueError, 'ACTIONS_API_COLLECTION_DEADLINE'):
            request('/repos/' + M.REPOSITORY + '/actions/runs/123')
        self.assertEqual(state['calls'], [])

    def test_total_deadline_bounds_slow_open_and_unfinished_response_body(self):
        for phase in ('open', 'body'):
            entered, release, finished = threading.Event(), threading.Event(), threading.Event()
            class Response:
                status = 200
                def getheader(self, name): return None
                def __enter__(self): return self
                def __exit__(self, *args): finished.set()
                def read(self, limit):
                    if phase == 'body':
                        entered.set()
                        release.wait(2)
                    return b'{}'
            class Opener:
                def open(self, req, timeout):
                    if phase == 'open':
                        entered.set()
                        release.wait(2)
                    return Response()
            request = M.authenticated_request('synthetic-token', Opener(), budget_seconds=0.05)
            started = time.monotonic()
            try:
                with self.assertRaisesRegex(ValueError, 'ACTIONS_API_COLLECTION_DEADLINE'):
                    request('/repos/' + M.REPOSITORY + '/actions/runs/123')
                self.assertTrue(entered.is_set())
                self.assertLess(time.monotonic() - started, 1)
            finally:
                release.set()
                self.assertTrue(finished.wait(1))

    def test_actual_http_parser_rejects_truncated_valid_json_and_keeps_complete_bytes(self):
        body = b'{"id":123,"run_attempt":2}\r\n'
        class Socket:
            def __init__(self, wire): self.wire = wire
            def makefile(self, *args): return io.BytesIO(self.wire)
        for extra in (0, 100):
            calls = []
            class Opener:
                def open(self, req, timeout):
                    calls.append(req.full_url)
                    wire = b'HTTP/1.1 200 OK\r\nContent-Length: ' + str(len(body) + extra).encode() + b'\r\n\r\n' + body
                    response = http.client.HTTPResponse(Socket(wire))
                    response.begin()
                    return response
            request = M.authenticated_request('synthetic-token', Opener(), pause=lambda _: None)
            if extra:
                with contextlib.redirect_stdout(io.StringIO()), self.assertRaisesRegex(ValueError, 'ACTIONS_API_NETWORK_FAILURE'):
                    request('/repos/' + M.REPOSITORY + '/actions/runs/123')
                self.assertEqual(len(calls), 3)
            else:
                self.assertEqual(request('/repos/' + M.REPOSITORY + '/actions/runs/123'), body)
                self.assertEqual(len(calls), 1)


if __name__ == '__main__':
    unittest.main()
