"""Dispatch exact-source native prerequisites once, then wait for their results."""
import json
import os
import re
import time
import urllib.error
import urllib.request

REPO = 'ice-juice/MultiZen_i18n'
WORKFLOW = 'xray-product.yml'
CASES = ('KF01-owner-after-seal', 'KF02-worker-native-ready', 'KF03-guardian-before-worker', 'KF04-owner-and-guardian')
CAPACITY_MESSAGE = 'The job was not acquired by Runner of type hosted even after multiple attempts'
MAX_CAPACITY_RETRIES = 3


def need(value, code):
    if not value:
        raise ValueError(code)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, message, headers, new_url):
        return None


def request(method, path, data=None):
    token = os.environ['GH_TOKEN']
    req = urllib.request.Request('https://api.github.com/repos/' + REPO + path,
        headers={'Authorization': 'Bearer ' + token, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json',
                 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'MultiZen-release-prerequisites'},
        data=None if data is None else json.dumps(data).encode(), method=method)
    for attempt in range(4):
        try:
            with urllib.request.build_opener(NoRedirect()).open(req, timeout=45) as response:
                raw = response.read(4 * 1024 * 1024 + 1)
                need(len(raw) <= 4 * 1024 * 1024, 'API_RESPONSE_TOO_LARGE')
                return json.loads(raw) if raw else None
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError) as error:
            status = getattr(error, 'code', None)
            transient = status in (500, 502, 503, 504) or status is None
            if method == 'GET' and transient and attempt < 3:
                time.sleep(2 ** (attempt + 1))
                continue
            # An uncertain POST is recovered by lookup, never replayed. Auth,
            # rate-limit and redirect responses are also never retried here.
            raise ValueError('GITHUB_' + method + '_' + str(status or 'OUTCOME_UNKNOWN')) from None


def find(name, commit):
    matches = []
    for page in range(1, 6):
        data = request('GET', '/actions/workflows/' + WORKFLOW + '/runs?event=workflow_dispatch&per_page=100&page=' + str(page))
        matches.extend(run for run in data['workflow_runs'] if run['head_sha'] == commit and run['display_title'] == name)
        if len(data['workflow_runs']) < 100:
            break
    need(len(matches) <= 1, 'AMBIGUOUS_PREREQUISITE_REQUEST')
    return matches[0] if matches else None


def dispatch(label, inputs):
    commit, ref = os.environ['GITHUB_SHA'], os.environ['GITHUB_REF_NAME']
    name = 'release-' + os.environ['GITHUB_RUN_ID'] + '-' + os.environ['GITHUB_RUN_ATTEMPT'] + '-' + label
    run = find(name, commit)
    if run is None:
        request('POST', '/actions/workflows/' + WORKFLOW + '/dispatches',
                {'ref': ref, 'inputs': {**inputs, 'release_request_id': name}})
        deadline = time.monotonic() + 180
        while run is None and time.monotonic() < deadline:
            time.sleep(10)
            run = find(name, commit)
    need(run is not None, 'DISPATCH_NOT_CONFIRMED_DO_NOT_REPLAY')
    print(json.dumps({'prerequisite': label, 'runId': run['id'], 'url': run['html_url']}), flush=True)
    return str(run['id'])


def validate_run(run, identifier):
    need(str(run.get('id')) == identifier and run.get('head_sha') == os.environ['GITHUB_SHA']
         and run.get('path') == '.github/workflows/' + WORKFLOW and run.get('event') == 'workflow_dispatch',
         'PREREQUISITE_SOURCE_CHANGED')
    need(type(run.get('run_attempt')) is int and run['run_attempt'] > 0, 'PREREQUISITE_ATTEMPT_REQUIRED')
    return run


def read_run(identifier):
    return validate_run(request('GET', '/actions/runs/' + identifier), identifier)


def run_jobs(run):
    result = []
    for page in range(1, 4):
        rows = request('GET', f"/actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs?per_page=100&page={page}")['jobs']
        need(isinstance(rows, list), 'PREREQUISITE_JOBS_REQUIRED')
        for job in rows:
            need(job.get('run_id') == run['id'] and job.get('run_attempt') == run['run_attempt'], 'PREREQUISITE_JOB_ATTEMPT_CHANGED')
        result.extend(rows)
        if len(rows) < 100:
            return result
    raise ValueError('PREREQUISITE_JOB_LIMIT')


