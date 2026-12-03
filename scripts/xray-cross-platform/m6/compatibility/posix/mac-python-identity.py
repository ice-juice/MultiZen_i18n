"""Observe one fixed Python launch using the signed helper's read-only process API.

No Keychain configuration, item, secret, application, or lease is accessed.
"""
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import stat
import subprocess
import sys


def require(value, code):
    if not value:
        raise RuntimeError(code)


def fingerprint(path):
    path = Path(path)
    require(path.is_absolute() and path.resolve() == path, 'PYTHON_IMAGE_CANONICAL_PATH_REQUIRED')
    before = path.lstat()
    require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and before.st_mode & 0o022 == 0, 'PYTHON_IMAGE_REGULAR_PROTECTED_FILE_REQUIRED')
    digest = hashlib.sha256()
    with path.open('rb') as source:
        for block in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(block)
    after = path.lstat()
    require((before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_mode, before.st_nlink) ==
            (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_mode, after.st_nlink), 'PYTHON_IMAGE_CHANGED_DURING_HASH')
    return {'path': str(path), 'sha256': digest.hexdigest()}


def actor_identity(value):
    require(value.get('status') == 'running', 'PYTHON_PROCESS_NOT_RUNNING')
    for name in ('pid', 'ppid', 'uid', 'pgid'):
        require(type(value.get(name)) is int and value[name] >= (0 if name == 'uid' else 1), 'PYTHON_PROCESS_IDENTITY_REQUIRED')
    require(isinstance(value.get('start'), str) and re.fullmatch(r'[1-9][0-9]*', value['start']), 'PYTHON_PROCESS_START_REQUIRED')
    require(isinstance(value.get('executable'), str), 'PYTHON_PROCESS_EXECUTABLE_REQUIRED')
    return {name: value[name] for name in ('status', 'pid', 'ppid', 'uid', 'pgid', 'start', 'executable')}


def observe(helper, helper_sha):
    require(fingerprint(helper)['sha256'] == helper_sha, 'PYTHON_PROBE_HELPER_CHANGED')
    result = subprocess.run([str(helper), 'process', str(os.getpid())], stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5, check=True)
    require(len(result.stdout) <= 65536, 'PYTHON_PROBE_OUTPUT_LIMIT')
    actor = actor_identity(json.loads(result.stdout))
    require(actor['pid'] == os.getpid() and actor['ppid'] == os.getppid() and actor['uid'] == os.getuid(), 'PYTHON_PROBE_SELF_IDENTITY')
    return actor


def probe(helper, helper_sha, expected_launcher=None):
    require(sys.platform == 'darwin' and os.getuid() == os.geteuid() and os.getuid() > 0, 'NATIVE_PYTHON_IDENTITY_REQUIRED')
    require(re.fullmatch(r'[a-f0-9]{64}', helper_sha), 'PYTHON_PROBE_HELPER_HASH_REQUIRED')
    launcher = fingerprint(os.path.realpath(sys.executable))
    if expected_launcher is not None:
        require(launcher['path'] == expected_launcher, 'FIXED_PYTHON_LAUNCHER_CHANGED')
    first = observe(helper, helper_sha)
    runtime = fingerprint(first['executable'])
    second = observe(helper, helper_sha)
    require(first == second, 'PYTHON_PROBE_PROCESS_CHANGED')
    require(fingerprint(launcher['path']) == launcher and fingerprint(runtime['path']) == runtime, 'PYTHON_PROBE_IMAGE_CHANGED')
    return {'schemaVersion': 1, 'kind': 'M6_NATIVE_PYTHON_IDENTITY_PROBE', 'status': 'PASS_NATIVE_PYTHON_IDENTITY_PROBE',
        'launcher': launcher, 'runtime': runtime, 'observations': [first, second],
        'helperSha256': helper_sha, 'probeSha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        'platform': sys.platform, 'machine': platform.machine(), 'keychainAccessed': False,
        **({'expectedLauncher': expected_launcher} if expected_launcher is not None else {})}


def verify_binding(binding, launcher, helper_sha, uid):
    require(binding.get('kind') == 'M6_PYTHON_LAUNCHER_RUNTIME_BINDING' and binding.get('schemaVersion') == 1, 'PYTHON_BINDING_REQUIRED')
    require(binding['launcher']['path'] == launcher, 'PYTHON_LAUNCHER_BINDING_CHANGED')
    require(fingerprint(launcher) == binding['launcher'] and fingerprint(binding['runtime']['path']) == binding['runtime'], 'PYTHON_IMAGE_BYTES_CHANGED')
    require(len(binding['probes']) == 2, 'TWO_FIXED_PYTHON_PROBES_REQUIRED')
    witnesses = []
    for index, proof in enumerate(binding['probes']):
        require(proof['kind'] == 'M6_NATIVE_PYTHON_IDENTITY_PROBE' and proof['status'] == 'PASS_NATIVE_PYTHON_IDENTITY_PROBE' and proof['keychainAccessed'] is False, 'PYTHON_PROBE_REQUIRED')
        require(proof['launcher'] == binding['launcher'] and proof['runtime'] == binding['runtime'], 'PYTHON_PROBE_IMAGES_CHANGED')
        require(proof['helperSha256'] == helper_sha and proof['probeSha256'] == hashlib.sha256(Path(__file__).read_bytes()).hexdigest(), 'PYTHON_PROBE_SOURCE_CHANGED')
        require(proof['platform'] == 'darwin' and proof['machine'] == platform.machine(), 'PYTHON_PROBE_MACHINE_CHANGED')
        require(proof.get('expectedLauncher') == (None if index == 0 else launcher), 'FIXED_PYTHON_PROBE_INVOCATION_CHANGED')
        require(len(proof['observations']) == 2, 'TWO_KERNEL_OBSERVATIONS_REQUIRED')
        first, second = map(actor_identity, proof['observations'])
        require(first == second and first['uid'] == uid and first['executable'] == binding['runtime']['path'], 'PYTHON_PROBE_IDENTITY_CHANGED')
        witnesses.append(first)
    require(witnesses[0]['ppid'] == witnesses[1]['ppid'] and
            (witnesses[0]['pid'], witnesses[0]['start']) != (witnesses[1]['pid'], witnesses[1]['start']), 'FIXED_LAUNCHER_PROBE_NOT_REEXECUTED')
    return binding['runtime']['path']


if __name__ == '__main__':
    try:
        require(len(sys.argv) in (3, 4), 'FIXED_PYTHON_PROBE_ARGUMENTS_REQUIRED')
        print(json.dumps(probe(sys.argv[1], sys.argv[2], sys.argv[3] if len(sys.argv) == 4 else None)))
    except Exception as error:
        print(json.dumps({'status': 'FAIL_NATIVE_PYTHON_IDENTITY_PROBE',
            'error': str(error) if type(error) is RuntimeError else type(error).__name__}), file=sys.stderr)
        raise SystemExit(2)
