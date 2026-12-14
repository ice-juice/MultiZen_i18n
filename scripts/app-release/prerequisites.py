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
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=45) as response:
            raw = response.read(4 * 1024 * 1024 + 1)
            need(len(raw) <= 4 * 1024 * 1024, 'API_RESPONSE_TOO_LARGE')
            return json.loads(raw) if raw else None
    except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError) as error:
        # An uncertain POST must be recovered by finding its request name, never replayed.
        raise ValueError('GITHUB_' + method + '_' + str(getattr(error, 'code', 'OUTCOME_UNKNOWN'))) from None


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


def wait(ids):
    pending = set(ids)
    deadline = time.monotonic() + 5 * 60 * 60
    while pending:
        need(time.monotonic() < deadline, 'PREREQUISITE_WAIT_TIMEOUT')
        for identifier in list(pending):
            run = request('GET', '/actions/runs/' + identifier)
            need(run['head_sha'] == os.environ['GITHUB_SHA'] and run['path'] == '.github/workflows/' + WORKFLOW,
                 'PREREQUISITE_SOURCE_CHANGED')
            if run['status'] == 'completed':
                need(run['conclusion'] == 'success', 'PREREQUISITE_FAILED_' + identifier)
                pending.remove(identifier)
        if pending:
            print(json.dumps({'waitingFor': sorted(pending)}), flush=True)
            time.sleep(60)


def main():
    need(os.environ.get('GITHUB_ACTIONS') == 'true' and os.environ.get('GITHUB_REPOSITORY') == REPO,
         'EXACT_REPOSITORY_ACTIONS_REQUIRED')
    need(re.fullmatch(r'v[0-9]+\.[0-9]+\.[0-9]+', os.environ['GITHUB_REF_NAME']), 'STABLE_TAG_REQUIRED')
    normal = dispatch('normal', {'target_scope': 'macos', 'mac_keychain_validation': 'gate'})
    wait([normal])
    faults = [dispatch(case, {'mac_keychain_validation': 'fault', 'mac_keychain_fault_case': case,
                             'mac_keychain_prerequisite_run_id': normal}) for case in CASES]
    wait(faults)
    with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf-8') as output:
        output.write('prerequisite_run_id=' + normal + '\nfault_run_ids=' + ','.join(faults) + '\n')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(json.dumps({'status': 'BLOCKED_PREREQUISITES', 'reason': str(error) if isinstance(error, ValueError) else type(error).__name__}))
        raise SystemExit(2)
