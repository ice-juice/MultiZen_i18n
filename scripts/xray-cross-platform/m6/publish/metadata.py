"""Derive updater metadata from accepted bytes; never rebuild or append to payloads."""
import base64
import gzip
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import zlib

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location('publish_release_aggregate', HERE.parent / 'release/aggregate.py')
A = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(A)
need = A.need
SUFFIXES = {
    ('win32-x64', 'nsis'): 'win-x64.exe',
    ('darwin-arm64', 'dmg'): 'mac-arm64.dmg',
    ('darwin-arm64', 'zip'): 'mac-arm64.zip',
    ('darwin-x64', 'dmg'): 'mac-x64.dmg',
    ('darwin-x64', 'zip'): 'mac-x64.zip',
    ('linux-x64', 'appimage'): 'linux-x86_64.AppImage',
    ('linux-arm64', 'appimage'): 'linux-arm64.AppImage',
}
CHANNELS = {'latest.yml': ['win32-x64'], 'latest-mac.yml': ['darwin-x64', 'darwin-arm64'],
            'latest-linux.yml': ['linux-x64'], 'latest-linux-arm64.yml': ['linux-arm64']}
MAX_MAP = 32 * 1024 * 1024


def public_names(version):
    need(re.fullmatch(r'(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)', version),
         'STABLE_ASSET_VERSION_REQUIRED')
    return {key: f'MultiZen-{version}-{suffix}' for key, suffix in SUFFIXES.items()}


