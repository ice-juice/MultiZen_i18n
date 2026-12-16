"""Strict GitHub release transport. No tag writes, deletes, clobber, or retrying POST."""
import hashlib
import json
from pathlib import Path
import re
import time
import http.client
import urllib.error
import urllib.parse
import urllib.request

from metadata import A, canonical, hashes, identity, need

REPOSITORY = 'ice-juice/MultiZen_i18n'
PREFIX = '/repos/' + REPOSITORY
MAX_API = 4 * 1024 * 1024


class ApiError(ValueError):
    def __init__(self, status=None, operation='READ'):
        self.status = status
        super().__init__('GITHUB_' + operation + ('_HTTP_' + str(status) if status else '_OUTCOME_UNKNOWN'))


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, message, headers, new_url): return None


class GitHub:
    def __init__(self, token, opener=None):
        need(token and '\r' not in token and '\n' not in token, 'GITHUB_TOKEN_REQUIRED')
        self.token = token; self.opener = opener or urllib.request.build_opener(NoRedirect())

    def headers(self):
        return {'Authorization': 'Bearer ' + self.token, 'Accept': 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'MultiZen-accepted-release-publisher'}

    def request(self, method, path, body=None, stream=None, size=None, upload=False):
        for retry in range(4):
            try:
                return self._request(method, path, body, stream, size, upload)
            except ApiError as error:
                if method != 'GET' or error.status not in (None, 500, 502, 503, 504) or retry == 3:
                    raise
                time.sleep(2 ** (retry + 1))

    def _request(self, method, path, body, stream, size, upload):
        need(path.startswith(PREFIX + '/') or path == PREFIX, 'EXACT_REPOSITORY_API_REQUIRED')
        headers = self.headers(); data = canonical(body) if body is not None else stream
        if data is not None:
            headers['Content-Type'] = 'application/octet-stream' if upload else 'application/json'
            headers['Content-Length'] = str(size if stream is not None else len(data))
        url = ('https://uploads.github.com' if upload else 'https://api.github.com') + path
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        operation = 'READ' if method == 'GET' else 'WRITE'
        try:
            with self.opener.open(request, timeout=180 if upload else 30) as response:
                need(response.status in ((200,) if method in ('GET', 'PATCH') else (201,)), 'UNEXPECTED_GITHUB_SUCCESS_STATUS')
                raw = response.read(MAX_API + 1); need(len(raw) <= MAX_API, 'BOUNDED_GITHUB_RESPONSE_REQUIRED')
                return json.loads(raw, object_pairs_hook=A.json_object)
        except urllib.error.HTTPError as error: raise ApiError(error.code, operation) from None
        except (urllib.error.URLError, TimeoutError, OSError, http.client.IncompleteRead): raise ApiError(None, operation) from None

    def repository(self):
        value = self.request('GET', PREFIX)
        # Installation tokens (including GITHUB_TOKEN) may omit user-level
        # permissions or return all false even with Contents: write. The push
        # field describes a user role, not this token's scope. Check identity
        # here; GitHub authorizes each explicitly requested release mutation.
        # A 401/403 remains fatal and writes are never retried automatically.
        need(isinstance(value, dict) and value.get('full_name') == REPOSITORY,
             'AUTHENTICATED_REPOSITORY_IDENTITY_REQUIRED')
        return value

    def verify_ref(self, tag, expected):
        need(re.fullmatch(r'v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)', tag), 'EXACT_STABLE_TAG_REQUIRED')
        value = self.request('GET', PREFIX + '/git/ref/tags/' + tag)
        need(value.get('ref') == 'refs/tags/' + tag, 'EXACT_REMOTE_TAG_REQUIRED')
        obj = value['object']; seen = set()
        for _ in range(8):
            need(re.fullmatch('[a-f0-9]{40}|[a-f0-9]{64}', obj.get('sha', '')) and obj['sha'] not in seen, 'TAG_OBJECT_INVALID')
            seen.add(obj['sha'])
            if obj['type'] == 'commit':
                need(obj['sha'] == expected, 'REMOTE_TAG_CANDIDATE_MISMATCH'); return
            need(obj['type'] == 'tag', 'TAG_MUST_RESOLVE_TO_COMMIT')
            value = self.request('GET', PREFIX + '/git/tags/' + obj['sha']); need(value.get('sha') == obj['sha'], 'ANNOTATED_TAG_OBJECT_MISMATCH')
            obj = value['object']
        raise ValueError('ANNOTATED_TAG_DEPTH_LIMIT')

    def find_release(self, tag):
        # A draft may be omitted by the tag endpoint. Listing is authenticated;
        # only a real 404 reaches this path, never permissions/network failures.
        try: found = self.request('GET', PREFIX + '/releases/tags/' + tag)
        except ApiError as error:
            if error.status != 404: raise
            found = None
        matches = []
        for page in range(1, 21):
            rows = self.request('GET', PREFIX + f'/releases?per_page=100&page={page}')
            need(isinstance(rows, list), 'RELEASE_LIST_REQUIRED')
            matches.extend(row for row in rows if row.get('tag_name') == tag)
            if len(rows) < 100: break
        else: raise ValueError('RELEASE_LIST_BOUND_EXCEEDED')
        need(len(matches) <= 1, 'AMBIGUOUS_RELEASE_TAG')
        if found is not None:
            need(len(matches) == 1 and matches[0]['id'] == found['id'], 'RELEASE_CHANGED_DURING_LOOKUP')
        return matches[0] if matches else None

    def assets(self, release_id):
        rows = []
        for page in range(1, 4):
            chunk = self.request('GET', PREFIX + f'/releases/{release_id}/assets?per_page=100&page={page}')
            need(isinstance(chunk, list), 'ASSET_LIST_REQUIRED'); rows.extend(chunk)
            if len(chunk) < 100: return rows
        raise ValueError('ASSET_LIST_BOUND_EXCEEDED')

    def release_by_id(self, release_id):
        need(type(release_id) is int and release_id > 0, 'RELEASE_ID_REQUIRED')
        return self.request('GET', PREFIX + f'/releases/{release_id}')

    def create(self, plan):
        return self.request('POST', PREFIX + '/releases', {'tag_name': plan['tag'], 'target_commitish': plan['sourceCommit'],
            'name': plan['version'], 'body': release_body(plan), 'draft': True, 'prerelease': False, 'make_latest': 'false'})

    def upload(self, release_id, row, path):
        before = path.stat(); need(hashes(path) == {key: row[key] for key in ('bytes', 'sha256', 'sha512')}, 'UPLOAD_INPUT_CHANGED')
        with path.open('rb') as stream:
            result = self.request('POST', PREFIX + f'/releases/{release_id}/assets?name=' + urllib.parse.quote(row['name'], safe=''),
                                  stream=stream, size=row['bytes'], upload=True)
        need(identity(path.stat()) == identity(before) and hashes(path)['sha256'] == row['sha256'], 'UPLOAD_INPUT_CHANGED_DURING_SEND')
        return result

    def remote_sha256(self, asset):
        value = self.request('GET', PREFIX + '/releases/assets/' + str(asset['id']))
        need(all(value.get(key) == asset.get(key) for key in ('id', 'name', 'size', 'state')), 'REMOTE_ASSET_CHANGED_DURING_READ')
        digest = value.get('digest')
        if digest is not None:
            need(re.fullmatch('sha256:[a-f0-9]{64}', digest), 'UNSUPPORTED_REMOTE_ASSET_DIGEST'); return digest[7:]
        request = urllib.request.Request('https://api.github.com' + PREFIX + '/releases/assets/' + str(asset['id']),
                                         headers={**self.headers(), 'Accept': 'application/octet-stream'})
        try:
            try: response = self.opener.open(request, timeout=60)
            except urllib.error.HTTPError as error:
                if error.code != 302: raise ApiError(error.code) from None
                location = error.headers.get('Location', ''); url = urllib.parse.urlsplit(location)
                need(url.scheme == 'https' and url.hostname is not None and url.hostname.endswith('.githubusercontent.com')
                     and url.port in (None, 443) and not url.username and not url.password, 'UNTRUSTED_ASSET_DOWNLOAD_REDIRECT')
                # Never forward Authorization to a signed object-storage URL.
                response = self.opener.open(urllib.request.Request(location), timeout=60)
            digest = hashlib.sha256(); count = 0
            with response:
                need(response.status == 200, 'REMOTE_ASSET_DOWNLOAD_FAILED')
                for data in iter(lambda: response.read(1024 * 1024), b''):
                    count += len(data); need(count <= asset['size'], 'REMOTE_ASSET_SIZE_LIMIT'); digest.update(data)
            need(count == asset['size'], 'REMOTE_ASSET_TRUNCATED'); return digest.hexdigest()
        except urllib.error.HTTPError as error: raise ApiError(error.code) from None
        except (urllib.error.URLError, TimeoutError, OSError): raise ApiError() from None

    def promote(self, release_id):
        return self.request('PATCH', PREFIX + f'/releases/{release_id}', {'draft': False, 'prerelease': False, 'make_latest': 'true'})


