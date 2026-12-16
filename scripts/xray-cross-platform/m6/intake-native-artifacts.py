"""Download native bundles with independently authenticated producer attempts."""
import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

REPOSITORY = 'ice-juice/MultiZen_i18n'
TARGETS = ('win32-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64')
MAX_ARCHIVE = 1024 * 1024 * 1024
MAX_EXPANDED = 2 * MAX_ARCHIVE
MAX_API = 2 * 1024 * 1024


def need(value, code):
    if not value:
        raise ValueError(code)


def digest(path):
    result = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            result.update(block)
    return result.hexdigest()


def select_artifacts(artifacts, run_id, attempt, commit, targets=TARGETS, attempts=None):
    selected = {}
    need(targets and len(targets) == len(set(targets)) and set(targets) <= set(TARGETS), 'VALID_TARGETS_REQUIRED')
    for target in targets:
        source_attempt = attempts[target] if attempts is not None else attempt
        need(type(source_attempt) is int and 0 < source_attempt <= attempt, 'INVALID_PRODUCER_ATTEMPT')
        name = f'xray-native-release-{target}-{source_attempt}'
        matches = [row for row in artifacts if row.get('name') == name]
        need(len(matches) == 1, 'ONE_CURRENT_ATTEMPT_ARTIFACT_REQUIRED:' + target)
        row = matches[0]
        need(type(row.get('id')) is int and row['id'] > 0 and row.get('expired') is False, 'AVAILABLE_EXACT_ARTIFACT_REQUIRED')
        need(type(row.get('size_in_bytes')) is int and 0 < row['size_in_bytes'] <= MAX_ARCHIVE, 'ARTIFACT_SIZE_LIMIT')
        need(re.fullmatch(r'sha256:[0-9a-f]{64}', row.get('digest', '')), 'AUTHENTICATED_ARTIFACT_DIGEST_REQUIRED')
        need(row.get('workflow_run', {}).get('id') == run_id and row['workflow_run'].get('head_sha') == commit, 'ARTIFACT_RUN_SOURCE_MISMATCH')
        selected[target] = row
    need(len({value['id'] for value in selected.values()}) == len(targets), 'UNIQUE_ARTIFACT_IDS_REQUIRED')
    return selected


def producer_attempts(artifacts, targets, attempt):
    """A partial GitHub re-run only creates new artifacts for re-executed jobs.

    Never fall back past a newer failed/expired producer or outside this run.
    Validate the chosen job and its raw receipt separately, including on resume.
    """
    result = {}
    for target in targets:
        pattern = re.compile(r'xray-native-release-' + re.escape(target) + r'-([1-9][0-9]*)')
        versions = [int(match[1]) for row in artifacts
                    if (match := pattern.fullmatch(row.get('name', ''))) and int(match[1]) <= attempt]
        need(versions, 'NO_NATIVE_ARTIFACT:' + target)
        result[target] = max(versions)
    return result


def verify_partial_rerun(attempts, run_id, attempt, read_jobs):
    """An absent artifact may mean a failed job, not an untouched platform."""
    oldest = min(attempts.values())
    need(attempt - oldest <= 50, 'ATTEMPT_HISTORY_LIMIT')
    originals = {}
    if oldest == attempt:
        return
    for number in range(oldest, attempt + 1):
        page = read_jobs(number)
        jobs = page['jobs']
        need(0 < len(jobs) == page['total_count'] <= 100, 'INCOMPLETE_RERUN_JOB_HISTORY')
        for job in jobs:
            need(job['run_id'] == run_id and job['run_attempt'] == number, 'RERUN_JOB_IDENTITY_CHANGED')
            for target, producer in attempts.items():
                label = 'M5 UNPACKED + APPIMAGE ' if target.startswith('linux-') else 'PRODUCT '
                if not job['name'].endswith(' / ' + label + target):
                    continue
                if number == producer:
                    originals[target] = job
                if number > producer:
                    # GitHub may include a copy of an unchanged successful job
                    # under a different check-run ID in the new attempt.
                    original = originals.get(target, {})
                    same = all(job.get(k) and job[k] == original.get(k)
                               for k in ('name', 'head_sha', 'started_at', 'completed_at', 'steps'))
                    need(same and original.get('conclusion') == job.get('conclusion') == 'success',
                         'NEWER_PRODUCER_WITHOUT_ARTIFACT:' + target)


