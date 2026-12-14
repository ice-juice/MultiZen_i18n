"""Owned native NSIS transitions. No manual uninstall, chmod, registry or DB writes."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
spec = importlib.util.spec_from_file_location('m4_owned_nsis', ROOT / 'scripts/xray-cross-platform/m4/installation/windows/run-windows.py')
W = importlib.util.module_from_spec(spec); spec.loader.exec_module(W)
need, read, write, digest = W.need, W.read, W.write, W.digest
STAGES = [('A-create', 'A'), ('B-upgrade', 'B'), ('A-rollback', 'A'), ('B-restored', 'B')]


def reference(path): return {'path': str(path), 'sha256': digest(path)}


def referenced(ref):
    path = W.no_links(ref['path']); need(path.is_file() and digest(path) == ref['sha256'], 'BOUND_INPUT_CHANGED')
    return read(path)


def context(value=None):
    W.check_context(os.environ, sys.platform, platform.machine(), ROOT, True)
    result = {key: os.environ[key] for key in ('GITHUB_SHA', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT')}
    need(os.environ.get('GITHUB_JOB') == 'product', 'SAME_NATIVE_PRODUCT_JOB_REQUIRED')
    need(subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip() == result['GITHUB_SHA'], 'SOURCE_COMMIT_CHANGED')
    if value is not None: need(value == result, 'INSTALLER_RUN_CONTEXT_CHANGED')
    return result


def account():
    shell = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    command = '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [Security.Principal.WindowsIdentity]::GetCurrent().User.Value'
    sid = subprocess.check_output([str(shell), '-NoProfile', '-NonInteractive', '-Command', command],
                                  env=W.clean_environment(os.environ), timeout=20, text=True).strip()
    need(re.fullmatch(r'S-1-[0-9-]+', sid), 'NATIVE_USER_SID_REQUIRED')
    profile = W.no_links(os.environ['USERPROFILE'])
    return {'sidSha256': hashlib.sha256(sid.encode()).hexdigest(), 'profileSha256': hashlib.sha256(str(profile).lower().encode()).hexdigest(),
            'scope': 'Same Windows account/profile; actual encrypted credential use is verified by installed applications'}


def no_running_product():
    shell = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    command = "$ErrorActionPreference='Stop'; if(@(Get-CimInstance Win32_Process -Filter \"Name='MultiZen.exe'\").Count){exit 23}"
    subprocess.run([str(shell), '-NoProfile', '-NonInteractive', '-Command', command], env=W.clean_environment(os.environ), check=True, timeout=20)


def protected_attributes(directory):
    """Observe Windows protection flags. Never clear them to force installation."""
    result = {}
    for row in W.inventory(directory):
        path = directory / row['path']; flags = getattr(path.lstat(), 'st_file_attributes', None)
        need(type(flags) is int, 'WINDOWS_FILE_ATTRIBUTES_UNOBSERVABLE')
        need(not flags & 0x400, 'REPARSE_POINT_REJECTED')
        result[row['path']] = flags & 7  # Read-only, hidden and system, not access times/archive bookkeeping.
    return result


def require_writable_installation(attributes):
    need(attributes and all(not flags & 1 for flags in attributes.values()), 'READONLY_INSTALLATION_REFUSED_NO_PROTECTION_OVERRIDE')


def directory_identity(path):
    path = W.no_links(path); item = path.stat(); need(path.is_dir(), 'OWNED_DATA_DIRECTORY_REQUIRED')
    return {'device': str(item.st_dev), 'inode': str(item.st_ino)}


def installed_registry(records, destination, version):
    expected = {(h, v, k) for h in ('HKCU', 'HKLM') for v in ('32', '64') for k in (W.INSTALL_KEY, W.UNINSTALL_KEY)}
    need(len(records) == 8 and {(r['hive'], r['view'], r['key']) for r in records} == expected, 'COMPLETE_REGISTRY_VIEWS_REQUIRED')
    W.validate_installed_registry(records, destination, 'MultiZen ' + version)
    need(all(row['values'].get('DisplayVersion') == version for row in records if row['exists'] and row['key'] == W.UNINSTALL_KEY), 'INSTALLED_SEMVER_MISMATCH')


def preparation(path):
    value = read(W.no_links(path)); context(value['context'])
    need(value['status'] == 'PASS_GENUINE_INSTALLER_PREPARATION', 'GENUINE_INSTALLERS_REQUIRED')
    need(value['oldBaselineUnchanged'] is True and referenced(value['oldBaselineInventoryBefore']) == referenced(value['oldBaselineInventoryAfter']), 'ORIGINAL_A_PACKAGE_CHANGED')
    for name, sha in value['sourceSha256'].items(): need(digest(W.no_links(ROOT / name)) == sha, 'INSTALLER_VERIFIER_SOURCE_CHANGED')
    for role in ('A', 'B'):
        item = value[role]; installer = W.no_links(item['installer']['path'])
        need(installer.parent == Path(item['sourceDirectory']).parent and installer.name == 'MultiZen-' + item['version'] + '-windows-x64-setup.exe', 'EXACT_ORIGINAL_INSTALLER_LOCATION_REQUIRED')
        need(installer.is_file() and digest(installer) == item['installer']['sha256'], 'FROZEN_INSTALLER_CHANGED')
        expected = referenced(item['inventory'])
        need(W.inventory(W.no_links(item['sourceDirectory'])) == expected, 'FROZEN_PRODUCT_PAYLOAD_CHANGED')
        need(digest(Path(item['sourceDirectory']) / 'resources/app-update.yml') == item['updaterConfiguration']['sha256'], 'FROZEN_UPDATER_CHANGED')
        referenced(item['input'])
    baseline = referenced(value['baselineBuild'])
    need(baseline['sourceCommit'] == '6ff86bcc19811531477c9e3edd3fbfb38cb40ca69e7bfe8b93ae56d6250a06ee' and baseline['sourceCodeUnchanged'] is True, 'GENUINE_A_SOURCE_REQUIRED')
    staging = baseline['staging']; need(digest(W.no_links(staging['marker'])) == staging['markerSha256'], 'BASELINE_OWNER_CHANGED')
    need(Path(staging['directory']).parent == W.no_links(os.environ['RUNNER_TEMP']) and Path(staging['checkout']).parent == Path(staging['directory']), 'PRIVATE_A_STAGING_REQUIRED')
    owner = read(Path(staging['marker']))
    need(owner['kind'] == 'M6_BASELINE_PRIVATE_STAGING' and owner['sourceCommit'] == baseline['sourceCommit']
         and owner['runId'] == os.environ['GITHUB_RUN_ID'] and owner['runAttempt'] == os.environ['GITHUB_RUN_ATTEMPT'], 'BASELINE_RUN_OWNER_CHANGED')
    need(Path(value['A']['sourceDirectory']).is_relative_to(Path(staging['checkout'])), 'A_INSTALLER_OUTSIDE_GENUINE_SOURCE_EXPORT')
    for row in baseline['sourceFiles']: need(digest(W.no_links(Path(staging['checkout']) / row['path'])) == row['sha256'], 'BASELINE_SOURCE_REWRITTEN')
    for key, expected in [('m4Gate', 'PASS_PRODUCT_AND_NSIS_INSTALLATION'), ('roundtripGate', 'PASS_APPLICATION_PACKAGE_ROUNDTRIP'), ('disabledGate', 'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP')]:
        gate = referenced(value[key]); need(gate['status'] == expected and gate['sourceCommit'] == os.environ['GITHUB_SHA'], 'PREREQUISITE_NATIVE_GATE_REQUIRED')
        need(str(gate['runId']) == os.environ['GITHUB_RUN_ID'] and str(gate['runAttempt']) == os.environ['GITHUB_RUN_ATTEMPT'], 'SAME_RUN_PREREQUISITE_REQUIRED')
        need(gate['checks'] and all(row['passed'] is True for row in gate['checks']), 'PREREQUISITE_CHECKS_INCOMPLETE')
    need(value['A']['version'] == '0.4.6' and re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', value['B']['version'])
         and tuple(map(int, value['B']['version'].split('.'))) > (0, 4, 6), 'REAL_DISTINCT_BASELINE_CANDIDATE_INSTALLERS_REQUIRED')
    return value


def initialize(prepared, session, data):
    need(not session.exists(), 'NEW_INSTALLER_SESSION_REQUIRED')
    value = preparation(prepared); installed = W.no_links(value['installedDirectory'])
    need(installed.is_relative_to(ROOT / 'apps/desktop/release/xray-installation/windows'), 'ONLY_OWNED_M4_INSTALLATION_MAY_BE_REPLACED')
    for role in ('A', 'B'):
        source = W.no_links(value[role]['sourceDirectory']); need(not source.is_relative_to(installed) and not installed.is_relative_to(source), 'IMMUTABLE_SOURCES_MUST_BE_OUTSIDE_INSTALLED_TREE')
    initial_report = referenced(value['m4Installation'])
    need(initial_report['status'] == 'PASS_WINDOWS_NSIS_INSTALLATION' and initial_report['sourceCommit'] == os.environ['GITHUB_SHA'], 'OWNED_M4_INSTALLATION_REQUIRED')
    need(initial_report['installed']['executable'] == (installed / 'MultiZen.exe').relative_to(ROOT).as_posix(), 'EXACT_M4_INSTALLATION_REQUIRED')
    need(initial_report['producer']['installerSha256'] == value['B']['installer']['sha256'], 'M4_B_INSTALLER_CHANGED')
    initial = W.inventory(installed); need(W.inventory_hash(initial) == initial_report['installed']['inventorySha256'], 'M4_INSTALLED_B_CHANGED')
    attrs = protected_attributes(installed); require_writable_installation(attrs)
    reg = W.registry_snapshot(); installed_registry(reg, installed, value['B']['version']); no_running_product()
    data = W.no_links(data); need(data.is_dir() and data.is_relative_to(HERE / '.runtime') and not data.is_relative_to(installed), 'OWNED_EXTERNAL_USERDATA_REQUIRED')
    need(not (data / 'data/profiles.db').exists(), 'FIRST_APPLICATION_MUST_CREATE_DATABASE')
    admission = {'kind': 'M6_OWNED_INSTALLER_SESSION', 'context': context(), 'preparation': reference(prepared),
        'account': account(), 'installedDirectory': str(installed), 'data': str(data), 'initialRegistry': reg,
        'userDataIdentity': directory_identity(data),
        'originalBInventory': initial, 'originalBAttributes': attrs, 'protectionModifiedByHarness': False}
    fixed = session.with_name('admission.json'); need(not fixed.exists(), 'NEW_INSTALLER_ADMISSION_REQUIRED'); write(fixed, admission)
    write(session, {'admission': reference(fixed), 'status': 'ADMITTED', 'currentRole': 'B', 'transitions': [], 'pending': None, 'originalBRestored': False})
    return admission


def validate_order(state, stage, role):
    need(state['status'] in ('ADMITTED', 'RUNNING') and state.get('pending') is None, 'FAILED_OR_UNKNOWN_INSTALLER_CANNOT_BE_REPLAYED')
    index = len(state['transitions']); need(index < 4 and STAGES[index] == (stage, role), 'EXACT_A_B_A_B_INSTALL_ORDER_REQUIRED')
    return index


def transition(session, stage, role):
    state = read(W.no_links(session)); index = validate_order(state, stage, role)
    admission = referenced(state['admission']); context(admission['context']); value = preparation(admission['preparation']['path'])
    need(digest(Path(admission['preparation']['path'])) == admission['preparation']['sha256'], 'PREPARATION_CHANGED')
    installed = W.no_links(admission['installedDirectory']); current = value[state['currentRole']]; desired = value[role]
    need(account() == admission['account'], 'WINDOWS_ACCOUNT_OR_DPAPI_PROFILE_CHANGED'); no_running_product()
    need(directory_identity(admission['data']) == admission['userDataIdentity'], 'ORIGINAL_USERDATA_DIRECTORY_REPLACED')
    before = W.inventory(installed); W.compare_payload(referenced(current['inventory']), before, {'Uninstall MultiZen.exe', 'uninstallerIcon.ico'})
    attributes = protected_attributes(installed); require_writable_installation(attributes)
    expected_inventory = state['transitions'][-1]['afterInventorySha256'] if state['transitions'] else W.inventory_hash(admission['originalBInventory'])
    expected_attributes = state['transitions'][-1]['afterAttributes'] if state['transitions'] else admission['originalBAttributes']
    need(W.inventory_hash(before) == expected_inventory and attributes == expected_attributes, 'PREVIOUS_INSTALLED_BYTES_OR_PROTECTION_CHANGED')
    registry = W.registry_snapshot(); installed_registry(registry, installed, current['version'])
    row = {'stage': stage, 'fromRole': state['currentRole'], 'toRole': role, 'fromVersion': current['version'], 'toVersion': desired['version'],
        'installer': desired['installer'], 'account': admission['account'], 'registryBefore': registry,
        'beforeInventorySha256': W.inventory_hash(before), 'beforeAttributes': attributes, 'status': 'RUNNING', 'protectionModifiedByHarness': False}
    state.update(status='RUNNING', pending=row); write(session, state)
    try:
        installer = W.no_links(desired['installer']['path']); log = session.parent / (stage + '-install.log')
        need(digest(installer) == desired['installer']['sha256'], 'INSTALLER_BYTES_CHANGED_BEFORE_INSTALL')
        row['nativeCommandLine'] = W.nsis_command(installer, installed)
        result = W.run_owned(installer, row['nativeCommandLine'], session.parent, log, 300, W.clean_environment(os.environ))
        row['process'] = result; row['log'] = reference(log)
        if result['exitCode'] != 0:
            row['crashDiagnostic'] = W.crash_diagnostic(installer, result, HERE / 'evidence/windows' / (stage + '-crash.json'))
        need(result['exitCode'] == 0 and result['timedOut'] is False and result['cleanupConfirmed'] is True, 'NATIVE_INSTALLER_NOT_SUCCESSFUL')
        after_registry = W.registry_snapshot(); row['registryAfter'] = after_registry
        installed_registry(after_registry, installed, desired['version'])
        after = W.inventory(installed); row['afterInventorySha256'] = W.inventory_hash(after)
        row['installerAddedFiles'] = W.compare_payload(referenced(desired['inventory']), after, {'Uninstall MultiZen.exe', 'uninstallerIcon.ico'})
        need(any(item['path'] == 'Uninstall MultiZen.exe' for item in row['installerAddedFiles']), 'REAL_UNINSTALLER_REQUIRED')
        row['afterAttributes'] = protected_attributes(installed); require_writable_installation(row['afterAttributes'])
        need(account() == admission['account'], 'ACCOUNT_CHANGED_DURING_INSTALL')
        need(digest(installer) == desired['installer']['sha256'], 'INSTALLER_BYTES_CHANGED_DURING_INSTALL')
        need(digest(installed / 'resources/app-update.yml') == desired['updaterConfiguration']['sha256'], 'INSTALLED_UPDATER_CONFIG_CHANGED')
        if index == 3:
            need(after == admission['originalBInventory'] and row['afterAttributes'] == admission['originalBAttributes'], 'ORIGINAL_B_BYTES_OR_PROTECTION_NOT_RESTORED')
            state['originalBRestored'] = True
        row['status'] = 'PASS_REAL_NSIS_TRANSITION'; state['transitions'].append(row); state['pending'] = None; state['currentRole'] = role
        return row
    except Exception as error:
        row.update(status='FAIL', errorType=type(error).__name__, error=str(error)[:1000]); state['status'] = 'FAILED'; raise
    finally: write(session, state)


def final(session):
    state = read(W.no_links(session)); admission = referenced(state['admission']); context(admission['context'])
    need(digest(Path(admission['preparation']['path'])) == admission['preparation']['sha256'], 'PREPARATION_CHANGED')
    value = preparation(admission['preparation']['path']); installed = W.no_links(admission['installedDirectory'])
    need(state['status'] == 'RUNNING' and state['pending'] is None and state['originalBRestored'] is True, 'B_RESTORATION_REQUIRED_BEFORE_RETENTION')
    need([(row['stage'], row['toRole']) for row in state['transitions']] == STAGES and all(row['status'] == 'PASS_REAL_NSIS_TRANSITION' for row in state['transitions']), 'FOUR_REAL_INSTALLS_REQUIRED')
    need(W.inventory(installed) == admission['originalBInventory'] and protected_attributes(installed) == admission['originalBAttributes'], 'RESTORED_B_CHANGED')
    installed_registry(W.registry_snapshot(), installed, value['B']['version']); no_running_product()
    need(account() == admission['account'], 'FINAL_ACCOUNT_CHANGED')
    need(directory_identity(admission['data']) == admission['userDataIdentity'], 'ORIGINAL_USERDATA_DIRECTORY_REPLACED')
    return {'status': 'PASS_WINDOWS_NSIS_INSTALLER_BYTES_RESTORED', 'transitions': 4, 'originalBRestored': True,
            'applicationAcceptanceGranted': False, 'otherPlatformsAccepted': False}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__); parser.add_argument('mode', choices=('inventory', 'init', 'install', 'final', 'account'))
    for name in ('source', 'output', 'preparation', 'session', 'data', 'stage', 'role'): parser.add_argument('--' + name)
    parser.add_argument('--execute-hosted-install', action='store_true'); args = parser.parse_args()
    try:
        context()
        if args.mode == 'inventory':
            W.no_links(Path(args.output).parent); write(Path(args.output), W.inventory(W.no_links(args.source))); result = {'status': 'PASS_INVENTORY'}
        elif args.mode == 'account': result = account()
        else:
            need(args.execute_hosted_install, 'EXPLICIT_HOSTED_INSTALL_OPT_IN_REQUIRED')
            session = W.no_links(args.session, missing=args.mode == 'init'); need(session.is_relative_to(HERE / '.runtime'), 'TASK_SESSION_REQUIRED')
            if args.mode == 'init': result = initialize(Path(args.preparation), session, Path(args.data))
            elif args.mode == 'install': result = transition(session, args.stage, args.role)
            else: result = final(session)
        print(json.dumps(result, ensure_ascii=True))
    except Exception as error:
        print(json.dumps({'status': 'FAIL_INSTALLER_COMPATIBILITY', 'type': type(error).__name__, 'error': str(error)[:1200]})); raise SystemExit(2)