def canonical(value): return (json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')) + '\n').encode()


def identity(value):
    # Reading can legitimately update atime. Content/ownership identity cannot change.
    return tuple(getattr(value, key) for key in ('st_dev', 'st_ino', 'st_nlink', 'st_mode', 'st_size', 'st_mtime_ns', 'st_ctime_ns'))


def read(path):
    need(path.stat().st_size <= A.MAX_JSON, 'BOUNDED_PUBLICATION_JSON_REQUIRED')
    return json.loads(path.read_text(encoding='utf-8'), object_pairs_hook=A.json_object)


def hashes(path):
    before = path.stat(); sha256 = hashlib.sha256(); sha512 = hashlib.sha512()
    need(before.st_nlink == 1, 'UNSHARED_PUBLICATION_BYTES_REQUIRED')
    with path.open('rb') as stream:
        for data in iter(lambda: stream.read(1024 * 1024), b''): sha256.update(data); sha512.update(data)
    need(identity(path.stat()) == identity(before), 'PUBLICATION_BYTES_CHANGED_DURING_READ')
    return {'sha256': sha256.hexdigest(), 'sha512': base64.b64encode(sha512.digest()).decode(), 'bytes': before.st_size}


def validate_map(value, payload_bytes, source):
    need(value.get('version') == '2' and isinstance(value.get('files'), list) and len(value['files']) == 1, 'BLOCKMAP_V2_SINGLE_FILE_REQUIRED')
    row = value['files'][0]; sizes = row.get('sizes'); checksums = row.get('checksums')
    need(row.get('name') == 'file' and row.get('offset') == 0 and isinstance(sizes, list) and 0 < len(sizes) <= 1000000
         and isinstance(checksums, list) and len(sizes) == len(checksums), 'BLOCKMAP_LAYOUT_INVALID')
    need(all(type(size) is int and 0 <= size <= 16 * 1024 * 1024 for size in sizes)
         and sum(sizes) == payload_bytes, 'BLOCKMAP_COVERAGE_MISMATCH')
    for checksum in checksums:
        need(isinstance(checksum, str) and len(base64.b64decode(checksum, validate=True)) == 18, 'BLOCKMAP_CHECKSUM_INVALID')
    # app-builder-bin v5 stores BLAKE2b with digest_size=18 (not a truncated
    # 64-byte digest). Check every chunk against the accepted source itself.
    with source.open('rb') as stream:
        for size, checksum in zip(sizes, checksums):
            data = stream.read(size); need(len(data) == size, 'BLOCKMAP_SOURCE_TRUNCATED')
            need(base64.b64encode(hashlib.blake2b(data, digest_size=18).digest()).decode() == checksum,
                 'BLOCKMAP_CHUNK_DOES_NOT_MATCH_ACCEPTED_BYTES')


def inflate_bounded(raw, window):
    decoder = zlib.decompressobj(window); value = decoder.decompress(raw, MAX_MAP + 1)
    need(len(value) <= MAX_MAP and decoder.eof and not decoder.unused_data and not decoder.unconsumed_tail, 'BOUNDED_COMPLETE_BLOCKMAP_REQUIRED')
    return json.loads(value.decode(), object_pairs_hook=A.json_object)


def embedded_map(path):
    before = path.stat(); need(before.st_size > 4, 'APPIMAGE_EMBEDDED_MAP_MISSING')
    with path.open('rb') as stream:
        stream.seek(-4, 2); count = struct.unpack('>I', stream.read(4))[0]
        need(0 < count <= MAX_MAP and count + 4 < before.st_size, 'APPIMAGE_EMBEDDED_MAP_SIZE_INVALID')
        stream.seek(-4 - count, 2); raw = stream.read(count)
    validate_map(inflate_bounded(raw, -15), before.st_size - count - 4, path)
    need(identity(path.stat()) == identity(before), 'APPIMAGE_CHANGED_DURING_MAP_READ')
    return {'blockMapSize': count, 'embeddedBlockmapSha256': hashlib.sha256(raw).hexdigest()}


def external_map(source, destination, node):
    # No token or mutable runtime injection is inherited by this read-only tool.
    env = {key: value for key, value in os.environ.items()
           if not re.search(r'TOKEN|SECRET|PASSWORD|CREDENTIAL|^GIT_|^GH_|^NODE_OPTIONS$|^ELECTRON_', key, re.I)}
    result = subprocess.run([str(node), str(HERE / 'blockmap.mjs'), str(source), str(destination)],
                            capture_output=True, check=True, timeout=150, env=env)
    need(len(result.stdout) <= 16384, 'BOUNDED_BLOCKMAP_TOOL_RECEIPT_REQUIRED')
    value = json.loads(result.stdout, object_pairs_hook=A.json_object)
    need(value['tool'] == 'app-builder-bin' and value['version'] == '5.0.0-alpha.10'
         and re.fullmatch('[a-f0-9]{64}', value['builderSha256']), 'PINNED_BLOCKMAP_TOOL_REQUIRED')
    observed = hashes(source)
    need((value['sourceSha256'], value['sourceSha512'], value['sourceBytes']) == (observed['sha256'], observed['sha512'], observed['bytes']), 'BLOCKMAP_SOURCE_BINDING_FAILED')
    need(destination.stat().st_size <= MAX_MAP and hashes(destination)['sha256'] == value['sha256'], 'BLOCKMAP_OUTPUT_BINDING_FAILED')
    validate_map(inflate_bounded(destination.read_bytes(), 31), observed['bytes'], source)
    return value


def payloads(root, manifest):
    result = []
    names = public_names(manifest['candidate']['version'])
    for target, reference in manifest['targets'].items():
        receipt = A.referenced(root, reference)
        for item in receipt['artifacts']:
            source = A.referenced(root, item, as_json=False); measured = hashes(source)
            need(measured['sha256'] == item['sha256'] and measured['bytes'] == item['bytes'], 'ACCEPTED_PAYLOAD_BYTES_CHANGED')
            result.append({'name': names[(target, item['role'])], 'path': item['path'], 'kind': 'payload',
                'target': target, 'role': item['role'], 'acceptedArtifact': item, **measured})
    expected = {name for (target, role), name in names.items() if target in manifest['targets']}
    need(len(result) == len(expected) and set(row['name'] for row in result) == expected, 'EXACT_SELECTED_PAYLOADS_REQUIRED')
    return sorted(result, key=lambda row: row['name'])


def derive(root, manifest, release_date, output='publish', node='node', make_map=external_map, checksums=False):
    directory = root / output; need(not directory.exists() and directory.parent == root, 'NEW_METADATA_DIRECTORY_REQUIRED')
    rows = payloads(root, manifest); directory.mkdir()
    tool_hash = None
    for row in list(rows):
        source = A.owned_file(root, row['path']); before = hashes(source)
        if row['role'] == 'appimage': row.update(embedded_map(source))
        if row['role'] in ('nsis', 'zip'):
            name = row['name'] + '.blockmap'; destination = directory / name
            evidence = make_map(source, destination, node)
            need(tool_hash in (None, evidence['builderSha256']), 'BLOCKMAP_TOOL_CHANGED_BETWEEN_PAYLOADS'); tool_hash = evidence['builderSha256']
            rows.append({'name': name, 'path': destination.relative_to(root).as_posix(), 'kind': 'blockmap',
                'derivedFrom': [row['name']], 'sourceSha256': row['sha256'], 'derivation': evidence, **hashes(destination)})
        need(hashes(source) == before, 'DERIVATION_CHANGED_ACCEPTED_PAYLOAD')
    for name, targets in CHANNELS.items():
        selected = sorted([row for row in rows if row['kind'] == 'payload' and row['target'] in targets],
                          key=lambda row: (row['role'] != 'zip', row['target'] != 'darwin-x64', row['name']))
        if not selected: continue
        files = [{'url': row['name'], 'sha512': row['sha512'], 'size': row['bytes'],
                  **({'blockMapSize': row['blockMapSize']} if 'blockMapSize' in row else {})} for row in selected]
        value = {'version': manifest['candidate']['version'], 'files': files, 'path': files[0]['url'],
                 'sha512': files[0]['sha512'], 'releaseDate': release_date}
        # JSON is a YAML 1.2 subset and js-yaml/electron-updater parse it directly.
        destination = directory / name; destination.write_bytes(canonical(value))
        rows.append({'name': name, 'path': destination.relative_to(root).as_posix(), 'kind': 'channel',
            'derivedFrom': [row['name'] for row in selected], 'sourceSha256': {row['name']: row['sha256'] for row in selected}, **hashes(destination)})
    if checksums:
        destination = directory / 'SHA256SUMS.txt'
        destination.write_text(''.join(row['sha256'] + '  ' + row['name'] + '\n' for row in sorted(rows, key=lambda row: row['name'])), encoding='utf-8', newline='\n')
        rows.append({'name': 'SHA256SUMS.txt', 'path': destination.relative_to(root).as_posix(), 'kind': 'checksums', **hashes(destination)})
    need(len({row['name'].casefold() for row in rows}) == len(rows), 'UNIQUE_PUBLIC_ASSETS_REQUIRED')
    return sorted(rows, key=lambda row: row['name'])


def verify_derived(root, rows, version, release_date, targets=None, checksums=False):
    targets = set(A.CONTRACT['targets']) if targets is None else set(targets)
    names = public_names(version)
    payload_names = {name for (target, role), name in names.items() if target in targets}
    channel_names = {name for name, members in CHANNELS.items() if targets.intersection(members)}
    map_names = {name + '.blockmap' for (target, role), name in names.items() if target in targets and role in ('nsis', 'zip')}
    need(len(rows) == len({row['name'] for row in rows}), 'UNIQUE_PUBLIC_ASSETS_REQUIRED')
    by_name = {row['name']: row for row in rows}
    need(set(by_name) == payload_names | channel_names | map_names | ({'SHA256SUMS.txt'} if checksums else set()), 'PUBLIC_ASSET_SET_CHANGED')
    for row in rows:
        expected_kind = 'payload' if row['name'] in payload_names else 'channel' if row['name'] in CHANNELS else 'checksums' if row['name'] == 'SHA256SUMS.txt' else 'blockmap'
        need(row.get('kind') == expected_kind, 'PUBLIC_ASSET_ROLE_CHANGED')
        if expected_kind == 'payload':
            need(names.get((row.get('target'), row.get('role'))) == row['name'], 'PUBLIC_PAYLOAD_TARGET_ROLE_CHANGED')
        path = A.owned_file(root, row['path']); actual = hashes(path)
        need(all(row[key] == actual[key] for key in actual), 'PLANNED_BYTES_CHANGED:' + row['name'])
        if row['kind'] == 'checksums':
            expected = ''.join(item['sha256'] + '  ' + item['name'] + '\n' for item in sorted(rows, key=lambda item: item['name']) if item['kind'] != 'checksums')
            need(path.read_text(encoding='utf-8') == expected, 'CHECKSUM_LIST_DOES_NOT_MATCH_ASSETS')
        if row['kind'] == 'payload' and row['role'] == 'appimage':
            need(all(row[key] == value for key, value in embedded_map(path).items()), 'EMBEDDED_MAP_METADATA_CHANGED')
        if row['kind'] == 'blockmap':
            need(path.stat().st_size <= MAX_MAP, 'EXTERNAL_BLOCKMAP_SIZE_LIMIT')
            parent = by_name[row['derivedFrom'][0]]
            need(row['sourceSha256'] == parent['sha256'] and row['name'] == parent['name'] + '.blockmap'
                 and row['derivation']['sourceSha256'] == parent['sha256'] and row['derivation']['sourceSha512'] == parent['sha512']
                 and row['derivation']['sourceBytes'] == parent['bytes'] and row['derivation']['sha256'] == row['sha256']
                 and row['derivation']['bytes'] == row['bytes'] and row['derivation']['tool'] == 'app-builder-bin'
                 and row['derivation']['version'] == '5.0.0-alpha.10', 'EXTERNAL_MAP_PARENT_CHANGED')
            validate_map(inflate_bounded(path.read_bytes(), 31), parent['bytes'], A.owned_file(root, parent['path']))
        if row['kind'] == 'channel':
            value = read(path); need(value['version'] == version and value['releaseDate'] == release_date, 'CHANNEL_CANDIDATE_CHANGED')
            expected = sorted([item for item in rows if item['kind'] == 'payload' and item['target'] in CHANNELS[row['name']]],
                key=lambda item: (item['role'] != 'zip', item['target'] != 'darwin-x64', item['name']))
            need(row['derivedFrom'] == [item['name'] for item in expected] and row['sourceSha256'] == {item['name']: item['sha256'] for item in expected}, 'CHANNEL_PARENT_CHANGED')
            files = [{'url': item['name'], 'sha512': item['sha512'], 'size': item['bytes'],
                      **({'blockMapSize': item['blockMapSize']} if 'blockMapSize' in item else {})} for item in expected]
            need(value == {'version': version, 'releaseDate': release_date, 'files': files, 'path': files[0]['url'], 'sha512': files[0]['sha512']}, 'CHANNEL_BYTES_DO_NOT_DESCRIBE_ACCEPTED_FILES')
