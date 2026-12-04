"""Read-only DMG / audited ZIP directory installation of one exact unpacked candidate.

Mounting and product execution are restricted to disposable GitHub-hosted macOS.
Importable functions support local pure-logic tests without hdiutil or execution.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import platform
import plistlib
import re
import shutil
import signal
import stat
import struct
import subprocess
import sys
import tempfile
import time
import unicodedata
import uuid
import zipfile

BASE = Path(__file__).resolve().parent
ROOT = BASE.parents[3]
DESKTOP = ROOT / 'apps/desktop'
SUPPORTED = {'darwin-arm64': 'arm64', 'darwin-x64': 'x86_64'}
SMOKE_NAMES = {'exact packaged schema2 resources verified', 'actual application encrypted storage and local preflight pass', 'normal application close exits successfully'}
SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'


def need(value, code):
    if not value:
        raise RuntimeError(code)


def digest(path):
    value = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(block)
    return value.hexdigest()


def read(path):
    need(Path(path).stat().st_size < 2 * 1024 * 1024, 'REPORT_TOO_LARGE')
    return json.loads(Path(path).read_text(encoding='utf-8'))


def portable(value):
    if isinstance(value, str):
        return value.replace(json.dumps(str(ROOT))[1:-1], '<repo>').replace(str(ROOT), '<repo>').replace(ROOT.as_posix(), '<repo>')
    if isinstance(value, list): return [portable(item) for item in value]
    if isinstance(value, dict): return {key: portable(item) for key, item in value.items()}
    return value


def owned_path(value, allowed):
    need(isinstance(value, str) and value and '\\' not in value and ':' not in value, 'PORTABLE_PATH_REQUIRED')
    rel = PurePosixPath(value)
    need(not rel.is_absolute() and '..' not in rel.parts, 'PATH_ESCAPE')
    path = (ROOT / value).resolve(strict=True)
    need(path.is_relative_to(allowed.resolve()) and path != allowed.resolve(), 'PATH_OUTSIDE_TASK_SCOPE')
    return path


def readonly_mode(mode):
    return stat.S_IMODE(mode) & ~0o222


def inventory(app):
    app = Path(app)
    need(app.is_dir() and not app.is_symlink(), 'REAL_APP_DIRECTORY_REQUIRED')
    canonical = app.resolve(strict=True)
    records = []
    def visit(path):
        observed = path.lstat()
        name = '.' if path == app else path.relative_to(app).as_posix()
        record = {'path': name, 'executeBits': stat.S_IMODE(observed.st_mode) & 0o111}
        if stat.S_ISLNK(observed.st_mode):
            target = os.readlink(path)
            need(not Path(target).is_absolute() and '\\' not in target and '\x00' not in target, 'APP_ABSOLUTE_OR_INVALID_SYMLINK')
            try: resolved = path.resolve(strict=True)
            except (OSError, RuntimeError): raise RuntimeError('APP_DANGLING_OR_CYCLIC_SYMLINK')
            need(resolved.is_relative_to(canonical), 'APP_SYMLINK_ESCAPE')
            record.update(type='symlink', target=target)
        elif stat.S_ISDIR(observed.st_mode):
            record['type'] = 'directory'
            for child in sorted(path.iterdir(), key=lambda item: item.name): visit(child)
        elif stat.S_ISREG(observed.st_mode):
            record.update(type='file', bytes=observed.st_size, sha256=digest(path))
        else: raise RuntimeError('APP_SPECIAL_FILE_REJECTED')
        records.append(record)
    visit(app)
    return sorted(records, key=lambda item: item['path'])


def inventory_hash(records):
    return hashlib.sha256(json.dumps(records, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def equal_inventory(expected, actual):
    need(expected == actual, 'APP_BYTES_SYMLINK_OR_EXECUTE_BITS_DIFFER')


def make_readonly(app):
    # Work only on an installed copy; symlinks are never chmod'd or traversed.
    paths = []
    for directory, folders, files in os.walk(app, followlinks=False):
        paths.extend(Path(directory) / name for name in files if not (Path(directory) / name).is_symlink())
        paths.extend(Path(directory) / name for name in folders if not (Path(directory) / name).is_symlink())
    paths.append(Path(app))
    for path in sorted(paths, key=lambda item: len(item.parts), reverse=True):
        observed = path.lstat()
        need(stat.S_ISREG(observed.st_mode) or stat.S_ISDIR(observed.st_mode), 'READONLY_TARGET_CHANGED')
        os.chmod(path, readonly_mode(observed.st_mode), follow_symlinks=False)
    need(all(not (path.lstat().st_mode & 0o222) for path in paths), 'READONLY_POLICY_NOT_APPLIED')
    return {'policy': 'Remove all write bits on installed regular files/directories; preserve execute bits; never chmod symlinks',
            'changedScope': 'installed task copy only', 'checkedPaths': len(paths), 'noWriteBits': True}


def archive_name(raw):
    need(isinstance(raw, str) and raw and '\\' not in raw and ':' not in raw and not raw.startswith('/'), 'ZIP_ABSOLUTE_OR_INVALID_PATH')
    need(not any(ord(char) < 32 for char in raw), 'ZIP_CONTROL_CHARACTER')
    parts = raw.rstrip('/').split('/')
    need(all(part and part not in ('.', '..') for part in parts), 'ZIP_PATH_TRAVERSAL')
    return '/'.join(parts)


def resolved_zip_path(path, links, namespace=None):
    pending = path.split('/'); result = []; followed = 0
    while pending:
        part = pending.pop(0)
        if part in ('', '.'): continue
        if part == '..':
            need(len(result) > 1, 'ZIP_SYMLINK_ESCAPE'); result.pop(); continue
        result.append(part)
        need(result[0] == 'MultiZen.app', 'ZIP_SYMLINK_ESCAPE')
        current = '/'.join(result)
        if current in links:
            followed += 1; need(followed <= 40, 'ZIP_SYMLINK_CYCLE')
            result.pop(); pending = links[current].split('/') + pending
        elif pending and namespace is not None:
            need(namespace.get(current) == 'directory', 'ZIP_LINK_TRAVERSES_NON_DIRECTORY')
    return '/'.join(result)


def zip_namespace(records):
    """Account for omitted directory entries without accepting filesystem aliases."""
    explicit = {item['path']: item['type'] for item in records}
    namespace, aliases = {}, {}
    for item in records:
        parts = item['path'].split('/')
        for length in range(1, len(parts) + 1):
            name = '/'.join(parts[:length])
            kind = item['type'] if length == len(parts) else 'directory'
            need(name not in explicit or explicit[name] == kind, 'ZIP_NON_DIRECTORY_ANCESTOR')
            need(name not in namespace or namespace[name] == kind, 'ZIP_NON_DIRECTORY_ANCESTOR')
            alias = unicodedata.normalize('NFC', name).casefold()
            need(alias not in aliases or aliases[alias] == name, 'ZIP_DUPLICATE_OR_FILESYSTEM_ALIAS')
            namespace[name] = kind; aliases[alias] = name
    return namespace


def audit_extra(extra, filename):
    offset = 0; fields = {}
    while offset < len(extra):
        need(offset + 4 <= len(extra), 'ZIP_EXTRA_FIELD_TRUNCATED')
        kind, length = struct.unpack_from('<HH', extra, offset); offset += 4
        value = extra[offset:offset + length]; offset += length
        need(len(value) == length, 'ZIP_EXTRA_FIELD_TRUNCATED')
        need(kind not in fields, 'ZIP_DUPLICATE_EXTRA_FIELD')
        fields[kind] = value
        # Reject extra formats that can hide a second Unix type/link target.
        need(kind not in (0x000d, 0x756e), 'ZIP_ALTERNATE_UNIX_LINK_METADATA_REJECTED')
        if kind == 0x7075:
            need(len(value) >= 5 and value[0] == 1 and value[5:].decode('utf-8') == filename, 'ZIP_ALTERNATE_UNICODE_PATH')
    return fields


def audit_local_extent(raw, info, fields, extras, data_start, boundary):
    # ditto must see exactly the audited local entries, not an unlisted local
    # header hidden between central-directory-referenced records.
    payload_end = data_start + info.compress_size
    need(payload_end <= boundary, 'ZIP_LOCAL_PAYLOAD_OVERLAP')
    sizes = [fields[8], fields[7]]  # ZIP64 stores uncompressed, then compressed.
    zip64 = extras.get(0x0001, b''); offset = 0
    for index, size in enumerate(sizes):
        if size == 0xffffffff:
            need(offset + 8 <= len(zip64), 'ZIP_LOCAL_ZIP64_SIZE_MISSING')
            sizes[index] = struct.unpack_from('<Q', zip64, offset)[0]; offset += 8
    if fields[2] & 8:
        need(fields[6] in (0, info.CRC) and all(value in (0, expected) for value, expected in zip(sizes, [info.file_size, info.compress_size])), 'ZIP_LOCAL_CENTRAL_SIZE_MISMATCH')
        length = boundary - payload_end
        need(length in (12, 16, 20, 24), 'ZIP_UNLISTED_LOCAL_DATA')
        raw.seek(payload_end); descriptor = raw.read(length)
        if length in (16, 24):
            need(descriptor[:4] == b'PK\x07\x08', 'ZIP_DESCRIPTOR_SIGNATURE_INVALID')
            descriptor = descriptor[4:]
        actual = struct.unpack('<IQQ' if len(descriptor) == 20 else '<III', descriptor)
        need(actual == (info.CRC, info.compress_size, info.file_size), 'ZIP_DESCRIPTOR_MISMATCH')
    else:
        need(payload_end == boundary, 'ZIP_UNLISTED_LOCAL_DATA')
        need(fields[6] == info.CRC and sizes == [info.file_size, info.compress_size], 'ZIP_LOCAL_CENTRAL_SIZE_MISMATCH')


def audit_zip(path):
    records, links, names, collisions = [], {}, set(), set()
    total = 0
    with zipfile.ZipFile(path) as archive, Path(path).open('rb') as raw:
        entries = archive.infolist(); need(0 < len(entries) <= 100000, 'ZIP_ENTRY_COUNT_INVALID')
        ordered = sorted(entries, key=lambda item: item.header_offset)
        need(ordered[0].header_offset == 0, 'ZIP_UNAUDITED_PREFIX')
        boundaries = {item.header_offset: ordered[index + 1].header_offset if index + 1 < len(ordered) else archive.start_dir for index, item in enumerate(ordered)}
        need(len(boundaries) == len(entries), 'ZIP_DUPLICATE_LOCAL_HEADER')
        for info in entries:
            name = archive_name(info.orig_filename)
            collision = unicodedata.normalize('NFC', name).casefold()
            need(name not in names and collision not in collisions, 'ZIP_DUPLICATE_OR_FILESYSTEM_ALIAS')
            names.add(name); collisions.add(collision)
            need(not (info.flag_bits & ~0x80e) and info.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED), 'ZIP_ENCRYPTED_OR_UNSUPPORTED_COMPRESSION')
            raw.seek(info.header_offset); header = raw.read(30)
            need(len(header) == 30 and header[:4] == b'PK\x03\x04', 'ZIP_LOCAL_HEADER_INVALID')
            fields = struct.unpack('<IHHHHHIIIHH', header)
            local_name = raw.read(fields[-2]).decode('utf-8' if fields[2] & 0x800 else 'cp437')
            local_extra = raw.read(fields[-1])
            need(len(local_extra) == fields[-1], 'ZIP_EXTRA_FIELD_TRUNCATED')
            need(local_name == info.orig_filename and fields[3] == info.compress_type and fields[2] == info.flag_bits, 'ZIP_LOCAL_CENTRAL_HEADER_MISMATCH')
            audit_extra(info.extra, info.orig_filename); extras = audit_extra(local_extra, local_name)
            data_start = raw.tell()
            audit_local_extent(raw, info, fields, extras, data_start, boundaries[info.header_offset])
            mode = info.external_attr >> 16; kind = stat.S_IFMT(mode)
            need(kind in (0, stat.S_IFREG, stat.S_IFDIR, stat.S_IFLNK), 'ZIP_SPECIAL_FILE_REJECTED')
            need(kind == 0 or info.is_dir() == stat.S_ISDIR(mode), 'ZIP_DIRECTORY_TYPE_MISMATCH')
            metadata = name == '__MACOSX' or name.startswith('__MACOSX/')
            if metadata:
                need(not stat.S_ISLNK(mode), 'ZIP_METADATA_LINK_REJECTED')
                parts = name.split('/')
                need(name == '__MACOSX' or parts[1] in ('MultiZen.app', '._MultiZen.app'), 'ZIP_METADATA_OUTSIDE_APP')
                need(info.is_dir() or parts[-1].startswith('._'), 'ZIP_UNEXPECTED_METADATA_FILE')
            else:
                need(name == 'MultiZen.app' or name.startswith('MultiZen.app/'), 'ZIP_ENTRY_OUTSIDE_APP')
            total += info.file_size; need(total <= 12 * 1024 * 1024 * 1024 and info.file_size <= 4 * 1024 * 1024 * 1024, 'ZIP_EXPANDED_SIZE_LIMIT')
            if stat.S_ISLNK(mode):
                need(not info.is_dir() and info.file_size <= 4096, 'ZIP_LINK_SIZE_OR_TYPE_INVALID')
                target = archive.read(info).decode('utf-8')
                need(target and not target.startswith('/') and '\\' not in target and ':' not in target
                     and not any(ord(char) < 32 for char in target), 'ZIP_ABSOLUTE_OR_INVALID_SYMLINK')
                links[name] = target
            records.append({'path': name, 'type': 'symlink' if stat.S_ISLNK(mode) else 'directory' if info.is_dir() else 'file',
                            'executeBits': mode & 0o111, 'bytes': info.file_size})
        namespace = zip_namespace(records)
        need(namespace.get('MultiZen.app') == 'directory', 'ZIP_APP_ROOT_NOT_DIRECTORY')
        for name in names:
            if name == 'MultiZen.app' or name.startswith('MultiZen.app/'):
                resolved = resolved_zip_path(name, links, namespace)
                need(resolved in namespace, 'ZIP_DANGLING_LINK_OR_ANCESTOR')
        need(namespace.get('MultiZen.app/Contents/Info.plist') == 'file', 'ZIP_APPLICATION_METADATA_MISSING')
    return {'status': 'PASS_ZIP_ENTRY_AUDIT', 'entries': len(records), 'expandedBytes': total,
            'relativeFrameworkSymlinks': len(links), 'appleDoubleMetadataAllowed': True,
            'entryInventorySha256': inventory_hash(records)}


def devices(info):
    return {entity['dev-entry'] for item in info.get('images', []) for entity in item.get('system-entities', []) if 'dev-entry' in entity}


def image_matches(item, image):
    return isinstance(item.get('image-path'), str) and Path(item['image-path']).resolve() == Path(image).resolve()


def select_attachment(info, image, mountpoint, previous_devices):
    matching = [item for item in info.get('images', []) if image_matches(item, image)]
    need(len(matching) == 1, 'OWNED_IMAGE_ATTACHMENT_NOT_UNIQUE')
    entities = matching[0].get('system-entities', [])
    mounted = [entity for entity in entities if entity.get('mount-point')]
    need(len(mounted) == 1 and Path(mounted[0]['mount-point']).resolve() == Path(mountpoint).resolve(), 'OWNED_MOUNTPOINT_MISMATCH')
    observed = [entity['dev-entry'] for entity in entities if entity.get('dev-entry')]
    need(observed and len(set(observed)) == len(observed) and all(re.fullmatch(r'/dev/disk[0-9]+(?:s[0-9]+)*', value) for value in observed), 'ATTACHED_DEVICE_IDENTITY_INVALID')
    need(not (set(observed) & set(previous_devices)), 'ATTACHMENT_REUSES_PRIOR_DEVICE')
    other_images = {'images': [item for item in info.get('images', []) if item is not matching[0]]}
    need(not (set(observed) & devices(other_images)), 'ATTACHED_DEVICE_SHARED_WITH_OTHER_IMAGE')
    return {'image': str(Path(image).resolve()), 'mountpoint': str(Path(mountpoint).resolve()),
            'devices': sorted(observed), 'detachDevice': observed[0]}


def same_attachment(expected, current):
    need(expected['image'] == current['image'] and expected['mountpoint'] == current['mountpoint']
         and expected['devices'] == current['devices'] and expected['detachDevice'] in current['devices'], 'OWNED_ATTACHMENT_IDENTITY_CHANGED')


def validate_process_record(record, token, harness_pid, executable):
    need(record['launchToken'] == token and record['harnessPid'] == harness_pid
         and record['executable'] == executable, 'PRODUCT_PROCESS_RECORD_BINDING_MISMATCH')
    if record['status'] == 'AWAITING_PRODUCT_SPAWN' and record['product'] is None:
        return None
    need(record['status'] == 'CAPTURED_PRODUCT_PROCESS', 'PRODUCT_PROCESS_IDENTITY_NOT_CAPTURED')
    value = record['product']
    need(type(value.get('pid')) is int and value['pid'] > 1 and value.get('pgid') == value['pid']
         and re.fullmatch(r'[1-9][0-9]*', value.get('start', '')), 'PRODUCT_PROCESS_IDENTITY_INVALID')
    return value


def group_exists(pgid):
    try: os.killpg(pgid, 0); return True
    except ProcessLookupError: return False


def terminate_controller(child):
    result = {'pid': child.pid, 'pgid': child.pid, 'signals': [], 'confirmed': False}
    for sig, wait in ((signal.SIGTERM, 3), (signal.SIGKILL, 5)):
        if child.poll() is not None: break
        need(os.getpgid(child.pid) == child.pid, 'OWNED_CONTROLLER_PROCESS_GROUP_CHANGED')
        try: os.killpg(child.pid, sig); result['signals'].append(sig.name)
        except ProcessLookupError: pass
        try: child.wait(timeout=wait)
        except subprocess.TimeoutExpired: continue
    result['processGroupGone'] = not group_exists(child.pid)
    result['confirmed'] = child.poll() is not None and result['processGroupGone']
    need(result['confirmed'], 'OWNED_CONTROLLER_TERMINATION_UNCONFIRMED')
    return result


def bounded_tail(stream, limit):
    stream.seek(0, os.SEEK_END); size = stream.tell()
    stream.seek(max(0, size - limit))
    return stream.read(limit), size > limit


def check_context(candidate):
    key = candidate['platformKey']
    need(sys.platform == 'darwin' and key in SUPPORTED and platform.machine() == SUPPORTED[key], 'NATIVE_SUPPORTED_MAC_REQUIRED')
    need(os.environ.get('GITHUB_ACTIONS') == 'true' and os.environ.get('RUNNER_OS') == 'macOS'
         and os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted', 'DISPOSABLE_GITHUB_MAC_RUNNER_REQUIRED')
    # A translated x64 process on an ARM64 hosted image is not Intel evidence.
    need(os.environ.get('RUNNER_ARCH') == key.split('-')[1].upper(), 'NATIVE_RUNNER_ARCH_MISMATCH')
    need(os.environ.get('GITHUB_RUN_ID', '').isdigit() and os.environ.get('GITHUB_RUN_ATTEMPT', '').isdigit(), 'CI_RUN_IDENTITY_REQUIRED')
    need(Path(os.environ.get('GITHUB_WORKSPACE', '/nonexistent')).resolve() == ROOT, 'CHECKOUT_ROOT_MISMATCH')
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()
    need(candidate['sourceCommit'] == os.environ.get('GITHUB_SHA') == commit, 'EXACT_CANDIDATE_COMMIT_REQUIRED')


def expected_artifacts(directory, source_app, key):
    need(key in SUPPORTED, 'NATIVE_SUPPORTED_MAC_REQUIRED')
    need(Path(directory).resolve() == source_app.parent.parent.resolve(), 'ARTIFACTS_NOT_CURRENT_OUTPUT')
    stem = 'MultiZen-mac-' + key.split('-')[1]
    expected = {stem + '.dmg', stem + '.zip'}
    artifacts = {path.name for path in Path(directory).iterdir() if path.suffix.lower() in ('.dmg', '.zip')}
    need(artifacts == expected, 'EXACT_DMG_ZIP_SET_REQUIRED')
    for path in Path(directory).iterdir():
        if path.name in expected:
            need(path.is_file() and not path.is_symlink(), 'REGULAR_ARTIFACT_REQUIRED')
        else:
            need(path == source_app.parent or path.name in ('builder-debug.yml', 'builder-effective-config.yaml', 'latest-mac.yml',
                 stem + '.dmg.blockmap', stem + '.zip.blockmap'), 'UNEXPECTED_ARTIFACT_DIRECTORY_ENTRY')
    return {'dmg': Path(directory) / (stem + '.dmg'), 'zip': Path(directory) / (stem + '.zip')}


class Verifier:
    def __init__(self, candidate_path, artifacts_directory, output):
        self.candidate_path = candidate_path
        self.candidate = read(candidate_path)
        check_context(self.candidate)
        self.output = output.resolve()
        need(self.output.is_relative_to(ROOT / 'scripts/xray-cross-platform'), 'TASK_EVIDENCE_PATH_REQUIRED')
        self.output.parent.mkdir(parents=True, exist_ok=True)
        self.task = DESKTOP / 'release/xray-installation' / str(uuid.uuid4())
        self.task.mkdir(parents=True, mode=0o700)
        self.node = shutil.which('node')
        need(self.node and subprocess.check_output([self.node, '-p', 'process.version'], text=True).strip() == 'v22.23.5', 'EXACT_CONTROL_NODE_REQUIRED')
        self.node = str(Path(self.node).resolve())
        self.executable = owned_path(self.candidate['executable'], DESKTOP / 'release')
        self.resources = owned_path(self.candidate['resourceDirectory'], DESKTOP / 'release')
        self.source_app = self.resources.parents[2]
        need(self.source_app.name == 'MultiZen.app' and self.executable.parent == self.source_app / 'Contents/MacOS'
             and self.resources == self.source_app / 'Contents/Resources/xray', 'SOURCE_APP_LAYOUT_MISMATCH')
        info = plistlib.loads((self.source_app / 'Contents/Info.plist').read_bytes())
        need(self.executable.name == info['CFBundleExecutable'], 'SOURCE_EXECUTABLE_NAME_MISMATCH')
        self.executable_name = self.executable.name
        self.manifest = read(self.resources / 'manifest.runtime.json')
        need(self.manifest['schemaVersion'] == 2 and self.manifest['sourceCommit'] == self.candidate['sourceCommit']
             and self.manifest['platformKey'] == self.candidate['platformKey'], 'SOURCE_XRAY_IDENTITY_MISMATCH')
        need(self.manifest['version'] == self.candidate['runtimeVersion'] and self.manifest['entryProtocol'] == self.candidate['entryProtocol']
             and self.manifest['host']['protocolVersion'] == self.candidate['hostProtocolVersion']
             and self.manifest['core']['sha256'] == self.candidate['coreSha256']
             and self.manifest['host']['sha256'] == self.candidate['hostSha256'], 'SOURCE_XRAY_CONTRACT_MISMATCH')
        files = {'executableSha256': self.executable, 'appAsarSha256': self.resources.parent / 'app.asar',
                 'runtimeManifestSha256': self.resources / 'manifest.runtime.json', 'coreSha256': self.resources / 'xray', 'hostSha256': self.resources / 'xray-host',
                 'packagedSqliteSha256': self.resources.parent / 'app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node'}
        need(all(digest(path) == self.candidate[name] for name, path in files.items()), 'FROZEN_SOURCE_FILE_DIGEST_MISMATCH')
        self.artifacts = expected_artifacts(artifacts_directory.resolve(), self.source_app, self.candidate['platformKey'])
        self.artifact_hashes = {name: digest(path) for name, path in self.artifacts.items()}
        self.original = inventory(self.source_app)
        self.source_modes = {row['path']: stat.S_IMODE((self.source_app / row['path']).lstat().st_mode) for row in self.original}
        self.commands = []
        self.report = {'schemaVersion': 1, 'status': 'RUNNING', 'platformKey': self.candidate['platformKey'],
            'nativeContext': {'machine': platform.machine(), 'runnerArchitecture': os.environ['RUNNER_ARCH']},
            'sourceCommit': self.candidate['sourceCommit'], 'candidateSha256': digest(candidate_path),
            'sourceInventorySha256': inventory_hash(self.original), 'sourceInventoryEntries': len(self.original),
            'sourcePermissionInventorySha256': inventory_hash(self.source_modes),
            'artifactSha256': self.artifact_hashes, 'installed': {}, 'checks': [], 'cleanupErrors': [], 'commands': self.commands,
            'scope': 'DMG/ZIP task-directory installation and cold startup; no /Applications installation, Gatekeeper or Developer ID trust claim'}

    def inspect_product_process(self, host, identity):
        need(digest(host) == self.candidate['hostSha256'], 'PROCESS_INSPECT_HOST_CHANGED')
        result = subprocess.run([str(host), 'inspect', '--pid', str(identity['pid']), '--start', identity['start']],
                                capture_output=True, timeout=2, check=False)
        need(result.returncode == 0 and len(result.stdout) <= 4096, 'PRODUCT_PROCESS_INSPECTION_FAILED')
        observed = json.loads(result.stdout)
        need(observed['pid'] == identity['pid'] and observed['status'] in ('same-running', 'same-stopped', 'missing', 'different'), 'PRODUCT_PROCESS_IDENTITY_UNKNOWN')
        return observed

    def product_cleanup(self, product, child):
        identity = validate_process_record(read(product['record']), product['token'], child.pid,
                                           product['executable'].relative_to(ROOT).as_posix())
        if identity is None:
            return {'confirmed': True, 'productSpawned': False, 'forced': False}
        result = {'confirmed': False, 'productSpawned': True, 'forced': False, **identity, 'signals': [],
                  'scope': 'Captured product main and its independent Playwright POSIX process group'}
        for sig, grace in ((signal.SIGTERM, 3), (signal.SIGKILL, 4)):
            observed = self.inspect_product_process(product['host'], identity)
            if observed['status'] == 'same-running':
                need(observed['start'] == identity['start'] and os.getpgid(identity['pid']) == identity['pgid'], 'OWNED_PRODUCT_PROCESS_GROUP_CHANGED')
                try: os.killpg(identity['pgid'], sig); result['signals'].append(sig.name); result['forced'] = True
                except ProcessLookupError: pass
            deadline = time.monotonic() + grace
            while True:
                observed = self.inspect_product_process(product['host'], identity)
                result['observation'] = observed
                result['processGroupGone'] = not group_exists(identity['pgid'])
                if observed['status'] in ('same-stopped', 'missing', 'different') and result['processGroupGone']:
                    result['confirmed'] = True; return result
                if time.monotonic() >= deadline: break
                time.sleep(0.1)
        return result

    def run(self, name, argv, timeout=120, plist=False, log=True, product=None):
        started = time.monotonic(); row = {'name': name, 'passed': False}
        try:
            # File-backed streams avoid retaining unlimited Electron output in RAM.
            with tempfile.TemporaryFile() as stdout, tempfile.TemporaryFile() as stderr:
                child = None
                try:
                    child = subprocess.Popen([str(value) for value in argv], cwd=ROOT, stdout=stdout, stderr=stderr, start_new_session=True)
                    row.update(pid=child.pid, ownedPgid=child.pid)
                    try: row['exitCode'] = child.wait(timeout=timeout)
                    except subprocess.TimeoutExpired: row['timedOut'] = True
                finally:
                    if child is not None and child.poll() is None:
                        try: row['controllerCleanup'] = terminate_controller(child)
                        except Exception as error:
                            row['controllerCleanup'] = {'confirmed': False, 'errorCode': str(error) if isinstance(error, RuntimeError) else type(error).__name__}
                            self.report['cleanupErrors'].append({'phase': name + '-controller', **row['controllerCleanup']})
                    if product is not None and child is not None:
                        try:
                            row['productCleanup'] = self.product_cleanup(product, child)
                            need(row['productCleanup']['confirmed'], 'OWNED_PRODUCT_PROCESS_GROUP_REMAINS')
                        except Exception as error:
                            row['productCleanup'] = {**row.get('productCleanup', {}), 'confirmed': False,
                                'errorCode': str(error) if isinstance(error, RuntimeError) else type(error).__name__}
                            self.report['cleanupErrors'].append({'phase': name + '-product', **row['productCleanup']})
                    out_tail, out_truncated = bounded_tail(stdout, 250000)
                    err_tail, err_truncated = bounded_tail(stderr, 250000)
                    row['logTruncated'] = out_truncated or err_truncated
                    if log:
                        (self.output.parent / (name + '.log')).write_text(portable((out_tail + err_tail).decode('utf-8', errors='replace')), encoding='utf-8')
                row['passed'] = row.get('exitCode') == 0 and not row.get('timedOut', False)
                if product is not None:
                    cleanup = row.get('productCleanup', {})
                    row['passed'] = row['passed'] and cleanup.get('confirmed') is True and cleanup.get('productSpawned') is True and cleanup.get('forced') is False
                need(row['passed'], 'COMMAND_FAILED_' + name.upper().replace('-', '_'))
                if plist:
                    stdout.seek(0, os.SEEK_END); need(stdout.tell() <= 2 * 1024 * 1024, 'COMMAND_PLIST_TOO_LARGE')
                    stdout.seek(0); return plistlib.loads(stdout.read(2 * 1024 * 1024))
                return out_tail
        except Exception as error:
            row.update(passed=False, errorCode=str(error) if isinstance(error, RuntimeError) else type(error).__name__)
            raise
        finally:
            row['durationSeconds'] = round(time.monotonic() - started, 3); self.commands.append(row)

    def image_info(self):
        return self.run('image-info', ['/usr/bin/hdiutil', 'info', '-plist'], 20, plist=True, log=False)

    def install_dmg(self, target):
        image = self.artifacts['dmg']; mountpoint = self.task / 'owned-mount'
        mountpoint.mkdir(mode=0o700)
        before = self.image_info(); prior = devices(before)
        need(not any(image_matches(item, image) for item in before.get('images', [])), 'SOURCE_IMAGE_ALREADY_ATTACHED')
        attachment = None; attach_attempted = False
        try:
            self.run('dmg-verify', ['/usr/bin/hdiutil', 'verify', image], 120)
            need(digest(image) == self.artifact_hashes['dmg'], 'DMG_CHANGED_BEFORE_ATTACH')
            attach_attempted = True
            attached = self.run('dmg-attach', ['/usr/bin/hdiutil', 'attach', '-readonly', '-nobrowse', '-noautoopen', '-plist', '-mountpoint', mountpoint, image], 120, plist=True)
            attachment = select_attachment(self.image_info(), image, mountpoint, prior)
            reported = select_attachment({'images': [{**attached, 'image-path': str(image)}]}, image, mountpoint, prior)
            same_attachment(attachment, reported)
            need(os.path.ismount(mountpoint) and (os.statvfs(mountpoint).f_flag & os.ST_RDONLY), 'DMG_MOUNT_NOT_READ_ONLY')
            self.report['dmgAttachment'] = {**portable(attachment), 'readOnlyConfirmed': True}
            for item in mountpoint.iterdir():
                if item.is_symlink():
                    need(item.name == 'Applications' and os.readlink(item) == '/Applications', 'UNEXPECTED_IMAGE_ROOT_SYMLINK')
                if item.name.endswith('.app'): need(item.name == 'MultiZen.app', 'UNEXPECTED_APP_IN_IMAGE')
            app = mountpoint / 'MultiZen.app'
            equal_inventory(self.original, inventory(app))
            self.run('dmg-copy-app', ['/usr/bin/ditto', app, target], 180)
        finally:
            if attach_attempted:
                try:
                    current_info = self.image_info()
                    matches = [item for item in current_info.get('images', []) if image_matches(item, image)]
                    if matches:
                        current = select_attachment(current_info, image, mountpoint, prior)
                        if attachment is None: attachment = current
                        same_attachment(attachment, current)
                        need(digest(image) == self.artifact_hashes['dmg'], 'DMG_CHANGED_BEFORE_DETACH')
                        self.run('dmg-detach-owned', ['/usr/bin/hdiutil', 'detach', attachment['detachDevice']], 45)
                    after = self.image_info()
                    need(not any(image_matches(item, image) for item in after.get('images', [])) and not os.path.ismount(mountpoint), 'OWNED_IMAGE_NOT_DETACHED')
                    self.report['dmgCleanup'] = {'confirmed': True, 'onlyOwnedAttachmentTargeted': True, 'forceUsed': False}
                except Exception as error:
                    self.report['cleanupErrors'].append({'phase': 'dmg-detach', 'errorCode': str(error) if isinstance(error, RuntimeError) else type(error).__name__})

    def install_zip(self, target):
        archive = self.artifacts['zip']
        self.report['zipAudit'] = audit_zip(archive)
        need(digest(archive) == self.artifact_hashes['zip'], 'ZIP_CHANGED_AFTER_AUDIT')
        self.run('zip-ditto-extract', ['/usr/bin/ditto', '-x', '-k', archive, target.parent], 180)
        need(target.is_dir() and not target.is_symlink(), 'ZIP_APP_NOT_EXTRACTED')

    def smoke(self, kind, app):
        need(app.resolve(strict=True).is_relative_to(self.task.resolve()) and app.name == 'MultiZen.app', 'INSTALLED_TASK_COPY_REQUIRED')
        equal_inventory(self.original, inventory(app))
        policy = make_readonly(app)
        equal_inventory(self.original, inventory(app))
        self.run(kind + '-codesign', ['/usr/bin/codesign', '--verify', '--deep', '--strict', app], 90)
        executable = app / 'Contents/MacOS' / self.executable_name
        smoke_output = self.output.parent / (kind + '-smoke.json')
        environment_output = self.output.parent / (kind + '-environment.json')
        process_output = self.output.parent / (kind + '-process.json')
        launch_token = str(uuid.uuid4())
        self.run(kind + '-cold-smoke', [self.node, BASE / 'smoke-system-path.mjs', '--target', self.candidate['platformKey'], '--executable', executable,
            '--output', smoke_output, '--environment-output', environment_output, '--process-output', process_output, '--launch-token', launch_token], 180,
            product={'record': process_output, 'token': launch_token, 'executable': executable, 'host': app / 'Contents/Resources/xray/xray-host'})
        smoke, environment = read(smoke_output), read(environment_output)
        need(smoke['status'] == 'PASS_PACKAGED_MULTIZEN_SMOKE' and smoke['platformKey'] == self.candidate['platformKey']
             and smoke['executableSha256'] == self.candidate['executableSha256'] and smoke['runtimeManifest'] == self.manifest, 'INSTALLED_SMOKE_CANDIDATE_MISMATCH')
        need(len(smoke['checks']) == 3 and {item['name'] for item in smoke['checks']} == SMOKE_NAMES and all(item['passed'] is True for item in smoke['checks']), 'INSTALLED_SMOKE_INCOMPLETE')
        detail = next(item for item in smoke['checks'] if item['name'] == 'actual application encrypted storage and local preflight pass')
        need(detail['runtime']['electron'] == '33.4.11' and detail['runtime']['abi'] == '130' and detail['runtime']['packaged'] is True
             and detail['runtime']['platformKey'] == self.candidate['platformKey'] and detail['preflight']['platform'] == self.candidate['platformKey']
             and all(detail['preflight'][field] is True for field in ('integrity', 'storage', 'loopback')), 'INSTALLED_RUNTIME_ABI_OR_PREFLIGHT_FAILED')
        need(environment['status'] == 'PASS_PRODUCT_SYSTEM_PATH' and environment['productPath'] == SYSTEM_PATH
             and environment['externalNodeOnProductPath'] is False and environment['harnessPathUnchanged'] is True, 'PRODUCT_PATH_ISOLATION_FAILED')
        owned_path(smoke['isolatedDataDirectory'], DESKTOP / 'release/xray-product-smoke')
        need(smoke['isolatedDataDirectory'] not in [item['isolatedDataDirectory'] for item in self.report['installed'].values()], 'INSTALLED_USER_DATA_REUSED')
        equal_inventory(self.original, inventory(app))
        result = {**self.candidate, 'executable': executable.relative_to(ROOT).as_posix(),
            'resourceDirectory': (app / 'Contents/Resources/xray').relative_to(ROOT).as_posix(),
            'installedFrom': kind, 'artifactSha256': self.artifact_hashes[kind], 'inventorySha256': inventory_hash(inventory(app)),
            'isolatedDataDirectory': smoke['isolatedDataDirectory'],
            'readonly': policy, 'scope': 'Task-directory installed candidate; available for independent normal/shared browser matrices'}
        self.report['installed'][kind] = result
        (self.output.parent / (kind + '-candidate.json')).write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')

    def execute(self):
        self.run('source-codesign-before', ['/usr/bin/codesign', '--verify', '--deep', '--strict', self.source_app], 90)
        for kind in ('dmg', 'zip'):
            parent = self.task / (kind.upper() + ' 安装 副本')
            parent.mkdir(mode=0o700)
            app = parent / 'MultiZen.app'
            try:
                (self.install_dmg if kind == 'dmg' else self.install_zip)(app)
                need(not self.report['cleanupErrors'], 'OWNED_MOUNT_CLEANUP_FAILED')
                self.smoke(kind, app)
                self.report['checks'].append({'name': kind + '_directory_install_and_cold_start', 'passed': True})
            except Exception as error:
                self.report['checks'].append({'name': kind + '_directory_install_and_cold_start', 'passed': False,
                    'errorCode': str(error) if isinstance(error, RuntimeError) else type(error).__name__})
        try:
            equal_inventory(self.original, inventory(self.source_app))
            need({row['path']: stat.S_IMODE((self.source_app / row['path']).lstat().st_mode) for row in self.original} == self.source_modes, 'SOURCE_APP_PERMISSION_BITS_CHANGED')
            need(digest(self.candidate_path) == self.report['candidateSha256'], 'INPUT_CANDIDATE_CHANGED')
            need({name: digest(path) for name, path in self.artifacts.items()} == self.artifact_hashes, 'INPUT_ARTIFACT_CHANGED')
            self.run('source-codesign-after', ['/usr/bin/codesign', '--verify', '--deep', '--strict', self.source_app], 90)
            self.report['sourceAppUnchanged'] = True
        except Exception as error:
            self.report['sourceAppUnchanged'] = False
            self.report['cleanupErrors'].append({'phase': 'source-integrity', 'errorCode': str(error) if isinstance(error, RuntimeError) else type(error).__name__})
        self.report['status'] = 'PASS_MAC_DIRECTORY_INSTALLATION' if len(self.report['installed']) == 2 and all(item['passed'] for item in self.report['checks']) and not self.report['cleanupErrors'] else 'FAIL'
        return self.report


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--candidate', type=Path, required=True)
    parser.add_argument('--artifacts-directory', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args(argv)
    report = {'schemaVersion': 1, 'status': 'REFUSED', 'scope': 'No installation executed'}
    try:
        verifier = Verifier(args.candidate.resolve(), args.artifacts_directory.resolve(), args.output)
        report = verifier.report
        report = verifier.execute()
    except Exception as error:
        report = {**report, 'status': 'FAIL' if sys.platform == 'darwin' else 'REFUSED', 'errorCode': str(error) if isinstance(error, RuntimeError) else type(error).__name__}
    report['sourceSha256'] = {'installation': digest(Path(__file__)), 'environmentDecorator': digest(BASE / 'smoke-system-path.mjs'),
                            'existingSmoke': digest(DESKTOP / 'scripts/xray/tests/product-package-smoke.mjs')}
    report['limitations'] = ['Only task-directory installation; /Applications is untouched', 'No quarantine removal, Gatekeeper assessment, Developer ID or notarization acceptance',
                            'No system Node on the product PATH; the test harness still uses an absolute pinned Node', 'Browser matrices and upgrade/rollback are separate follow-up gates']
    output = args.output.resolve()
    need(output.is_relative_to(ROOT / 'scripts/xray-cross-platform'), 'TASK_EVIDENCE_PATH_REQUIRED')
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(portable(report), indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    print(json.dumps({'status': report['status'], 'checks': report.get('checks', []), 'cleanupErrors': report.get('cleanupErrors', [])}))
    return 0 if report['status'] == 'PASS_MAC_DIRECTORY_INSTALLATION' else 2


if __name__ == '__main__':
    raise SystemExit(main())
