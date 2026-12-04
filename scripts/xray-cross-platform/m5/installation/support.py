"""Pure AppImage ownership/format guards, shared by native code and logic tests."""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import uuid

TARGETS = {'linux-x64': ('x86_64', '22.04', 62), 'linux-arm64': ('aarch64', '24.04', 183)}
FORBIDDEN = {'--no-sandbox', '--disable-setuid-sandbox', '--disable-seccomp-filter-sandbox',
             '--disable-namespace-sandbox', '--disable-gpu-sandbox', '--no-zygote-sandbox'}


def need(value, code):
    if not value: raise RuntimeError(code)


def digest(path):
    value = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''): value.update(block)
    return value.hexdigest()


def read(path):
    need(Path(path).stat().st_size <= 4 * 1024 * 1024, 'BOUNDED_JSON_REQUIRED')
    return json.loads(Path(path).read_text(encoding='utf-8'))


def path_in(root, path):
    need('..' not in Path(path).parts and '..' not in Path(root).parts, 'PATH_TRAVERSAL_REFUSED')
    root, path = Path(root).absolute(), Path(path).absolute()
    need(path.is_relative_to(root) and path != root, 'OWNED_PATH_REQUIRED')
    for current in [root, *[p for p in reversed(path.parents) if p.is_relative_to(root) and p != root], path]:
        need(not current.is_symlink(), 'PATH_SYMLINK_REFUSED')
    return path


def candidate_path(root, value):
    need(isinstance(value, str) and value and '\\' not in value and ':' not in value
         and not value.startswith('/') and all(p not in ('', '.', '..') for p in value.split('/')), 'PORTABLE_CANDIDATE_PATH_REQUIRED')
    return path_in(root / 'apps/desktop/release', root / value)


def elf(path, target, appimage=False):
    with Path(path).open('rb') as stream: header = stream.read(64)
    need(target in TARGETS and header[:6] == b'\x7fELF\x02\x01' and len(header) >= 64
         and int.from_bytes(header[18:20], 'little') == TARGETS[target][2], 'NATIVE_ELF_REQUIRED')
    if appimage: need(header[8:11] == b'AI\x02', 'TYPE2_APPIMAGE_REQUIRED')


def unescape_mount(value):
    need(not re.search(r'\\(?!040|011|012|134)', value), 'INVALID_MOUNT_ESCAPE')
    return re.sub(r'\\(040|011|012|134)', lambda m: chr(int(m.group(1), 8)), value)


def mounts(text):
    need(len(text) <= 2 * 1024 * 1024, 'MOUNT_TABLE_TOO_LARGE')
    result = []
    for line in text.splitlines():
        parts = line.split(); need(parts.count('-') == 1, 'INVALID_MOUNT_TABLE')
        split = parts.index('-'); need(split >= 6 and len(parts) == split + 4, 'INVALID_MOUNT_TABLE')
        need(parts[0].isdigit() and parts[1].isdigit(), 'INVALID_MOUNT_ID')
        result.append({'id': int(parts[0]), 'parentId': int(parts[1]), 'device': parts[2], 'root': unescape_mount(parts[3]),
                       'mountpoint': unescape_mount(parts[4]), 'options': sorted(parts[5].split(',')),
                       'fstype': parts[split + 1], 'source': unescape_mount(parts[split + 2]),
                       'superOptions': sorted(parts[split + 3].split(','))})
    need(len({row['id'] for row in result}) == len(result), 'DUPLICATE_MOUNT_ID')
    return result


def owned_mount(table, mountpoint, temp_root, before_ids):
    path, parent = PurePosixPath(mountpoint), PurePosixPath(temp_root)
    need(path.parent == parent and re.fullmatch(r'\.mount_[A-Za-z0-9_.-]{6,80}', path.name), 'RUNTIME_MOUNT_OUTSIDE_OWNED_TEMPDIR')
    rows = [row for row in table if row['mountpoint'] == str(path)]
    need(len(rows) == 1, 'EXACT_MOUNT_NOT_UNIQUE')
    row = rows[0]
    need(row['id'] not in before_ids and row['root'] == '/' and row['fstype'].startswith('fuse'), 'NEW_APPIMAGE_FUSE_MOUNT_REQUIRED')
    need({'ro', 'nosuid', 'nodev'}.issubset(row['options']) and 'noexec' not in row['options'], 'READONLY_EXECUTABLE_NOSUID_MOUNT_REQUIRED')
    return row