def validate_producer(run, job, original, run_id, attempt, commit, target, tag):
    need(run.get('id') == run_id and run.get('run_attempt') == attempt
         and run.get('head_sha') == commit and run.get('head_branch') == tag
         and run.get('status') in ('completed', 'in_progress', 'queued')
         and run.get('path') == '.github/workflows/release.yml'
         and run.get('event') in ('push', 'workflow_dispatch')
         and run.get('repository', {}).get('full_name') == REPOSITORY
         and run.get('head_repository', {}).get('full_name') == REPOSITORY,
         'UNTRUSTED_NATIVE_RUN:' + target)
    label = 'M5 UNPACKED + APPIMAGE ' if target.startswith('linux-') else 'PRODUCT '
    need(job.get('id') == original['run']['jobId'] and job.get('run_id') == run_id
         and job.get('run_attempt') == attempt and job.get('head_sha') == commit
         and job.get('name') == original['run']['job'] and job['name'].endswith(' / ' + label + target)
         and job.get('status') == 'completed' and job.get('conclusion') == 'success'
         and original.get('platformKey') == target and original.get('status') == 'PASS_NATIVE_RELEASE_RECEIPT'
         and original.get('candidate', {}).get('sourceCommit') == commit
         and original['run']['id'] == str(run_id) and original['run']['attempt'] == str(attempt),
         'NATIVE_PRODUCER_NOT_SUCCESSFUL:' + target)
    if not target.startswith('linux-'):
        gates = [s for s in job.get('steps', []) if s.get('name') ==
                 'Enforce the complete receipt when invoked for a release candidate']
        need(len(gates) == 1 and gates[0].get('conclusion') == 'success',
             'MISSING_NATIVE_RELEASE_GATE:' + target)


def read_with_retry(operation):
    for retry in range(4):
        try:
            return operation()
        except (urllib.error.URLError, TimeoutError, ConnectionError, http.client.IncompleteRead) as exc:
            if retry == 3 or getattr(exc, 'code', None) not in (None, 500, 502, 503, 504):
                raise
            time.sleep(2 ** (retry + 1))


def extract_verified(archive, output, expected_sha256):
    need(digest(archive) == expected_sha256, 'DOWNLOADED_ARTIFACT_DIGEST_MISMATCH')
    output = Path(output).absolute()
    need(not output.exists() and output.parent.resolve(strict=True) == output.parent, 'NEW_OWNED_EXTRACTION_REQUIRED')
    with zipfile.ZipFile(archive) as bundle:
        entries = bundle.infolist()
        need(0 < len(entries) <= 1000 and sum(row.file_size for row in entries) <= MAX_EXPANDED, 'BOUNDED_NATIVE_BUNDLE_REQUIRED')
        seen = set()
        for entry in entries:
            name = entry.filename
            path = PurePosixPath(name)
            need(entry.orig_filename == name and name and not path.is_absolute() and '\\' not in name and ':' not in name and '\x00' not in name
                 and all(part not in ('', '.', '..') for part in name.rstrip('/').split('/')), 'UNSAFE_BUNDLE_ENTRY')
            need(name.casefold() not in seen, 'DUPLICATE_BUNDLE_ENTRY')
            seen.add(name.casefold())
            need(not stat.S_ISLNK(entry.external_attr >> 16) and not entry.flag_bits & 1, 'BUNDLE_LINK_OR_ENCRYPTION_REFUSED')
            need(stat.S_IFMT(entry.external_attr >> 16) in (0, stat.S_IFREG, stat.S_IFDIR), 'BUNDLE_SPECIAL_ENTRY_REFUSED')
        need('receipt.json' in seen, 'NATIVE_RECEIPT_MISSING')
        output.mkdir()
        written = 0
        for entry in entries:
            target = output.joinpath(*PurePosixPath(entry.filename).parts)
            if entry.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            need(target.parent.resolve(strict=True).is_relative_to(output), 'EXTRACTION_PARENT_ESCAPED')
            copied = 0
            with bundle.open(entry) as incoming, target.open('xb') as outgoing:
                for block in iter(lambda: incoming.read(1024 * 1024), b''):
                    copied += len(block)
                    written += len(block)
                    need(copied <= entry.file_size and written <= MAX_EXPANDED, 'EXPANDED_BYTES_EXCEED_MANIFEST')
                    outgoing.write(block)
            need(copied == entry.file_size, 'TRUNCATED_BUNDLE_ENTRY')
    return {'files': len(entries), 'expandedBytes': written, 'archiveSha256': expected_sha256}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, message, headers, new_url):
        return None


