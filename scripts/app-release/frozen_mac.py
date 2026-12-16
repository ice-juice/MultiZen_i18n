"""Exchange only the three signed application bundles and their preparation receipts.

The producer retains the original installed copies for the final upgrade checks.
Each fault worker is a fresh VM and repeats the native Keychain gate before use.
"""
import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import shutil
import tarfile
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

import prerequisites as prereqs

ROOT = Path(__file__).resolve().parents[2]
BASE = ROOT / 'scripts/xray-cross-platform/m6/compatibility'
ROLES = ('A', 'B', 'D')
LIMIT = 3 * 1024**3


def need(value, message):
    if not value:
        raise ValueError(message)


def digest(path):
    result = hashlib.sha256()
    with path.open('rb') as data:
        for block in iter(lambda: data.read(1024**2), b''):
            result.update(block)
    return result.hexdigest()


def receipts(target):
    return {
        'a': BASE / 'posix/evidence/ci' / target / 'baseline-build.json',
        'aGate': BASE / 'posix/evidence/ci' / target / 'gate.json',
        'b': ROOT / 'scripts/xray-cross-platform/evidence/m4/product-ci' / target / 'candidate.json',
        'd': BASE / 'disabled-macos/evidence' / target / 'preparation.json',
    }


def seal(target, directory):
    proof = BASE / 'posix/evidence/keychain-fixture' / target / 'k2a-proof'
    config = json.loads((proof / 'config.json').read_bytes())
    ctx = config['context']
    need(ctx['sourceCommit'] == os.environ['GITHUB_SHA'] and ctx['platformKey'] == target
         and ctx['runId'] == os.environ['GITHUB_RUN_ID'] and ctx['runAttempt'] == os.environ['GITHUB_RUN_ATTEMPT'],
         'UNEXPECTED_NORMAL_PRODUCER')
    need([row['role'] for row in config['bundles']] == list(ROLES), 'EXACT_THREE_ROLES_REQUIRED')
    directory.mkdir(mode=0o700)
    with tarfile.open(directory / 'packages.tar', 'x', dereference=False) as archive:
        for row in config['bundles']:
            app = Path(row['bundle'])
            need(app.resolve(strict=True) == app and app.name == 'MultiZen.app'
                 and app.is_relative_to(ROOT if row['role'] == 'B' else Path(os.environ['RUNNER_TEMP']).resolve()),
                 'UNOWNED_MAC_APPLICATION')
            archive.add(app, arcname=row['role'] + '/MultiZen.app')
        for role, path in receipts(target).items():
            need(path.resolve(strict=True) == path and digest(path) == config['receiptSha256'][role],
                 'PREPARATION_RECEIPT_CHANGED')
            archive.add(path, arcname='receipts/' + role + '.json')
    need((directory / 'packages.tar').stat().st_size <= LIMIT, 'MAC_ARCHIVE_LIMIT')