def release_body(plan):
    identity = hashlib.sha256(canonical(plan)).hexdigest()
    suite = plan.get('releaseQualification', {}).get('suite')
    need(suite in (None, 'standard', 'full'), 'INVALID_RELEASE_SUITE')
    marker = f'<!-- multizen-qualification:{suite} -->\n' if suite else ''
    policy = plan.get('releasePolicy')
    notes = plan.get('releaseNotes', '')
    if notes.startswith('## 中文\n'):
        chinese, separator, english = notes.partition('\n## English\n')
        need(separator and english.strip(), 'MISSING_ENGLISH_RELEASE_NOTES')
        for row in plan['assets']:
            if row.get('role') in ('dmg', 'nsis'):
                need(row['name'] in chinese and row['name'] in english, 'RELEASE_NOTES_INSTALLER_MISMATCH')
        return (notes.rstrip() + '\n\nCandidate: `' + plan['sourceCommit'] + '`\n\n'
                + '<!-- multizen-accepted-plan-sha256:' + identity + ' -->\n' + marker)
    support = ''
    if policy:
        labels = {'win32-x64':'Windows x64', 'darwin-x64':'macOS Intel', 'darwin-arm64':'macOS Apple Silicon',
                  'linux-x64':'Linux x64', 'linux-arm64':'Linux ARM64'}
        support = 'Platforms: ' + ', '.join(labels[target] for target in policy['targets']) + '.\n'
        if any(target.startswith('darwin-') for target in policy['targets']):
            support += 'macOS ' + str(policy['minimumMacOS']) + ' or later. Earlier macOS versions are not supported by this release.\n'
            if policy.get('macChromiumLocales'):
                support += 'macOS Chromium languages: ' + ', '.join(policy['macChromiumLocales']) + '. Use Firefox for other languages; saved identities are not rewritten.\n'
        support += 'Checksums: see SHA256SUMS.txt. Windows installer is unsigned.\n'
    return ('MultiZen ' + plan['version'] + '\n\n' + support + '\n'
            + 'Candidate: `' + plan['sourceCommit'] + '`\n'
            'Native accepted payloads; updater metadata is derived from those exact bytes.\n'
            +
            'macOS uses ad-hoc signing and manual DMG installation; Developer ID/notarization is not claimed.\n\n'
            + (plan.get('releaseNotes', '') + '\n\n' if plan.get('releaseNotes') else '') +
            '<!-- multizen-accepted-plan-sha256:' + identity + ' -->\n' + marker)