def unassigned_capacity_job(job):
    # An empty step list alone also describes a user cancellation. Require the
    # exact hosted-runner diagnostic, no allocated runner, and a Mac job.
    if job.get('status') != 'completed' or job.get('conclusion') not in ('failure', 'cancelled'):
        return False
    if job.get('name') not in ('PRODUCT darwin-x64', 'PRODUCT darwin-arm64') or job.get('steps') != []:
        return False
    runner = job.get('runner_id')
    if not (runner is None or type(runner) is int and runner == 0) or job.get('runner_name') not in ('', None):
        return False
    prefix = 'https://api.github.com/repos/' + REPO
    check_url = job.get('check_run_url', '')
    need(isinstance(check_url, str) and re.fullmatch(re.escape(prefix) + r'/check-runs/[1-9][0-9]*', check_url),
         'PREREQUISITE_CHECK_SOURCE_CHANGED')
    rows = request('GET', check_url[len(prefix):] + '/annotations?per_page=100')
    need(isinstance(rows, list) and len(rows) < 100, 'PREREQUISITE_ANNOTATION_LIMIT')
    return any(isinstance(row.get('message'), str) and row['message'].strip() == CAPACITY_MESSAGE for row in rows)


def capacity_failure(run, cancelled_by_us=False):
    if run.get('conclusion') == 'cancelled' and not cancelled_by_us:
        return False
    found = False
    for job in run_jobs(run):
        if job.get('status') != 'completed' or job.get('conclusion') in ('success', 'skipped'):
            continue
        if unassigned_capacity_job(job):
            found = True
        elif not (cancelled_by_us and job.get('conclusion') == 'cancelled'):
            return False  # Never replay a real test failure or user cancellation.
    return found


def retry_capacity(run):
    identifier, attempt = str(run['id']), run['run_attempt']
    need(attempt <= MAX_CAPACITY_RETRIES, 'PREREQUISITE_CAPACITY_RETRY_LIMIT_' + identifier)
    current = read_run(identifier)
    need(current['run_attempt'] == attempt, 'PREREQUISITE_ATTEMPT_CHANGED')
    need(capacity_failure(current), 'PREREQUISITE_FAILURE_NOT_CAPACITY')
    cancelled_by_us = current['status'] != 'completed'
    if cancelled_by_us:
        # This exact owned run can no longer produce a complete architecture
        # pair. Stop it before retrying ALL jobs, so receipts never mix attempts.
        request('POST', '/actions/runs/' + identifier + '/cancel')
        deadline = time.monotonic() + 120
        while current['status'] != 'completed' and time.monotonic() < deadline:
            time.sleep(5)
            current = read_run(identifier)
            need(current['run_attempt'] == attempt, 'PREREQUISITE_ATTEMPT_CHANGED')
        need(current['status'] == 'completed', 'CAPACITY_CANCEL_NOT_CONFIRMED_DO_NOT_REPLAY')
    need(capacity_failure(current, cancelled_by_us=cancelled_by_us), 'PREREQUISITE_FAILURE_NOT_CAPACITY')
    request('POST', '/actions/runs/' + identifier + '/rerun')
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        time.sleep(5)
        current = read_run(identifier)
        if current['run_attempt'] != attempt:
            need(current['run_attempt'] == attempt + 1, 'PREREQUISITE_ATTEMPT_CHANGED')
            print(json.dumps({'capacityRetry': identifier, 'attempt': current['run_attempt'], 'allJobs': True}), flush=True)
            return
    raise ValueError('CAPACITY_RERUN_NOT_CONFIRMED_DO_NOT_REPLAY')


def wait(ids):
    pending = set(ids)
    deadline = time.monotonic() + 5 * 60 * 60
    while pending:
        need(time.monotonic() < deadline, 'PREREQUISITE_WAIT_TIMEOUT')
        for identifier in list(pending):
            run = read_run(identifier)
            if run['status'] == 'completed' and run['conclusion'] == 'success':
                pending.remove(identifier)
            elif capacity_failure(run):
                retry_capacity(run)
            elif run['status'] == 'completed':
                raise ValueError('PREREQUISITE_FAILED_' + identifier)
        if pending:
            print(json.dumps({'waitingFor': sorted(pending)}), flush=True)
            time.sleep(60)


def main():
    need(os.environ.get('GITHUB_ACTIONS') == 'true' and os.environ.get('GITHUB_REPOSITORY') == REPO,
         'EXACT_REPOSITORY_ACTIONS_REQUIRED')
    need(re.fullmatch(r'v[0-9]+\.[0-9]+\.[0-9]+', os.environ['GITHUB_REF_NAME']), 'STABLE_TAG_REQUIRED')
    normal = dispatch('normal', {'target_scope': 'macos', 'mac_keychain_validation': 'gate'})
    wait([normal])
    faults = []
    # Bound demand to four Mac runners while keeping fixed case ordering in
    # the final receipt; a third and fourth case wait for the first pair.
    for offset in range(0, len(CASES), 2):
        wave = [dispatch(case, {'mac_keychain_validation': 'fault', 'mac_keychain_fault_case': case,
                               'mac_keychain_prerequisite_run_id': normal}) for case in CASES[offset:offset + 2]]
        faults.extend(wave)
        wait(wave)
    with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf-8') as output:
        output.write('prerequisite_run_id=' + normal + '\nfault_run_ids=' + ','.join(faults) + '\n')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(json.dumps({'status': 'BLOCKED_PREREQUISITES', 'reason': str(error) if isinstance(error, ValueError) else type(error).__name__}))
        raise SystemExit(2)