def unpack(archive, destination):
    """Validate every entry, then create files before internal relative symlinks."""
    paths, links, members = set(), {}, []
    expected = {'receipts/' + key + '.json' for key in ('a', 'aGate', 'b', 'd')}
    expected.update(role + '/MultiZen.app' for role in ROLES)
    total = 0
    for row in archive:
        name = row.name
        parts = PurePosixPath(name).parts
        need(name and '\\' not in name and ':' not in name and name == '/'.join(parts)
             and not name.startswith('/') and '..' not in parts and name.casefold() not in paths,
             'INVALID_MAC_ARCHIVE_PATH')
        paths.add(name.casefold())
        expected.discard(name)
        role = parts[0]
        if role == 'receipts':
            need(row.isfile() and name in {'receipts/' + key + '.json' for key in ('a', 'aGate', 'b', 'd')}
                 and 0 < row.size <= 8 * 1024**2, 'INVALID_MAC_RECEIPT')
        else:
            need(role in ROLES and len(parts) >= 2 and parts[1] == 'MultiZen.app', 'INVALID_MAC_ARCHIVE_ROLE')
            need(len(parts) > 2 or row.isdir(), 'MAC_BUNDLE_DIRECTORY_REQUIRED')
        need(row.isfile() or row.isdir() or row.issym(), 'MAC_ARCHIVE_SPECIAL_FILE')
        need(not row.mode & 0o7000, 'MAC_ARCHIVE_UNSAFE_MODE')
        if row.issym():
            link = row.linkname
            resolved = posixpath.normpath(posixpath.join(posixpath.dirname(name), link))
            need(not link.startswith('/') and '\\' not in link and ':' not in link
                 and resolved.startswith(role + '/MultiZen.app/'), 'MAC_ARCHIVE_LINK_ESCAPE')
            links[name] = link
        total += row.size
        need(len(paths) <= 100000 and 0 <= row.size <= LIMIT and total <= LIMIT, 'MAC_ARCHIVE_LIMIT')
        members.append(row)
    need(not expected, 'MAC_ARCHIVE_MISSING_ORIGINALS')
    link_names = {name.casefold() for name in links}
    for row in members:
        need(not any(str(parent).casefold() in link_names for parent in PurePosixPath(row.name).parents),
             'MAC_ARCHIVE_LINK_PARENT')
    destination.mkdir(mode=0o700)
    for row in members:
        if row.issym():
            continue
        path = destination / row.name
        if row.isdir():
            path.mkdir(mode=0o755, parents=True, exist_ok=True)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            with archive.extractfile(row) as incoming, path.open('xb') as out:
                shutil.copyfileobj(incoming, out, length=1024 * 1024)
            path.chmod(0o644 | (row.mode & 0o111))
    for name, value in links.items():
        path = destination / name
        need(path.parent.resolve(strict=True) == path.parent, 'MAC_ARCHIVE_LINK_PARENT')
        path.symlink_to(value)
    for name in links:
        need((destination / name).resolve(strict=True).is_relative_to(destination / name.split('/')[0] / 'MultiZen.app'),
             'MAC_ARCHIVE_LINK_ESCAPED')
    for row in reversed(members):
        if row.isdir():
            (destination / row.name).chmod(0o644 | (row.mode & 0o111))


def restore(target, directory):
    # The Actions artifact is verified by the transport before this tokenless step.
    source = directory / 'packages.tar'
    need(source.is_file() and not source.is_symlink() and source.stat().st_size <= LIMIT, 'INVALID_MAC_INPUT')
    location = BASE / 'posix/.runtime/frozen-apps' / target
    location.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    need(location.parent.resolve() == location.parent, 'MAC_SNAPSHOT_PARENT_CHANGED')
    with tarfile.open(source, 'r:') as archive:
        unpack(archive, location)
    config = json.loads((BASE / 'posix/.runtime/keychain-fault-admission' / os.environ['GITHUB_SHA']
                         / target / 'config.json').read_bytes())
    for key, output in receipts(target).items():
        path = location / 'receipts' / (key + '.json')
        need(path.resolve(strict=True) == path and digest(path) == config['receiptSha256'][key],
             'IMPORTED_RECEIPT_MISMATCH')
        output.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        need(output.parent.resolve() == output.parent, 'MAC_RECEIPT_PARENT_CHANGED')
        with path.open('rb') as src, output.open('xb') as dst:
            shutil.copyfileobj(src, dst)


def verify_origin(run, parent, attempt):
    need(run['id'] == int(parent) and run['run_attempt'] == int(attempt)
         and run['head_sha'] == os.environ['GITHUB_SHA'] and run['head_branch'] == os.environ['GITHUB_REF_NAME']
         and run['repository']['full_name'] == run['head_repository']['full_name'] == prereqs.REPO
         and run['path'] == '.github/workflows/release.yml' and run['event'] in ('workflow_dispatch', 'push')
         and run['status'] in ('queued', 'in_progress', 'completed'), 'FROZEN_SOURCE_CHANGED')


