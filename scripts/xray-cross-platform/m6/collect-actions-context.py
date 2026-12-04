"""Read this native job's authenticated Actions identity; never build or publish."""
import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import queue
import threading
import time
import urllib.error
import urllib.request

REPOSITORY = 'ice-juice/MultiZen_i18n'
MAX_BYTES = 2 * 1024 * 1024
TARGETS = {'win32-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'}


def need(condition, message):
    if not condition:
        raise ValueError(message)


def context(environment):
    need(environment.get('GITHUB_ACTIONS') == 'true' and environment.get('RUNNER_ENVIRONMENT') == 'github-hosted', 'HOSTED_ACTIONS_REQUIRED')
    need(environment.get('GITHUB_REPOSITORY') == REPOSITORY, 'REPOSITORY_MISMATCH')
    need(environment.get('GITHUB_API_URL') == 'https://api.github.com', 'EXPECTED_API_ORIGIN_REQUIRED')
    commit = environment.get('GITHUB_SHA', '')
    need(re.fullmatch('[0-9a-f]{64}', commit), 'EXACT_SHA256_CANDIDATE_REQUIRED')
    target = environment.get('PRODUCT_PLATFORM')
    need(target in TARGETS, 'EXACT_NATIVE_TARGET_REQUIRED')
    run, attempt = environment.get('GITHUB_RUN_ID', ''), environment.get('GITHUB_RUN_ATTEMPT', '')
    need(re.fullmatch('[1-9][0-9]*', run) and re.fullmatch('[1-9][0-9]*', attempt), 'EXACT_RUN_ATTEMPT_REQUIRED')
    job = 'linux-product' if target.startswith('linux-') else 'product'
    need(environment.get('GITHUB_JOB') == job and environment.get('RUNNER_NAME'), 'NATIVE_JOB_IDENTITY_REQUIRED')
    return {'runId': int(run), 'runAttempt': int(attempt), 'sourceCommit': commit, 'platformKey': target,
            'job': job, 'runnerName': environment['RUNNER_NAME']}


def validate_run(value, expected):
    need(value.get('id') == expected['runId'] and value.get('run_attempt') == expected['runAttempt'], 'API_RUN_ATTEMPT_MISMATCH')
    need(value.get('head_sha') == expected['sourceCommit'], 'API_COMMIT_MISMATCH')
    need(value.get('repository', {}).get('full_name') == REPOSITORY, 'API_REPOSITORY_MISMATCH')


def select_job(jobs, expected):
    label = ('M5 UNPACKED + APPIMAGE ' if expected['job'] == 'linux-product' else 'PRODUCT ') + expected['platformKey']
    matches = [value for value in jobs if value.get('name') == label or value.get('name', '').endswith(' / ' + label)]
    need(len(matches) == 1, 'ONE_EXACT_NATIVE_JOB_REQUIRED')
    value = matches[0]
    need(value.get('run_id') == expected['runId'] and value.get('run_attempt') == expected['runAttempt'], 'API_JOB_ATTEMPT_MISMATCH')
    need(value.get('head_sha') == expected['sourceCommit'], 'API_JOB_COMMIT_MISMATCH')
    need(value.get('runner_name') == expected['runnerName'], 'API_JOB_RUNNER_MISMATCH')
    need(type(value.get('id')) is int and value['id'] > 0, 'API_JOB_ID_REQUIRED')
    # The current job is normally still running. Its conclusion grants no acceptance.
    return value


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, new_url):
        raise ValueError('API_REDIRECT_REFUSED')


