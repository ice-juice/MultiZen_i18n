"""Download this run's five native bundles, verify API digests, and extract safely."""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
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


def select_artifacts(artifacts, run_id, attempt, commit, targets=TARGETS):
    selected = {}
    need(targets and len(targets) == len(set(targets)) and set(targets) <= set(TARGETS), 'VALID_TARGETS_REQUIRED')
    for target in targets:
        name = f'xray-native-release-{target}-{attempt}'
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

    if environment.get('MULTIZEN_SOURCE_RUN_ID'):
        with opener.open(api_request(f'{prefix}/runs/{run_id}/attempts/{attempt}'), timeout=30) as response:
            run_raw = response.read(MAX_API + 1)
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
        with opener.open(api_request(path), timeout=30) as response:
            need(response.status == 200, 'ARTIFACT_LIST_API_FAILED')
            content = response.read(MAX_API + 1)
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
    selected = select_artifacts(artifacts, run_id, attempt, commit, targets)
    receipt = {'schemaVersion': 1, 'kind': 'XRAY_AUTHENTICATED_NATIVE_ARTIFACT_INTAKE', 'sourceCommit': commit,
               'runId': run_id, 'runAttempt': attempt, 'status': 'INCOMPLETE', 'targets': {}, 'productAcceptanceGranted': False}
    receipt_path = output / 'intake.json'
    receipt_path.write_text(json.dumps(receipt, indent=2) + '\n', encoding='utf-8')
    for target, artifact in selected.items():
        try:
            response = opener.open(api_request(prefix + '/artifacts/' + str(artifact['id']) + '/zip'), timeout=30)
        except urllib.error.HTTPError as error:
            need(error.code == 302 and error.headers.get('Location'), 'AUTHENTICATED_DOWNLOAD_REDIRECT_REQUIRED')
            location = download_url(error.headers['Location'])
            # No Authorization header crosses the API origin.
            response = opener.open(urllib.request.Request(location), timeout=60)
        archive = output / (target + '.zip')
        count = 0
        with response, archive.open('xb') as stream:
            need(response.status == 200, 'ARTIFACT_DOWNLOAD_FAILED')
            for block in iter(lambda: response.read(1024 * 1024), b''):
                count += len(block)
                need(count <= MAX_ARCHIVE, 'ARTIFACT_DOWNLOAD_SIZE_LIMIT')
                stream.write(block)
        need(count == artifact['size_in_bytes'], 'ARTIFACT_API_SIZE_MISMATCH')
        extracted = extract_verified(archive, bundles / target, artifact['digest'].split(':', 1)[1])
        receipt['targets'][target] = {'artifactId': artifact['id'], 'name': artifact['name'], 'apiDigest': artifact['digest'],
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
