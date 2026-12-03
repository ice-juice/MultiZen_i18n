"""Read-only native Linux prerequisites. Never product/M5 acceptance or policy setup."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import re
import stat
import subprocess
import sys
import tempfile
import uuid

BASE = Path(__file__).resolve().parent
ROOT = BASE.parents[3]
TARGETS = {'linux-x64': {'runner': 'ubuntu-22.04', 'machine': 'x86_64', 'ubuntu': '22.04'},
           'linux-arm64': {'runner': 'ubuntu-24.04-arm', 'machine': 'aarch64', 'ubuntu': '24.04'}}
SOURCES = ['.github/workflows/xray-linux-environment.yml', '.github/workflows/xray-m0.yml',
           'scripts/xray-cross-platform/m5/linux/capabilities.py', 'scripts/xray-cross-platform/m5/linux/test_capabilities.py',
           'scripts/xray-cross-platform/m5/linux/apparmor-policy.py', 'scripts/xray-cross-platform/m5/linux/apparmor-checkpoint.py',
           'scripts/xray-cross-platform/m5/linux/sandbox-helpers.py', 'scripts/xray-cross-platform/m5/linux/desktop-session.py',
           'apps/desktop/resources/linux/install-apparmor-profile.sh', 'apps/desktop/src/main/linuxSandbox.ts']

# The sudo child is deliberately self-contained and accepts no caller paths or
# commands. It only opens fixed OS files read-only, stats and enumerates the
# documented AppArmor kernel policy directory, then prints bounded JSON.
READ_ONLY_SECURITYFS = r'''
import hashlib, json, os, pathlib, re, stat, sys
assert sys.platform == 'linux' and os.geteuid() == 0
BASE = pathlib.Path('/sys/kernel/security/apparmor')
NAME = 'multizen-cloakbrowser'

def text(path, maximum=8192):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NONBLOCK)
        try: data = os.read(fd, maximum + 1)
        finally: os.close(fd)
        if len(data) > maximum: return {'status': 'too-large'}
        return {'status': 'readable', 'value': data.decode('utf-8').strip(), 'sha256': hashlib.sha256(data).hexdigest()}
    except FileNotFoundError: return {'status': 'absent'}
    except OSError as error: return {'status': 'unreadable', 'errno': error.errno}
    except UnicodeError: return {'status': 'invalid-text'}

def metadata(path):
    try:
        item = pathlib.Path(path).lstat()
        kind = 'link' if stat.S_ISLNK(item.st_mode) else 'directory' if stat.S_ISDIR(item.st_mode) else 'file' if stat.S_ISREG(item.st_mode) else 'special'
        return {'status': 'present', 'type': kind, 'uid': item.st_uid, 'gid': item.st_gid,
                'mode': stat.S_IMODE(item.st_mode), 'device': item.st_dev, 'inode': item.st_ino}
    except FileNotFoundError: return {'status': 'absent'}
    except OSError as error: return {'status': 'unreadable', 'errno': error.errno}

report = {'schemaVersion': 1, 'readOnly': True, 'effectiveUid': os.geteuid(),
          'requestingUid': os.environ.get('SUDO_UID'), 'rootLabel': text('/proc/self/attr/current'),
          'revisionBefore': text(BASE / 'revision', 64),
          'namespaceMask': text(BASE / 'features/namespaces/mask'),
          'profileFile': metadata('/etc/apparmor.d/multizen-cloakbrowser'),
          'profileDirectory': metadata('/etc/apparmor.d'),
          'abi4': text('/etc/apparmor.d/abi/4.0', 1024 * 1024)}
report['policyValues'] = {'apparmorHashPolicy': text('/sys/module/apparmor/parameters/hash_policy'),
                          'apparmorEnabled': text('/sys/module/apparmor/parameters/enabled')}
# ABI contents are not an artifact: retain only readability and content hash.
report['abi4'].pop('value', None)
profiles = text(BASE / 'profiles', 2 * 1024 * 1024)
if profiles['status'] == 'readable':
    rows = profiles.pop('value').splitlines()
    parsed = [re.fullmatch(r'(.+) \(([^()]+)\)', line) for line in rows]
    profiles['parseComplete'] = all(parsed)
    profiles['count'] = len(rows)
    profiles['canonicalMatches'] = [{'name': item.group(1), 'mode': item.group(2)} for item in parsed if item and (item.group(1) == NAME or item.group(1).startswith(NAME + '//'))]
report['profiles'] = profiles
fields = ('name', 'mode', 'attach', 'sha256')
policy = {'status': 'unreadable', 'count': 0, 'completeSamples': 0, 'canonicalPolicyCount': 0,
          'fields': {field: {'readable': 0, 'absent': 0, 'unreadable': 0} for field in fields}, 'samples': []}
try:
    directories = list((BASE / 'policy/profiles').iterdir())
    if len(directories) > 4096: raise RuntimeError('policy-directory-limit')
    policy['status'] = 'readable'; policy['count'] = len(directories)
    for directory in sorted(directories, key=lambda value: value.name):
        values = {field: text(directory / field) for field in fields}
        for field, value in values.items():
            policy['fields'][field]['readable' if value['status'] == 'readable' else 'absent' if value['status'] == 'absent' else 'unreadable'] += 1
        complete = all(value['status'] == 'readable' for value in values.values()) and bool(re.fullmatch(r'[0-9a-f]{64}', values['sha256'].get('value', '')))
        policy['completeSamples'] += int(complete)
        canonical = values['name'].get('value') == NAME
        policy['canonicalPolicyCount'] += int(canonical)
        if len(policy['samples']) < 3 or canonical:
            sample = {'directory': directory.name, 'complete': complete, 'fields': {}}
            for field, value in values.items():
                sample['fields'][field] = {key: content for key, content in value.items() if key != 'value'}
                if value['status'] == 'readable':
                    sample['fields'][field]['value'] = value['value'][:256]
                    sample['fields'][field]['valueTruncated'] = len(value['value']) > 256
            policy['samples'].append(sample)
except FileNotFoundError: policy['status'] = 'absent'
except OSError as error: policy.update(status='unreadable', errno=error.errno)
except RuntimeError as error: policy.update(status='incomplete', reasonCode=str(error))
report['policyInterface'] = policy
versions = BASE / 'features/policy/versions'
try:
    entries = list(versions.iterdir())
    if len(entries) > 64: raise RuntimeError('policy-version-limit')
    report['kernelPolicyVersions'] = {'status': 'readable', 'versions': {entry.name: text(entry, 128) for entry in entries}}
except FileNotFoundError: report['kernelPolicyVersions'] = {'status': 'absent'}
except OSError as error: report['kernelPolicyVersions'] = {'status': 'unreadable', 'errno': error.errno}
except RuntimeError: report['kernelPolicyVersions'] = {'status': 'incomplete'}
report['revisionAfter'] = text(BASE / 'revision', 64)
print(json.dumps(report, separators=(',', ':')))
'''


def need(value, code):
    if not value: raise RuntimeError(code)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def digest(path):
    return sha(Path(path).read_bytes())


def portable(value):
    if isinstance(value, str): return value.replace(str(ROOT), '<repo>')
    if isinstance(value, list): return [portable(item) for item in value]
    if isinstance(value, dict): return {key: portable(item) for key, item in value.items()}
    return value


def read_value(path):
    try: return {'status': 'readable', 'value': Path(path).read_text(encoding='utf-8').strip()}
    except FileNotFoundError: return {'status': 'absent'}
    except OSError as error: return {'status': 'unreadable', 'errno': error.errno}


def run(argv, *, data=None, timeout=15, maximum=1024 * 1024):
    with tempfile.TemporaryFile() as stdout, tempfile.TemporaryFile() as stderr:
        try:
            result = subprocess.run(argv, cwd=ROOT, input=data, stdout=stdout, stderr=stderr, timeout=timeout, check=False)
            record = {'exitCode': result.returncode, 'timedOut': False}
        except subprocess.TimeoutExpired:
            record = {'exitCode': None, 'timedOut': True}
        stdout.seek(0, os.SEEK_END); total = stdout.tell(); stdout.seek(0)
        content = stdout.read(maximum + 1)
        stderr.seek(0, os.SEEK_END); error_total = stderr.tell(); stderr.seek(max(0, error_total - 8192))
        record.update(stdoutBytes=total, stdoutTruncated=total > maximum, stderrTruncated=error_total > 8192,
                      stderr=stderr.read(8192).decode('utf-8', errors='replace'))
        need(not record['stdoutTruncated'], 'READ_ONLY_COMMAND_OUTPUT_TOO_LARGE')
        return record, content


def git_text(arguments):
    record, data = run(['git', *arguments])
    need(record['exitCode'] == 0 and not record['timedOut'], 'READ_ONLY_GIT_COMMAND_FAILED')
    return data.decode('utf-8').strip()


def valid_commit(commit, object_format):
    return object_format in ('sha1', 'sha256') and bool(re.fullmatch(r'[0-9a-f]{' + str(40 if object_format == 'sha1' else 64) + r'}', commit))


def native_context(target):
    need(sys.platform == 'linux' and os.geteuid() != 0, 'ORDINARY_NATIVE_LINUX_REQUIRED')
    need(os.environ.get('GITHUB_ACTIONS') == 'true' and os.environ.get('RUNNER_OS') == 'Linux'
         and os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted', 'DISPOSABLE_GITHUB_LINUX_RUNNER_REQUIRED')
    need(os.environ.get('GITHUB_RUN_ID', '').isdigit() and os.environ.get('GITHUB_RUN_ATTEMPT', '').isdigit(), 'CI_RUN_IDENTITY_REQUIRED')
    need(Path(os.environ.get('GITHUB_WORKSPACE', '/nonexistent')).resolve(strict=True) == ROOT, 'CHECKOUT_ROOT_MISMATCH')
    need(platform.machine() == TARGETS[target]['machine'], 'NATIVE_TARGET_ARCH_MISMATCH')
    release = dict(line.split('=', 1) for line in Path('/etc/os-release').read_text(encoding='utf-8').splitlines() if '=' in line)
    need(release.get('ID', '').strip('"') == 'ubuntu' and release.get('VERSION_ID', '').strip('"') == TARGETS[target]['ubuntu'], 'DECLARED_NATIVE_UBUNTU_REQUIRED')
    commit, object_format = git_text(['rev-parse', 'HEAD']), git_text(['rev-parse', '--show-object-format'])
    need(valid_commit(commit, object_format) and commit == os.environ.get('GITHUB_SHA'), 'EXACT_CHECKOUT_COMMIT_REQUIRED')
    return {'platformKey': target, 'runnerLabel': TARGETS[target]['runner'], 'system': platform.system(),
            'machine': platform.machine(), 'ubuntuVersion': release['VERSION_ID'].strip('"'), 'kernelRelease': platform.release(),
            'kernelVersion': platform.version(), 'sourceCommit': commit, 'gitObjectFormat': object_format,
            'gitVersion': git_text(['--version']), 'runId': os.environ['GITHUB_RUN_ID'], 'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'],
            'imageOS': os.environ.get('ImageOS'), 'imageVersion': os.environ.get('ImageVersion'),
            'python': {'selection': 'preinstalled native runner Python; no setup-node or package installation',
                       'version': platform.python_version(), 'executable': sys.executable, 'sha256': digest(Path(sys.executable).resolve())}}


def frozen_sources():
    result = {}
    for name in SOURCES:
        data = (ROOT / name).read_bytes()
        record, committed = run(['git', 'show', 'HEAD:' + name], maximum=2 * 1024 * 1024)
        need(record['exitCode'] == 0 and not record['timedOut'] and committed == data, 'CHECKED_OUT_SOURCE_DIFFERS_FROM_COMMIT')
        result[name] = sha(data)
    return result


def policy_module():
    spec = importlib.util.spec_from_file_location('m5_capabilities_canonical_policy', BASE / 'apparmor-policy.py')
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    return module


def parser_probe(module):
    parser = Path('/usr/sbin/apparmor_parser')
    if not parser.exists(): return {'status': 'absent', 'syntax': {'status': 'not-run'}}
    actual = parser.resolve(strict=True); item = actual.stat()
    if not stat.S_ISREG(item.st_mode) or item.st_uid != 0 or item.st_mode & 0o022:
        return {'status': 'untrusted-owner-or-mode', 'syntax': {'status': 'not-run'}}
    version, output = run([str(parser), '--version'], maximum=65536)
    synthetic_data = ROOT.as_posix() + '/apps/desktop/release/network-acceptance/runs/' + str(uuid.uuid4()) + '/userData'
    body = module.canonical_text(module.attach_for_user_data(ROOT.as_posix(), synthetic_data)).encode('utf-8')
    syntax, _ = run([str(parser), '-Q', '-K'], data=body, maximum=65536)
    return {'status': 'present', 'path': str(actual), 'sha256': digest(actual),
            'version': {**version, 'stdout': output.decode('utf-8', errors='replace')},
            'syntax': {**syntax, 'status': 'accepted' if syntax['exitCode'] == 0 and not syntax['timedOut'] else 'rejected',
                       'canonicalTextSha256': sha(body), 'profileLoaded': False, 'parserCacheUsed': False,
                       'pathScope': 'Synthetic future UUID userData path; no directory or profile created'}}


def userns_route(values):
    clone, restricted = values['unprivilegedUsernsClone'], values['apparmorRestrictUserns']
    if clone.get('value') == '0': return 'clone-disabled'
    if clone['status'] not in ('readable', 'absent') or (clone['status'] == 'readable' and clone.get('value') != '1'): return 'unknown'
    if restricted.get('value') == '1': return 'apparmor-restricted'
    if restricted['status'] == 'absent' or restricted.get('value') == '0': return 'not-restricted-by-recorded-sysctls'
    return 'unknown'


def assess(report):
    values, root, parser = report['policyValues'], report.get('rootRead', {}), report['parser']
    route = userns_route(values)
    checks = []
    def check(name, passed): checks.append({'name': name, 'passed': bool(passed)})
    check('userns-clone-not-disabled-or-unknown', route not in ('clone-disabled', 'unknown'))
    maximum = values['maxUserNamespaces']
    check('positive-user-namespace-limit', maximum['status'] == 'readable' and maximum.get('value', '').isdigit() and int(maximum['value']) > 0)
    check('apparmor-enabled', values['apparmorEnabled'].get('value') == 'Y')
    # hash_policy may be root-readable only; the future root guard reads it in
    # that same context. Keep both observations without treating access denial as N.
    root_hash = root.get('policyValues', {}).get('apparmorHashPolicy', values['apparmorHashPolicy'])
    check('kernel-policy-hashing-enabled', root_hash.get('value') == 'Y')
    check('sudo-read-only-snapshot-completed', report['sudoRead']['exitCode'] == 0 and root.get('readOnly') is True and root.get('effectiveUid') == 0)
    check('root-policy-namespace-is-unconfined', root.get('rootLabel', {}).get('value') == 'unconfined')
    before, after = root.get('revisionBefore', {}), root.get('revisionAfter', {})
    check('kernel-revision-readable-and-stable', before.get('status') == after.get('status') == 'readable'
          and before.get('value', '').isdigit() and before.get('value') == after.get('value'))
    interface = root.get('policyInterface', {})
    check('kernel-profile-fields-observed-readable', interface.get('status') == 'readable' and interface.get('completeSamples', 0) > 0)
    loaded = root.get('profiles', {})
    check('live-profile-list-readable', loaded.get('status') == 'readable' and loaded.get('parseComplete') is True)
    check('canonical-profile-preexists-neither-file-nor-kernel', root.get('profileFile', {}).get('status') == 'absent'
          and loaded.get('canonicalMatches') == [] and interface.get('canonicalPolicyCount') == 0)
    directory = root.get('profileDirectory', {})
    check('root-owned-profile-directory', directory.get('status') == 'present' and directory.get('type') == 'directory'
          and directory.get('uid') == 0 and not (directory.get('mode', 0o777) & 0o022))
    check('kernel-userns-create-feature-advertised', 'userns_create' in root.get('namespaceMask', {}).get('value', '').split())
    check('abi4-file-readable', root.get('abi4', {}).get('status') == 'readable')
    check('trusted-parser-and-canonical-syntax-accepted', parser.get('status') == 'present' and parser.get('syntax', {}).get('status') == 'accepted')
    blockers = [row['name'] for row in checks if not row['passed']]
    required = route == 'apparmor-restricted'
    checkpoint = 'READY_FOR_SCOPED_PROFILE_LIFECYCLE_TEST' if required and not blockers else 'BLOCKED_ENVIRONMENT' if required or route in ('unknown', 'clone-disabled') else 'NOT_REQUIRED_CURRENT_POLICY'
    return {'status': 'BLOCKED_ENVIRONMENT' if blockers else 'PASS_READ_ONLY_ENVIRONMENT_CAPABILITIES',
            'usernsRoute': route, 'canonicalCheckpoint': {'status': checkpoint, 'requiredByCurrentPolicy': required,
                'readOnlyPreconditionsSatisfied': not blockers}, 'checks': checks, 'blockers': blockers,
            'interpretation': 'BLOCKED_ENVIRONMENT identifies missing observed prerequisites for this canonical checkpoint, not a failed product or a Linux support decision'}


def main(argv=None):
    arguments = argparse.ArgumentParser(description=__doc__)
    arguments.add_argument('--target', choices=sorted(TARGETS), required=True)
    arguments.add_argument('--output', type=Path, required=True)
    args = arguments.parse_args(argv)
    output = args.output.resolve()
    need(output.is_relative_to(ROOT / 'scripts/xray-cross-platform/evidence/m5') and output.suffix == '.json', 'M5_JSON_EVIDENCE_PATH_REQUIRED')
    output.parent.mkdir(parents=True, exist_ok=True)
    report = {'schemaVersion': 1, 'status': 'BLOCKED_ENVIRONMENT', 'platformKey': args.target,
              'scope': 'READ_ONLY_LINUX_ENVIRONMENT_CAPABILITIES', 'productAcceptance': False, 'm5Enabled': False,
              'packageInstallationPerformed': False, 'rootLockCreated': False, 'profileMutationPerformed': False,
              'sysctlMutationPerformed': False, 'sudoPurpose': 'Only fixed-path OS/securityfs reads; no root parser execution',
              'readOnlyWorkerSha256': sha(READ_ONLY_SECURITYFS.encode('utf-8'))}
    frozen = None
    try:
        report['native'] = native_context(args.target)
        frozen = frozen_sources(); report['sourceSha256'] = frozen
        policy = policy_module()
        policy.verify_installer((ROOT / policy.INSTALLER_RELATIVE).read_bytes())
        report['productionInstallerSha256'] = policy.INSTALLER_SHA256
        report['policyValues'] = {name: read_value(path) for name, path in [
            ('unprivilegedUsernsClone', '/proc/sys/kernel/unprivileged_userns_clone'),
            ('apparmorRestrictUserns', '/proc/sys/kernel/apparmor_restrict_unprivileged_userns'),
            ('maxUserNamespaces', '/proc/sys/user/max_user_namespaces'),
            ('apparmorEnabled', '/sys/module/apparmor/parameters/enabled'),
            ('apparmorHashPolicy', '/sys/module/apparmor/parameters/hash_policy')]}
        # Exactly one sudo call, limited to this in-memory read-only program.
        try:
            root_command, root_output = run(['/usr/bin/sudo', '-n', '--', '/usr/bin/python3', '-I', '-c', READ_ONLY_SECURITYFS], timeout=30)
        except OSError as error:
            root_command, root_output = {'exitCode': None, 'timedOut': False, 'stderr': '', 'errorType': type(error).__name__}, b''
        report['sudoRead'] = root_command
        (output.parent / 'root-readonly.log').write_text(portable(root_command['stderr']), encoding='utf-8')
        if root_command['exitCode'] == 0 and not root_command['timedOut']:
            report['rootRead'] = json.loads(root_output)
        report['parser'] = parser_probe(policy)
        (output.parent / 'parser-syntax.log').write_text(portable(report['parser'].get('syntax', {}).get('stderr', '')), encoding='utf-8')
        report.update(assess(report))
        need(frozen_sources() == frozen and git_text(['rev-parse', 'HEAD']) == report['native']['sourceCommit'], 'PROBE_SOURCE_OR_COMMIT_CHANGED')
        report['sourceUnchanged'] = True
    except Exception as error:
        report.update(status='BLOCKED_ENVIRONMENT', reasonCode=str(error) if isinstance(error, RuntimeError) else type(error).__name__)
        report['sourceUnchanged'] = False if isinstance(error, RuntimeError) and str(error) == 'PROBE_SOURCE_OR_COMMIT_CHANGED' else None
    report['limitations'] = ['No package installation, profile load/unload, root lock, sysctl write or global permission change',
        'Parser -Q -K only checks syntax; no user namespace, browser, keyring or product was launched',
        'Kernel field readability is sampled from existing profiles; a future task profile lifecycle still needs native validation',
        'Unrestricted sysctl policy does not prove that unprivileged user namespaces actually work',
        'This is not M5 product, sandbox, AppImage, minimum-OS, upgrade or release acceptance']
    output.write_text(json.dumps(portable(report), indent=2) + '\n', encoding='utf-8')
    print(json.dumps({'status': report['status'], 'scope': report['scope'], 'usernsRoute': report.get('usernsRoute'),
                      'checkpoint': report.get('canonicalCheckpoint'), 'blockers': report.get('blockers', []), 'reasonCode': report.get('reasonCode')}))
    return 0 if report['status'] == 'PASS_READ_ONLY_ENVIRONMENT_CAPABILITIES' else 2


if __name__ == '__main__':
    raise SystemExit(main())