def authenticated_request(token, opener=None, clock=time.monotonic, pause=time.sleep, budget_seconds=240):
    """Retry only transient GET failures at the same origin, within one collection budget."""
    need(isinstance(token, str) and token and '\n' not in token and '\r' not in token, 'SCOPED_ACTIONS_READ_TOKEN_REQUIRED')
    opener = opener or urllib.request.build_opener(NoRedirect())
    need(0 < budget_seconds <= 240, 'BOUNDED_ACTIONS_API_BUDGET_REQUIRED')
    deadline = clock() + budget_seconds

    def read_before_deadline(req, remaining):
        # urllib's timeout only bounds socket inactivity. A daemon handles the entire
        # GET so a slowly trickling body cannot keep this CLI alive past its budget.
        result = queue.Queue(maxsize=1)

        def read_response():
            try:
                with opener.open(req, timeout=min(30, remaining)) as response:
                    need(response.status == 200, 'API_SUCCESS_REQUIRED')
                    length = response.getheader('Content-Length')
                    if length is not None:
                        need(re.fullmatch('[0-9]+', length) and 0 < int(length) <= MAX_BYTES, 'BOUNDED_API_CONTENT_LENGTH_REQUIRED')
                    raw = response.read(MAX_BYTES + 1)
                    if length is not None and len(raw) < int(length):
                        raise http.client.IncompleteRead(raw, int(length) - len(raw))
                    need(0 < len(raw) <= MAX_BYTES and (length is None or len(raw) == int(length)), 'BOUNDED_COMPLETE_API_BODY_REQUIRED')
                result.put((True, raw))
            except Exception as error:
                result.put((False, error))

        threading.Thread(target=read_response, daemon=True).start()
        try:
            success, value = result.get(timeout=max(0, deadline - clock()))
        except queue.Empty:
            raise ValueError('ACTIONS_API_COLLECTION_DEADLINE') from None
        need(clock() < deadline, 'ACTIONS_API_COLLECTION_DEADLINE')
        if not success:
            raise value
        return value

    def request(path):
        need(path.startswith('/repos/' + REPOSITORY + '/actions/') and not any(c in path for c in '\r\n#'), 'FIXED_ACTIONS_API_PATH_REQUIRED')
        for attempt in range(3):
            remaining = deadline - clock()
            need(remaining > 0, 'ACTIONS_API_COLLECTION_DEADLINE')
            req = urllib.request.Request('https://api.github.com' + path, headers={
                'Authorization': 'Bearer ' + token, 'Accept': 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'MultiZen-native-evidence'})
            try:
                return read_before_deadline(req, remaining)
            except urllib.error.HTTPError as error:
                code = 'ACTIONS_API_HTTP_' + str(error.code)
                transient = error.code in (500, 502, 503, 504)
                error.close()
            except (urllib.error.URLError, TimeoutError, http.client.IncompleteRead, ConnectionError):
                code, transient = 'ACTIONS_API_NETWORK_FAILURE', True
            if not transient or attempt == 2:
                raise ValueError(code) from None
            delay = attempt + 1
            need(deadline - clock() > delay, 'ACTIONS_API_COLLECTION_DEADLINE')
            # No response bodies, headers, token, redirect or query URL is logged.
            print(json.dumps({'status': 'RETRY_AUTHENTICATED_ACTIONS_GET', 'attempt': attempt + 1, 'reason': code}), flush=True)
            pause(delay)
        raise AssertionError('unreachable')

    return request


def collect(output, environment, request=None):
    expected = context(environment)
    output = Path(output).absolute()
    need(not output.exists(), 'NEW_CONTEXT_DIRECTORY_REQUIRED')
    output.parent.mkdir(parents=True, exist_ok=True)
    need(output.parent.resolve() == output.parent, 'CONTEXT_PARENT_REDIRECTED')
    output.mkdir()
    evidence = []
    if request is None:
        request = authenticated_request(environment.get('GH_TOKEN'))

    def read(path, name):
        raw = request(path)
        need(isinstance(raw, bytes) and 0 < len(raw) <= MAX_BYTES, 'BOUNDED_API_JSON_REQUIRED')
        value = json.loads(raw)
        with (output / name).open('xb') as stream:
            stream.write(raw)
        evidence.append({'path': name, 'apiPath': path, 'sha256': hashlib.sha256(raw).hexdigest(), 'bytes': len(raw)})
        return value

    prefix = '/repos/' + REPOSITORY + '/actions'
    attempt_path = f"{prefix}/runs/{expected['runId']}/attempts/{expected['runAttempt']}"
    run = read(attempt_path, 'run.json')
    validate_run(run, expected)
    jobs, total = [], None
    for page in range(1, 5):
        values = read(attempt_path + f'/jobs?per_page=100&page={page}', f'jobs-page-{page}.json')
        need(type(values.get('total_count')) is int and 0 < values['total_count'] <= 400 and isinstance(values.get('jobs'), list), 'BOUNDED_JOBS_REQUIRED')
        need(total is None or total == values['total_count'], 'JOB_LIST_CHANGED_DURING_COLLECTION')
        total = values['total_count']
        jobs.extend(values['jobs'])
        if len(jobs) >= total:
            break
    need(len(jobs) == total and len({value['id'] for value in jobs}) == total, 'COMPLETE_UNIQUE_JOB_LIST_REQUIRED')
    selected = select_job(jobs, expected)
    job = read(prefix + '/jobs/' + str(selected['id']), 'job.json')
    need(select_job([job], expected)['id'] == selected['id'], 'EXACT_JOB_LOOKUP_MISMATCH')
    receipt = {'schemaVersion': 1, 'kind': 'XRAY_AUTHENTICATED_ACTIONS_CONTEXT', 'status': 'PASS_API_IDENTITY',
               **expected, 'jobId': job['id'], 'files': evidence, 'acceptanceGranted': False,
               'scope': 'Authenticated raw run and current native job identity only; product gates remain independent'}
    (output / 'context.json').write_text(json.dumps(receipt, indent=2) + '\n', encoding='utf-8')
    return receipt


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    result = collect(args.output, os.environ)
    print(json.dumps({key: result[key] for key in ('status', 'runId', 'runAttempt', 'platformKey', 'jobId', 'acceptanceGranted')}))