def same_mount(expected, current):
    need(expected == current, 'OWNED_MOUNT_IDENTITY_CHANGED')


def process_stat(text):
    close = text.rfind(')'); need(close > 0, 'PROCESS_STAT_INVALID')
    values = text[close + 2:].split(); need(len(values) >= 20, 'PROCESS_STAT_INVALID')
    return {'pid': int(text[:text.find(' ')]), 'state': values[0], 'parentPid': int(values[1]),
            'group': int(values[2]), 'session': int(values[3]), 'start': values[19]}


def process_identity(pid):
    directory = Path('/proc') / str(pid)
    row = process_stat((directory / 'stat').read_text())
    executable = (directory / 'exe').stat()
    row.update(executable=os.readlink(directory / 'exe'), device=executable.st_dev, inode=executable.st_ino,
               uid=directory.stat().st_uid)
    return row


def same_process(saved):
    try: row = process_identity(saved['pid'])
    except (FileNotFoundError, ProcessLookupError): return False
    return row['state'] not in ('Z', 'X') and all(row[key] == saved[key] for key in ('pid', 'start', 'device', 'inode', 'uid'))


def audit_desktop(text, executable_name):
    need(len(text) <= 65536 and re.fullmatch(r'[A-Za-z0-9@._-]+', executable_name), 'DESKTOP_INPUT_INVALID')
    lines = text.splitlines()
    need(lines.count('[Desktop Entry]') == 1 and [v for v in lines if v.startswith('Exec=')] == ['Exec=AppRun -- %U'], 'SAFE_DESKTOP_EXEC_REQUIRED')
    need(text.count('%U') == 1 and not any(flag in text for flag in FORBIDDEN), 'DESKTOP_SANDBOX_BYPASS_OR_DUPLICATE_URL')
    return {'exec': 'AppRun -- %U', 'urlPlaceholderCount': 1, 'sandboxDisableSwitch': False}


def expected_apprun(template, executable_name):
    need(re.fullmatch(r'[A-Za-z0-9@._-]+', executable_name), 'APPIMAGE_EXECUTABLE_NAME_INVALID')
    marker = '\n{{if .EulaFile}}\n'; need(template.count(marker) == 1, 'PINNED_APPRUN_TEMPLATE_CHANGED')
    # The production config has no EULA. Go text/template omits that entire
    # final conditional; preserve exactly the surrounding source newlines.
    prefix, tail = template.split(marker)
    need(tail.endswith('{{end}}'), 'PINNED_APPRUN_TEMPLATE_END_CHANGED')
    rendered = prefix + '\n'
    rendered = rendered.replace('{{.ExecutableName}}', executable_name)
    need('{{' not in rendered and '}}' not in rendered, 'APPRUN_UNEXPANDED_TEMPLATE')
    return rendered.encode('utf-8')


def profile_name(run_id):
    value = uuid.UUID(run_id); need(value.version == 4 and str(value) == run_id, 'OWNED_RUN_UUID_REQUIRED')
    return 'multizen-xray-appimage-' + run_id


def policy_text(run_id, attach):
    need(isinstance(attach, str) and attach.startswith('/') and not any(c in attach for c in '\\"\n\r\0*?[]{}')
         and all(p not in ('', '.', '..') for p in attach.split('/')[1:]), 'EXACT_QUOTABLE_ATTACH_PATH_REQUIRED')
    return 'abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile ' + profile_name(run_id) + ' "' + attach + '" flags=(unconfined) {\n  userns,\n}\n'


def compare_payload(source, mounted, executable_name):
    original, actual = {v['path']: v for v in source}, {v['path']: v for v in mounted}
    need(all(actual.get(name) == row for name, row in original.items()), 'MOUNTED_PAYLOAD_DIFFERS_FROM_CANDIDATE')
    extra = sorted(set(actual) - set(original))
    allowed = {'AppRun', '.DirIcon', executable_name + '.desktop', executable_name + '.png', executable_name + '.svg', 'usr'}
    need(all(name in allowed or name.startswith('usr/') for name in extra), 'UNEXPECTED_APPIMAGE_EXTRA_FILE')
    need('AppRun' in extra and executable_name + '.desktop' in extra, 'APPIMAGE_LAUNCHER_FILES_MISSING')
    return [actual[name] for name in extra]
