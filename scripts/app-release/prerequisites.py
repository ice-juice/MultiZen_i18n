"""Dispatch exact-source native prerequisites once, then wait for their results."""
import json
import os
import re
import time
import urllib.error
import urllib.request

REPO = 'ice-juice/MultiZen_i18n'
CASES = ('KF01-owner-after-seal', 'KF02-worker-native-ready', 'KF03-guardian-before-worker', 'KF04-owner-and-guardian')
CAPACITY_MESSAGE = 'The job was not acquired by Runner of type hosted even after multiple attempts'
MAX_CAPACITY_RETRIES = 3


def workflow():
    return 'release-fault.yml' if os.environ.get('M6_SINGLE_BUILD') == 'true' else 'xray-product.yml'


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
        data = request('GET', '/actions/workflows/' + workflow() + '/runs?event=workflow_dispatch&per_page=100&page=' + str(page))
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
        request('POST', '/actions/workflows/' + workflow() + '/dispatches',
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
         and run.get('path') == '.github/workflows/' + workflow() and run.get('event') == 'workflow_dispatch',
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


def unassigned_capacity_job(job, mac_job_name=None):
    # An empty step list alone also describes a user cancellation. Require the
    # exact hosted-runner diagnostic, no allocated runner, and a Mac job.
    if job.get('status') != 'completed' or job.get('conclusion') not in ('failure', 'cancelled'):
        return False
    allowed = (mac_job_name,) if mac_job_name else ('PRODUCT darwin-x64', 'PRODUCT darwin-arm64')
    if job.get('name') not in allowed or job.get('steps') != []:
        return False
    runner = job.get('runner_id')
    if not (runner is None or type(runner) is int and runner == 0) or job.get('runner_name') not in ('', None):
        return False
    return annotated(job, CAPACITY_MESSAGE)


def annotated(job, message):
    prefix = 'https://api.github.com/repos/' + REPO
    check_url = job.get('check_run_url', '')
    need(isinstance(check_url, str) and re.fullmatch(re.escape(prefix) + r'/check-runs/[1-9][0-9]*', check_url),
         'PREREQUISITE_CHECK_SOURCE_CHANGED')
    rows = request('GET', check_url[len(prefix):] + '/annotations?per_page=100')
    need(isinstance(rows, list) and len(rows) < 100, 'PREREQUISITE_ANNOTATION_LIMIT')
    return any(isinstance(row.get('message'), str) and row['message'].strip() == message for row in rows)


def capacity_failure(run, cancelled_by_us=False):
    if run.get('conclusion') == 'cancelled' and not cancelled_by_us:
        return False
    found = False
    for job in run_jobs(run):
        if job.get('status') != 'completed' or job.get('conclusion') in ('success', 'skipped'):
            continue
        if unassigned_capacity_job(job):
            found = True
        elif (run.get('path') == '.github/workflows/release-fault.yml' and run.get('status') == 'completed'
              and job.get('conclusion') == 'failure' and job.get('name') in ('PRODUCT darwin-arm64', 'PRODUCT darwin-x64')
              and annotated(job, 'HOST_KEYCHAIN_REPLACED_BEFORE_INJECTION')):
            # Always use fresh hosted machines. The failed lease and its
            # original diagnostics cannot satisfy the new attempt.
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
    shared = os.environ.get('M6_SINGLE_BUILD') == 'true'
    if shared:
        normal = os.environ['GITHUB_RUN_ID']
        wait_for_inputs(normal, os.environ['GITHUB_RUN_ATTEMPT'])
    else:
        normal = dispatch('normal', {'target_scope': 'macos', 'mac_keychain_validation': 'gate'})
        wait([normal])
    faults = []
    # Bound demand to four Mac runners while keeping fixed case ordering in
    # the final receipt; a third and fourth case wait for the first pair.
    for offset in range(0, len(CASES), 2):
        wave = []
        for case in CASES[offset:offset + 2]:
            inputs = ({'producer': normal, 'attempt': os.environ['GITHUB_RUN_ATTEMPT'], 'case_id': case} if shared else
                      {'mac_keychain_validation': 'fault', 'mac_keychain_fault_case': case,
                       'mac_keychain_prerequisite_run_id': normal})
            wave.append(dispatch(case, inputs))
        faults.extend(wave)
        wait(wave)
    with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf-8') as output:
        output.write('prerequisite_run_id=' + normal + '\nfault_run_ids=' + ','.join(faults) + '\n')


def available_inputs(identifier):
    data = request('GET', f'/actions/runs/{identifier}/artifacts?per_page=100')
    need(data['total_count'] == len(data['artifacts']), 'INCOMPLETE_INPUT_LIST')
    return {row['name'] for row in data['artifacts'] if not row['expired']
            and row['workflow_run']['id'] == int(identifier)
            and row['workflow_run']['head_sha'] == os.environ['GITHUB_SHA']}


def input_names(attempt, full):
    prefixes = ('xray-m6-keychain-k2a', 'mac-inputs') if full else ('xray-m6-keychain-k2a',)
    return {f'{prefix}-{target}-{attempt}' for target in ('darwin-arm64', 'darwin-x64') for prefix in prefixes}


def wait_for_inputs(identifier, attempt, full=True):
    """Only dispatch checks after both producers have sealed their original apps."""
    expected = input_names(attempt, full)
    run = {'id': int(identifier), 'run_attempt': int(attempt)}
    deadline = time.monotonic() + 150 * 60
    while time.monotonic() < deadline:
        jobs = run_jobs(run)
        macs = [job for job in jobs if job['name'].endswith((' / PRODUCT darwin-x64', ' / PRODUCT darwin-arm64'))]
        need(not any(job['status'] == 'completed' and job['conclusion'] != 'success' for job in macs),
             'MAC_PRODUCER_STOPPED')
        names = available_inputs(identifier)
        if expected <= names:
            return
        print(json.dumps({'waitingForInputs': sorted(expected - names)}), flush=True)
        time.sleep(30)
    raise ValueError('MAC_INPUTS_TIMEOUT')


def normal_attempt(parent, attempt, full):
    """Reuse a completed pair after a downstream job failed in only one architecture."""
    if attempt == '1':
        return attempt
    jobs = run_jobs({'id': int(parent), 'run_attempt': int(attempt)})
    if full:
        if any(job['name'] == 'prerequisites' for job in jobs):
            return attempt
    elif sum(job['name'].endswith((' / PRODUCT darwin-x64', ' / PRODUCT darwin-arm64')) for job in jobs) == 2:
        return attempt
    names = available_inputs(parent)
    for number in range(int(attempt) - 1, 0, -1):
        if not input_names(number, False) <= names:
            continue
        if full:
            prior = run_jobs({'id': int(parent), 'run_attempt': number})
            if not any(job['name'] == 'prerequisites' and job['conclusion'] == 'success' for job in prior):
                continue
        return str(number)
    raise ValueError('NO_COMPLETE_NORMAL_PAIR_RERUN_BOTH_MACS')


def await_faults():
    """Read only the four child runs dispatched for this exact tag and attempt."""
    need(os.environ.get('M6_SINGLE_BUILD') == 'true' and os.environ.get('RELEASE_SUITE') in ('standard','full'),
         'UNKNOWN_NATIVE_SUITE')
    parent, current = os.environ['GITHUB_RUN_ID'], os.environ['GITHUB_RUN_ATTEMPT']
    full = os.environ['RELEASE_SUITE'] == 'full'
    attempt = normal_attempt(parent, current, full)
    with open(os.environ['GITHUB_ENV'], 'a', encoding='utf-8') as output:
        output.write('M6_NORMAL_ATTEMPT=' + attempt + '\n')
    if not full:
        if current == attempt:
            wait_for_inputs(parent, attempt, full=False)
        return
    prefix = f'release-{parent}-{attempt}-'
    deadline = time.monotonic() + 190 * 60
    while time.monotonic() < deadline:
        runs = request('GET', '/actions/workflows/release-fault.yml/runs?event=workflow_dispatch&per_page=100')['workflow_runs']
        selected = {}
        for run in runs:
            label = run['display_title']
            if not label.startswith(prefix) or label[len(prefix):] not in CASES:
                continue
            case = label[len(prefix):]
            need(case not in selected and run['head_branch'] == os.environ['GITHUB_REF_NAME'],
                 'AMBIGUOUS_FROZEN_CASE')
            selected[case] = validate_run(run, str(run['id']))
        if len(selected) == len(CASES) and all(row.get('conclusion') == 'success' and row['status'] == 'completed'
                                               for row in selected.values()):
            ids = ','.join(str(selected[case]['id']) for case in CASES)
            with open(os.environ['GITHUB_ENV'], 'a', encoding='utf-8') as output:
                output.write('M6_KEYCHAIN_FAULT_RUN_IDS=' + ids + '\n')
            return
        jobs = run_jobs({'id': int(parent), 'run_attempt': int(attempt)})
        coordinator = [job for job in jobs if job['name'] == 'prerequisites']
        need(len(coordinator) == 1 and coordinator[0]['status'] != 'completed', 'FAULT_COORDINATOR_STOPPED_OR_CASES_MISSING')
        time.sleep(45)
    raise ValueError('FROZEN_FAULTS_TIMEOUT')


if __name__ == '__main__':
    try:
        import sys
        if sys.argv[1:] == ['await-faults']:
            await_faults()
        else:
            need(len(sys.argv) == 1, 'UNKNOWN_PREREQUISITE_OPERATION')
            main()
    except Exception as error:
        print(json.dumps({'status': 'BLOCKED_PREREQUISITES', 'reason': str(error) if isinstance(error, ValueError) else type(error).__name__}))
        raise SystemExit(2)