def fetch_packages(target, directory):
    parent = os.environ['M6_KEYCHAIN_PREREQUISITE_RUN_ID']
    attempt = os.environ['FROZEN_ATTEMPT']
    need(all(re.fullmatch('[1-9][0-9]*', value) for value in (parent, attempt)), 'INVALID_FROZEN_ID')
    base = f'/actions/runs/{parent}'
    verify_origin(prereqs.request('GET', base + '/attempts/' + attempt), parent, attempt)
    wanted = f'mac-inputs-{target}-{attempt}'
    listing = prereqs.request('GET', base + '/artifacts?per_page=100')
    matches = [row for row in listing['artifacts'] if row['name'] == wanted]
    need(len(matches) == 1 and listing['total_count'] == len(listing['artifacts']), 'FROZEN_PACKAGE_MISSING')
    row = matches[0]
    need(row['expired'] is False and row['workflow_run']['id'] == int(parent)
         and row['workflow_run']['head_sha'] == os.environ['GITHUB_SHA']
         and 0 < row['size_in_bytes'] <= LIMIT and re.fullmatch('sha256:[0-9a-f]{64}', row['digest']),
         'FROZEN_ARTIFACT_IDENTITY')
    directory.mkdir(mode=0o700)
    archive = directory / 'download.zip'
    opener = urllib.request.build_opener(prereqs.NoRedirect())
    url = f"https://api.github.com/repos/{prereqs.REPO}/actions/artifacts/{int(row['id'])}/zip"
    request = urllib.request.Request(url, headers={'Authorization': 'Bearer ' + os.environ['GH_TOKEN'],
                                                   'User-Agent': 'MultiZen-frozen-packages'})
    for retry in range(4):
        try:
            try:
                opener.open(request, timeout=30).close()
                raise ValueError('EXPECTED_ARTIFACT_REDIRECT')
            except urllib.error.HTTPError as exc:
                if exc.code != 302:
                    raise
                redirect = exc.headers['Location']
            parsed = urllib.parse.urlsplit(redirect)
            need(parsed.scheme == 'https' and parsed.port in (None, 443) and not parsed.username and not parsed.password
                 and (parsed.hostname or '').endswith(('.blob.core.windows.net', '.actions.githubusercontent.com')),
                 'ARTIFACT_HOST_REFUSED')
            with opener.open(urllib.request.Request(redirect), timeout=90) as incoming, archive.open('wb') as out:
                for block in iter(lambda: incoming.read(1024**2), b''):
                    need(out.tell() + len(block) <= row['size_in_bytes'], 'ARTIFACT_DOWNLOAD_LIMIT')
                    out.write(block)
            if archive.stat().st_size != row['size_in_bytes']:
                raise ConnectionError('incomplete archive')
            break
        except (urllib.error.URLError, ConnectionError, TimeoutError, http.client.IncompleteRead) as exc:
            if retry == 3 or getattr(exc, 'code', None) not in (None, 500, 502, 503, 504):
                raise ValueError('FROZEN_DOWNLOAD_FAILED') from None
            time.sleep(2 ** (retry + 1))
    need('sha256:' + digest(archive) == row['digest'], 'FROZEN_ARTIFACT_DIGEST')
    with zipfile.ZipFile(archive) as source:
        need(source.namelist() == ['packages.tar'] and 0 < source.getinfo('packages.tar').file_size <= LIMIT,
             'INVALID_FROZEN_ARTIFACT')
        with source.open('packages.tar') as src, (directory / 'packages.tar').open('xb') as dst:
            shutil.copyfileobj(src, dst, length=1024**2)
    archive.unlink()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=('seal', 'restore', 'fetch'))
    args = parser.parse_args()
    platform = os.environ['PRODUCT_PLATFORM']
    need(platform in ('darwin-x64', 'darwin-arm64') and os.environ.get('RUNNER_OS') == 'macOS',
         'NATIVE_MAC_REQUIRED')
    location = Path(os.environ['RUNNER_TEMP']).resolve() / 'multizen-frozen'
    if args.operation != 'fetch':
        need(not os.environ.get('GH_TOKEN') and not os.environ.get('GITHUB_TOKEN'), 'TOKEN_OUTSIDE_FETCH')
    {'seal': seal, 'restore': restore, 'fetch': fetch_packages}[args.operation](platform, location)