def download_url(value):
    parsed = urllib.parse.urlsplit(value)
    # GitHub's authenticated redirect supplies a short-lived artifact-storage URL.
    # It never receives the repository API token and is never retained in logs.
    need(parsed.scheme == 'https' and parsed.hostname and parsed.port in (None, 443)
         and not parsed.username and not parsed.password
         and (parsed.hostname.endswith('.blob.core.windows.net') or parsed.hostname.endswith('.githubusercontent.com')),
         'UNEXPECTED_ARTIFACT_STORAGE_ORIGIN')
    return value


def main(output, environment, targets=TARGETS):
    need(environment.get('GITHUB_ACTIONS') == 'true' and environment.get('GITHUB_REPOSITORY') == REPOSITORY
         and environment.get('GITHUB_API_URL') == 'https://api.github.com', 'EXACT_ACTIONS_REPOSITORY_REQUIRED')
    commit = environment.get('GITHUB_SHA', '')
    need(re.fullmatch('[0-9a-f]{64}', commit), 'EXACT_SHA256_COMMIT_REQUIRED')
    run_id = int(environment.get('MULTIZEN_SOURCE_RUN_ID') or environment['GITHUB_RUN_ID'])
    attempt = int(environment.get('MULTIZEN_SOURCE_RUN_ATTEMPT') or environment['GITHUB_RUN_ATTEMPT'])
    need(run_id > 0 and attempt > 0, 'EXACT_RUN_ATTEMPT_REQUIRED')
    token = environment.get('GH_TOKEN')
    need(token and '\n' not in token and '\r' not in token, 'ACTIONS_READ_TOKEN_REQUIRED')
    output = Path(output).absolute()
    need(not output.exists(), 'NEW_INTAKE_DIRECTORY_REQUIRED')
    output.parent.mkdir(parents=True, exist_ok=True)
    need(output.parent.resolve() == output.parent, 'INTAKE_PARENT_REDIRECTED')
    output.mkdir()
    raw = output / 'api'
    raw.mkdir()
    bundles = output / 'targets'
    bundles.mkdir()
    opener = urllib.request.build_opener(NoRedirect())
    prefix = '/repos/' + REPOSITORY + '/actions'

    def api_request(path):
        return urllib.request.Request('https://api.github.com' + path, headers={'Authorization': 'Bearer ' + token,
            'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'MultiZen-native-intake'})

    def api_bytes(path):
        with opener.open(api_request(path), timeout=30) as response:
            need(response.status == 200, 'ARTIFACT_LIST_API_FAILED')
            data = response.read(MAX_API + 1)
        need(len(data) <= MAX_API, 'BOUNDED_API_RESPONSE_REQUIRED')
        return data

    if environment.get('MULTIZEN_SOURCE_RUN_ID'):
        run_raw = read_with_retry(lambda: api_bytes(f'{prefix}/runs/{run_id}/attempts/{attempt}'))
        need(len(run_raw) <= MAX_API, 'BOUNDED_SOURCE_RUN_REQUIRED')
        original = json.loads(run_raw)
        need(original.get('id') == run_id and original.get('run_attempt') == attempt
             and original.get('head_sha') == commit and original.get('status') == 'completed'
             and original.get('path') == '.github/workflows/release.yml'
             and original.get('repository', {}).get('full_name') == REPOSITORY, 'EXACT_COMPLETED_RELEASE_SOURCE_RUN_REQUIRED')
        (raw / 'source-run.json').write_bytes(run_raw)
    artifacts, total = [], None
    for page in range(1, 6):
        path = f'{prefix}/runs/{run_id}/artifacts?per_page=100&page={page}'
        content = read_with_retry(lambda: api_bytes(path))
        need(len(content) <= MAX_API, 'BOUNDED_ARTIFACT_LIST_REQUIRED')
        (raw / f'artifacts-page-{page}.json').write_bytes(content)
        value = json.loads(content)
        need(type(value.get('total_count')) is int and 0 < value['total_count'] <= 500, 'ARTIFACT_COUNT_LIMIT')
        need(total is None or total == value['total_count'], 'ARTIFACT_LIST_CHANGED')
        total = value['total_count']
        artifacts.extend(value['artifacts'])
        if len(artifacts) >= total:
            break
    need(len(artifacts) == total and len({row['id'] for row in artifacts}) == total, 'COMPLETE_ARTIFACT_LIST_REQUIRED')
    attempts = producer_attempts(artifacts, targets, attempt)
    def jobs(number):
        path = f'{prefix}/runs/{run_id}/attempts/{number}/jobs?per_page=100'
        data = read_with_retry(lambda: api_bytes(path))
        (raw / f'jobs-{number}.json').write_bytes(data)
        return json.loads(data)
    verify_partial_rerun(attempts, run_id, attempt, jobs)
    selected = select_artifacts(artifacts, run_id, attempt, commit, targets, attempts)
    receipt = {'schemaVersion': 1, 'kind': 'XRAY_AUTHENTICATED_NATIVE_ARTIFACT_INTAKE', 'sourceCommit': commit,
               'runId': run_id, 'runAttempt': attempt, 'status': 'INCOMPLETE', 'targets': {}, 'productAcceptanceGranted': False}
    receipt_path = output / 'intake.json'
    receipt_path.write_text(json.dumps(receipt, indent=2) + '\n', encoding='utf-8')
    def download(artifact, archive):
        try:
            response = opener.open(api_request(prefix + '/artifacts/' + str(artifact['id']) + '/zip'), timeout=30)
        except urllib.error.HTTPError as error:
            need(error.code == 302 and error.headers.get('Location'), 'AUTHENTICATED_DOWNLOAD_REDIRECT_REQUIRED')
            location = download_url(error.headers['Location'])
            # No Authorization header crosses the API origin.
            response = opener.open(urllib.request.Request(location), timeout=60)
        count = 0
        with response, archive.open('wb') as stream:
            need(response.status == 200, 'ARTIFACT_DOWNLOAD_FAILED')
            for block in iter(lambda: response.read(1024 * 1024), b''):
                count += len(block)
                need(count <= MAX_ARCHIVE, 'ARTIFACT_DOWNLOAD_SIZE_LIMIT')
                stream.write(block)
        if count < artifact['size_in_bytes']:
            raise http.client.IncompleteRead(b'', artifact['size_in_bytes'] - count)
        need(count == artifact['size_in_bytes'], 'ARTIFACT_API_SIZE_MISMATCH')
        return count

    for target, artifact in selected.items():
        archive = output / (target + '.zip')
        count = read_with_retry(lambda: download(artifact, archive))
        extracted = extract_verified(archive, bundles / target, artifact['digest'].split(':', 1)[1])
        original = json.loads((bundles / target / 'receipt.json').read_bytes())
        producer = attempts[target]
        job_id = original['run']['jobId']
        need(type(job_id) is int and job_id > 0, 'INVALID_PRODUCER_JOB_ID')
        run_data = read_with_retry(lambda: api_bytes(f'{prefix}/runs/{run_id}/attempts/{producer}'))
        job_data = read_with_retry(lambda: api_bytes(f'{prefix}/jobs/{job_id}'))
        validate_producer(json.loads(run_data), json.loads(job_data), original, run_id,
                          producer, commit, target, environment['GITHUB_REF_NAME'])
        (raw / (target + '-run.json')).write_bytes(run_data)
        (raw / (target + '-job.json')).write_bytes(job_data)
        receipt['targets'][target] = {'artifactId': artifact['id'], 'name': artifact['name'], 'apiDigest': artifact['digest'],
            'producerAttempt': producer, 'jobId': job_id,
            'downloadedBytes': count, 'bundle': 'targets/' + target, **extracted}
        receipt_path.write_text(json.dumps(receipt, indent=2) + '\n', encoding='utf-8')
    receipt['status'] = 'PASS_AUTHENTICATED_ARTIFACT_INTAKE'
    receipt_path.write_text(json.dumps(receipt, indent=2) + '\n', encoding='utf-8')
    return receipt


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--targets', default=','.join(TARGETS))
    args = parser.parse_args()
    try:
        result = main(args.output, os.environ, tuple(args.targets.split(',')))
        print(json.dumps({'status': result['status'], 'targets': len(result['targets']), 'productAcceptanceGranted': False}))
    except Exception as error:
        # Network exceptions can contain signed download URLs; never print them.
        message = str(error) if isinstance(error, ValueError) and re.fullmatch('[A-Za-z0-9_:-]+', str(error)) else type(error).__name__
        print(json.dumps({'status': 'FAIL_AUTHENTICATED_ARTIFACT_INTAKE', 'reasonCode': message}))
        raise SystemExit(2)