def assert_release(value, plan):
    need(isinstance(value, dict) and type(value.get('id')) is int and value['id'] > 0 and value.get('tag_name') == plan['tag']
         and value.get('body') == release_body(plan) and value.get('prerelease') is False, 'RELEASE_IDENTITY_OR_PLAN_CONFLICT')
    need(value.get('target_commitish') == plan['sourceCommit'], 'RELEASE_TARGET_COMMIT_CONFLICT')


def read_back(client, release_id, plan):
    # The tag lookup and list can lag behind a successful draft creation.
    # Read the actual resource returned by POST, without repeating the write.
    for retry in range(4):
        try:
            current = client.release_by_id(release_id)
        except ApiError as error:
            if error.status != 404:
                raise
            current = None
        if current is not None:
            assert_release(current, plan)
            need(current['id'] == release_id, 'RELEASE_ID_CHANGED')
            return current
        if retry < 3:
            time.sleep(2 ** (retry + 1))
    raise ValueError('RELEASE_NOT_VISIBLE_BY_ID')


def inventory(client, release, plan, complete=False):
    expected = {row['name']: row for row in plan['assets']}; rows = client.assets(release['id']); found = {}
    for row in rows:
        name = row.get('name'); need(name in expected and name not in found and type(row.get('id')) is int and row['id'] > 0,
                                   'UNEXPECTED_OR_DUPLICATE_RELEASE_ASSET')
        desired = expected[name]; need(row.get('state') == 'uploaded' and row.get('size') == desired['bytes'], 'REMOTE_ASSET_STATE_OR_SIZE_CONFLICT')
        need(client.remote_sha256(row) == desired['sha256'], 'REMOTE_ASSET_HASH_CONFLICT:' + name); found[name] = row
    if complete: need(set(found) == set(expected) and len(found) == len(expected), 'ALL_VERIFIED_REMOTE_ASSETS_REQUIRED')
    return found


