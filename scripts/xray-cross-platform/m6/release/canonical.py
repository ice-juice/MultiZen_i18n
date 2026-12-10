"""Read exact Git objects, never checkout, fetch, rebuild, or edit the repository."""
import hashlib
import json
from pathlib import Path
import re
import subprocess

# Main retains historical native evidence as committed blobs. Keep all of it in
# the canonical tree; bounds remain explicit instead of silently omitting it.
MAX_TREE_BYTES = 8 * 1024 * 1024
MAX_SOURCE_FILES = 32768
MAX_SOURCE_BYTES = 1024 * 1024 * 1024
MAX_MANIFEST_BYTES = 32 * 1024 * 1024


def need(value, code):
    if not value: raise ValueError(code)


def sha(raw): return hashlib.sha256(raw).hexdigest()


def git(repository, *arguments):
    return subprocess.check_output(['git', '-C', str(repository), *arguments], timeout=60, stderr=subprocess.PIPE)


def source_manifest(repository, commit):
    need(isinstance(commit, str) and re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}', commit), 'FULL_SOURCE_OBJECT_REQUIRED')
    object_format = git(repository, 'rev-parse', '--show-object-format').decode().strip()
    need(object_format in ('sha1', 'sha256') and len(commit) == (40 if object_format == 'sha1' else 64), 'SOURCE_OBJECT_FORMAT_MISMATCH')
    need(git(repository, 'rev-parse', commit + '^{commit}').decode().strip() == commit, 'EXACT_COMMIT_OBJECT_REQUIRED')
    listing = git(repository, 'ls-tree', '-rlz', commit)
    need(len(listing) <= MAX_TREE_BYTES, 'GIT_TREE_LIMIT')
    entries = []
    for row in listing.split(b'\0'):
        if not row: continue
        header, name = row.split(b'\t', 1); mode, kind, oid, size = header.split()
        need(kind == b'blob' and mode in (b'100644', b'100755', b'120000'), 'UNSUPPORTED_GIT_TREE_ENTRY')
        path = name.decode('utf-8'); need(not path.startswith('/') and '..' not in path.split('/'), 'GIT_SOURCE_PATH_INVALID')
        need(0 <= int(size) <= 32 * 1024 * 1024, 'GIT_BLOB_LIMIT')
        entries.append((path, mode.decode(), oid.decode(), int(size)))
    need(entries and len(entries) <= MAX_SOURCE_FILES and sum(row[3] for row in entries) <= MAX_SOURCE_BYTES, 'CANONICAL_SOURCE_SIZE_LIMIT')
    files, objects, crlf, inputs = {}, {}, {}, {}
    # One local batch process; requests are sent one at a time to keep both
    # pipes bounded. Git object IDs, never shell interpolation, select blobs.
    child = subprocess.Popen(['git', '-C', str(repository), 'cat-file', '--batch'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        for name, mode, oid, size in sorted(entries):
            child.stdin.write((oid + '\n').encode()); child.stdin.flush()
            response = child.stdout.readline(256).decode().strip().split()
            need(response == [oid, 'blob', str(size)], 'GIT_BLOB_HEADER_CHANGED')
            data = child.stdout.read(size)
            need(len(data) == size and child.stdout.read(1) == b'\n', 'GIT_BLOB_TRUNCATED')
            files[name] = sha(data); objects[name] = {'mode': mode, 'oid': oid, 'bytes': size}
            if b'\0' not in data and b'\r' not in data:
                try: data.decode('utf-8')
                except UnicodeDecodeError: pass
                else: crlf[name] = sha(data.replace(b'\n', b'\r\n'))
            if name in ('package.json', 'apps/desktop/package.json', 'yarn.lock'): inputs[name] = data
        child.stdin.close(); need(child.wait(timeout=10) == 0, 'GIT_BATCH_FAILED')
    finally:
        if child.poll() is None: child.kill(); child.wait(timeout=10)
        for stream in (child.stdin, child.stdout, child.stderr): stream.close()
    need(set(inputs) == {'package.json', 'apps/desktop/package.json', 'yarn.lock'}, 'CANONICAL_BUILD_INPUTS_MISSING')
    manifest = {'schemaVersion': 1, 'kind': 'XRAY_CANONICAL_GIT_SOURCE', 'sourceCommit': commit, 'gitObjectFormat': object_format,
        'rootTree': git(repository, 'rev-parse', commit + '^{tree}').decode().strip(), 'files': files,
        'gitObjects': objects, 'windowsCrlfSha256': crlf, 'scope': 'Every blob in this exact Git tree; CRLF hashes describe representations, not another source revision'}
    need(len((json.dumps(manifest, ensure_ascii=False, sort_keys=True, indent=2) + '\n').encode('utf-8')) <= MAX_MANIFEST_BYTES,
         'CANONICAL_MANIFEST_SIZE_LIMIT')
    return manifest, inputs


def validate_checkout(environment, manifest):
    need(environment['sourceCommit'] == manifest['sourceCommit'] and environment['sourceSha256'], 'FROZEN_CHECKOUT_SOURCE_REQUIRED')
    rows = []
    for name, observed in environment['sourceSha256'].items():
        need(name in manifest['files'], 'UNCOMMITTED_NATIVE_SOURCE:' + name)
        if observed == manifest['files'][name]: representation = 'canonical-git-blob'
        elif environment['platformKey'].startswith('win32-') and observed == manifest.get('windowsCrlfSha256', {}).get(name): representation = 'CRLF-checkout'
        else: raise ValueError('NATIVE_SOURCE_BYTES_DIFFER:' + name)
        rows.append({'path': name, 'sha256': observed, 'representation': representation})
    return {'status': 'PASS_COMMITTED_SOURCE_BINDING', 'sourceCommit': manifest['sourceCommit'], 'files': rows}
