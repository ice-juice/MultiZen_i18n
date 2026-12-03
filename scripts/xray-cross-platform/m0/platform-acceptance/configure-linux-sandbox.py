"""Configure one pinned Electron SUID helper only on ephemeral GitHub-hosted Linux.

No global user-namespace policy changes and no --no-sandbox. The privileged child
opens the validated helper with O_NOFOLLOW and modifies only that file descriptor.
"""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import platform
import stat
import subprocess
import sys

BASE = Path(__file__).absolute().parent
ROOT = BASE.parents[3]
HELPER_RELATIVE = '.runtime/ci-electron-33.4.11/node_modules/electron/dist/chrome-sandbox'
ELECTRON_RELATIVE = '.runtime/ci-electron-33.4.11/node_modules/electron/dist/electron'


def demand(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def check_context(env):
    demand(sys.platform == 'linux', 'LINUX_ONLY')
    demand(os.geteuid() != 0, 'ORDINARY_RUNNER_USER_REQUIRED')
    demand(env.get('GITHUB_ACTIONS') == 'true', 'GITHUB_ACTIONS_REQUIRED')
    demand(env.get('RUNNER_OS') == 'Linux', 'LINUX_RUNNER_REQUIRED')
    demand(env.get('RUNNER_ENVIRONMENT') == 'github-hosted', 'EPHEMERAL_GITHUB_HOSTED_RUNNER_REQUIRED')
    demand(env.get('GITHUB_RUN_ID', '').isdigit(), 'GITHUB_RUN_ID_REQUIRED')
    demand(env.get('GITHUB_RUN_ATTEMPT', '').isdigit(), 'GITHUB_RUN_ATTEMPT_REQUIRED')
    workspace = Path(env.get('GITHUB_WORKSPACE', '/nonexistent')).absolute()
    demand(workspace == ROOT and workspace.resolve(strict=True) == ROOT, 'CHECKOUT_ROOT_MISMATCH')
    demand(platform.machine() in ('x86_64', 'aarch64', 'arm64'), 'UNSUPPORTED_NATIVE_MACHINE')


def regular_file(path, trusted_root):
    """Reject symlinks in every target component and multi-link files before sudo."""
    demand(path.is_relative_to(trusted_root), 'PATH_OUTSIDE_PRIVATE_RUNTIME')
    demand(trusted_root.resolve(strict=True) == trusted_root, 'PRIVATE_RUNTIME_SYMLINK')
    relative = path.relative_to(trusted_root)
    current = trusted_root
    for index, component in enumerate(relative.parts):
        demand(component not in ('..', '.'), 'INVALID_PATH_COMPONENT')
        current = current / component
        observed = current.lstat()
        demand(not stat.S_ISLNK(observed.st_mode), 'SYMLINK_COMPONENT_REJECTED')
        if index + 1 != len(relative.parts):
            demand(stat.S_ISDIR(observed.st_mode), 'NON_DIRECTORY_ANCESTOR')
    demand(path.resolve(strict=True) == path, 'RESOLVED_PATH_MISMATCH')
    observed = path.lstat()
    demand(stat.S_ISREG(observed.st_mode), 'REGULAR_FILE_REQUIRED')
    demand(observed.st_nlink == 1, 'MULTIPLE_LINKS_REJECTED')
    return observed


def digest(path):
    value = hashlib.sha256()
    with path.open('rb') as stream:
        while block := stream.read(1024 * 1024):
            value.update(block)
    return value.hexdigest()


def metadata(path, observed):
    return {'sha256': digest(path), 'uid': observed.st_uid, 'gid': observed.st_gid, 'mode': oct(stat.S_IMODE(observed.st_mode)), 'links': observed.st_nlink, 'device': observed.st_dev, 'inode': observed.st_ino, 'bytes': observed.st_size}


PRIVILEGED_OPERATION = r'''
import hashlib, json, os, pathlib, stat, sys
path, root = map(pathlib.Path, sys.argv[1:3])
expected = json.loads(sys.argv[3])
assert os.geteuid() == 0
assert int(os.environ.get('SUDO_UID', '-1')) == expected['requestingUid']
assert root.resolve(strict=True) == root and path.is_relative_to(root)
current = root
for piece in path.relative_to(root).parts:
    current = current / piece
    assert not stat.S_ISLNK(current.lstat().st_mode)
assert path.resolve(strict=True) == path
fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
try:
    before = os.fstat(fd)
    assert stat.S_ISREG(before.st_mode) and before.st_nlink == 1
    assert (before.st_dev, before.st_ino, before.st_size) == (expected['device'], expected['inode'], expected['bytes'])
    assert before.st_uid in (0, expected['requestingUid'])
    with os.fdopen(os.dup(fd), 'rb') as stream:
        digest = hashlib.sha256()
        while True:
            block = stream.read(1024 * 1024)
            if not block:
                break
            digest.update(block)
        checksum = digest.hexdigest()
    assert checksum == expected['sha256']
    os.fchown(fd, 0, 0)
    os.fchmod(fd, 0o4755)
    after = os.fstat(fd)
    assert after.st_uid == after.st_gid == 0 and stat.S_IMODE(after.st_mode) == 0o4755
    print(json.dumps({'uid': after.st_uid, 'gid': after.st_gid, 'mode': oct(stat.S_IMODE(after.st_mode)), 'device': after.st_dev, 'inode': after.st_ino}))
finally:
    os.close(fd)
'''


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--runtime-report', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    report = {'schemaVersion': 1, 'status': 'REFUSED', 'startedAtUtc': datetime.datetime.now(datetime.timezone.utc).isoformat(), 'scope': 'M0 ephemeral GitHub-hosted CI sandbox preparation only', 'sandboxBypassed': False, 'globalUserNamespacePolicyChanged': False, 'onlyOneHelperTargeted': True, 'appImageInstallationVerified': False}
    phase = 'ci-context'
    try:
        check_context(os.environ)
        report.update({'platformKey': 'linux-' + ('x64' if platform.machine() == 'x86_64' else 'arm64'), 'sourceCommit': os.environ.get('GITHUB_SHA'), 'runId': os.environ['GITHUB_RUN_ID'], 'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'], 'runnerEnvironment': os.environ['RUNNER_ENVIRONMENT']})
        phase = 'pinned-runtime-and-helper'
        prepared = json.loads(args.runtime_report.read_text(encoding='utf-8'))
        demand(prepared.get('result') == 'PASS' and prepared.get('electronVersion') == '33.4.11', 'PINNED_ELECTRON_PREPARATION_REQUIRED')
        demand(prepared.get('relativeExecutable') == ELECTRON_RELATIVE, 'PREPARED_ELECTRON_PATH_MISMATCH')
        demand(prepared.get('buildNode', {}).get('platform') == 'linux', 'PREPARED_PLATFORM_MISMATCH')
        expected_arch = 'x64' if platform.machine() == 'x86_64' else 'arm64'
        demand(prepared.get('buildNode', {}).get('arch') == expected_arch, 'PREPARED_ARCH_MISMATCH')
        helper = BASE / HELPER_RELATIVE
        electron = BASE / ELECTRON_RELATIVE
        private_root = BASE / '.runtime/ci-electron-33.4.11'
        observed = regular_file(helper, private_root)
        regular_file(electron, private_root)
        demand(digest(electron) == prepared.get('electronSha256'), 'PREPARED_ELECTRON_HASH_MISMATCH')
        before = metadata(helper, observed)
        expected = prepared.get('linuxSandboxHelper', {})
        demand(expected.get('relativePath') == HELPER_RELATIVE and expected.get('sha256') == before['sha256'], 'PREPARED_HELPER_HASH_OR_PATH_MISMATCH')
        with helper.open('rb') as stream:
            header = stream.read(64)
        demand(len(header) == 64 and header[:6] == b'\x7fELF\x02\x01', 'EXPECTED_ELF64_LE_HELPER_REQUIRED')
        demand(int.from_bytes(header[18:20], 'little') == (62 if expected_arch == 'x64' else 183), 'HELPER_ELF_ARCH_MISMATCH')
        report.update({'helper': HELPER_RELATIVE, 'electronSha256': prepared['electronSha256'], 'before': before})
        phase = 'single-helper-privilege-change'
        identity = {**before, 'requestingUid': os.geteuid()}
        result = subprocess.run(['/usr/bin/sudo', '-n', '--', '/usr/bin/python3', '-I', '-c', PRIVILEGED_OPERATION, str(helper), str(private_root), json.dumps(identity)], capture_output=True, text=True, timeout=20)
        report['privilegedExitCode'] = result.returncode
        if result.returncode:
            report['privilegedDiagnostic'] = result.stderr[-1600:].replace(str(ROOT), '<checkout>')
        demand(result.returncode == 0, 'EXACT_HELPER_CONFIGURATION_FAILED')
        phase = 'post-change-verification'
        after = metadata(helper, regular_file(helper, private_root))
        demand((after['device'], after['inode'], after['bytes']) == (before['device'], before['inode'], before['bytes']), 'HELPER_IDENTITY_CHANGED')
        demand(after['sha256'] == before['sha256'], 'HELPER_BYTES_CHANGED')
        demand(after['uid'] == after['gid'] == 0 and after['mode'] == '0o4755', 'HELPER_PERMISSION_VERIFICATION_FAILED')
        report.update({'status': 'PASS_CI_SANDBOX_HELPER', 'after': after, 'contentUnchanged': True, 'privilegedTargetCount': 1})
    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as error:
        report.update({'phase': phase, 'errorType': type(error).__name__})
        if isinstance(error, RuntimeError):
            report['reasonCode'] = str(error)
        if phase in ('single-helper-privilege-change', 'post-change-verification'):
            report['status'] = 'FAIL'
    report['scriptSha256'] = digest(Path(__file__))
    report['finishedAtUtc'] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    report['limitations'] = ['Only the freshly downloaded official Electron CI helper is configured', 'The subsequent real Electron storage probe must still pass with sandbox enabled', 'No global userns policy change and no AppImage/installer acceptance is implied']
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    print(json.dumps(report))
    return 0 if report['status'] == 'PASS_CI_SANDBOX_HELPER' else 2


if __name__ == '__main__':
    raise SystemExit(main())