def execute(client, root, plan, mode, admit):
    """admit is the independent local gate, called before any write and promotion."""
    need(mode in ('draft', 'promote'), 'PUBLICATION_OPERATION_REQUIRED')
    admit(mode); client.repository(); client.verify_ref(plan['tag'], plan['sourceCommit'])
    release = client.find_release(plan['tag'])
    if release is None:
        # These POST calls are never repeated automatically on an unknown result.
        client.verify_ref(plan['tag'], plan['sourceCommit']); release = client.create(plan)
    assert_release(release, plan)
    if release.get('draft') is False:
        need(mode == 'promote', 'ALREADY_PUBLIC_NOT_A_DRAFT'); verified = inventory(client, release, plan, complete=True)
        client.verify_ref(plan['tag'], plan['sourceCommit'])
        return result_record('PASS_ALREADY_PUBLISHED_EXACT_BYTES', release, plan, verified)
    need(release.get('draft') is True, 'EXACT_DRAFT_REQUIRED')
    found = inventory(client, release, plan)
    for row in plan['assets']:
        if row['name'] in found: continue
        current = read_back(client, release['id'], plan)
        need(current['id'] == release['id'] and current['draft'] is True, 'DRAFT_CHANGED_BEFORE_UPLOAD')
        client.verify_ref(plan['tag'], plan['sourceCommit'])
        result = client.upload(release['id'], row, A.owned_file(root, row['path']))
        need(result.get('name') == row['name'] and result.get('state') == 'uploaded' and result.get('size') == row['bytes'], 'UPLOAD_RESPONSE_MISMATCH')
        need(client.remote_sha256(result) == row['sha256'], 'UPLOADED_REMOTE_HASH_MISMATCH')
    admit(mode); inventory(client, release, plan, complete=True); client.verify_ref(plan['tag'], plan['sourceCommit'])
    current = read_back(client, release['id'], plan)
    need(current['id'] == release['id'] and current['draft'] is True, 'DRAFT_CHANGED_BEFORE_COMPLETION')
    if mode == 'promote':
        promoted = client.promote(release['id']); assert_release(promoted, plan)
        need(promoted.get('draft') is False, 'RELEASE_PROMOTION_NOT_CONFIRMED')
        current = read_back(client, release['id'], plan)
        need(current['id'] == release['id'] and current['draft'] is False, 'PUBLISHED_RELEASE_NOT_CONFIRMED')
        inventory(client, current, plan, complete=True); client.verify_ref(plan['tag'], plan['sourceCommit'])
    verified = inventory(client, current, plan, complete=True)
    return result_record('PASS_PUBLISHED_EXACT_BYTES' if mode == 'promote' else 'PASS_DRAFT_EXACT_BYTES', current, plan, verified)


def result_record(status, release, plan, verified):
    return {'status': status, 'releaseId': release['id'], 'assets': len(plan['assets']), 'sourceCommit': plan['sourceCommit'], 'tag': plan['tag'],
        'planSha256': hashlib.sha256(canonical(plan)).hexdigest(), 'remoteAssets':
        [{'name': row['name'], 'assetId': verified[row['name']]['id'], 'bytes': row['bytes'], 'sha256': row['sha256']} for row in plan['assets']]}
