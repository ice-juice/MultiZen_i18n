"""Independent, opt-in NSIS validation on disposable GitHub Windows runners only.

Importing this module performs no installation, process launch or registry access.
The local test suite exercises pure logic and temporary files only.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import platform
import re
import shutil
import stat
import subprocess
import sys
import time
import uuid

BASE = Path(__file__).resolve().parent
_crash_spec = importlib.util.spec_from_file_location('owned_nsis_crash_diagnostics', BASE / 'crash-diagnostics.py')
CRASH = importlib.util.module_from_spec(_crash_spec); _crash_spec.loader.exec_module(CRASH)
ROOT = BASE.parents[4]
DESKTOP = ROOT / 'apps/desktop'
APP_GUID = str(uuid.uuid5(uuid.UUID('50e065bc-3134-11e6-9bab-38c9862bdaf3'), 'com.multizen.desktop'))
INSTALL_KEY = 'Software\\' + APP_GUID
UNINSTALL_ROOT = r'Software\Microsoft\Windows\CurrentVersion\Uninstall'
UNINSTALL_KEY = UNINSTALL_ROOT + '\\' + APP_GUID
HASH_PATHS = {
    'executableSha256': 'MultiZen.exe',
    'appAsarSha256': 'resources/app.asar',
    'runtimeManifestSha256': 'resources/xray/manifest.runtime.json',
    'coreSha256': 'resources/xray/xray.exe',
    'hostSha256': 'resources/xray/XrayHost.exe',
    'packagedSqliteSha256': 'resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node',
    'updaterConfigSha256': 'resources/app-update.yml',
}
SMOKE_NAMES = {'exact packaged schema2 resources verified',
               'actual application encrypted storage and local preflight pass',
               'normal application close exits successfully'}


def need(value, code):
    if not value:
        raise RuntimeError(code)


def digest(path):
    result = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            result.update(block)
    return result.hexdigest()


def read(path):
    need(Path(path).stat().st_size < 2 * 1024 * 1024, 'REPORT_TOO_LARGE')
    return json.loads(Path(path).read_text(encoding='utf-8'))


def write(path, value):
    Path(path).write_text(json.dumps(value, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')


def inventory_hash(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def check_context(env, system, machine, root, execute):
    need(execute is True, 'EXPLICIT_HOSTED_INSTALL_OPT_IN_REQUIRED')
    need(system == 'win32' and machine.upper() in ('AMD64', 'X86_64'), 'NATIVE_WINDOWS_X64_REQUIRED')
    need(env.get('GITHUB_ACTIONS') == 'true' and env.get('RUNNER_OS') == 'Windows'
         and env.get('RUNNER_ARCH') == 'X64' and env.get('RUNNER_ENVIRONMENT') == 'github-hosted',
         'DISPOSABLE_GITHUB_WINDOWS_RUNNER_REQUIRED')
    for name in ('GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT'):
        need(re.fullmatch(r'[1-9][0-9]*', env.get(name, '')), 'CI_RUN_IDENTITY_REQUIRED')
    need(re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}', env.get('GITHUB_SHA', '')), 'CI_SOURCE_IDENTITY_REQUIRED')
    need(env.get('GITHUB_WORKSPACE') and Path(env['GITHUB_WORKSPACE']).resolve() == Path(root).resolve(), 'CHECKOUT_ROOT_MISMATCH')
    need(env.get('RUNNER_TEMP') and Path(env['RUNNER_TEMP']).is_absolute(), 'RUNNER_TEMP_REQUIRED')


def no_links(path, missing=False):
    """Reject junctions/reparse points in every existing component, not only leaf."""
    path = Path(os.path.abspath(path))
    for current in [*reversed(path.parents), path]:
        try:
            observed = current.lstat()
        except FileNotFoundError:
            need(missing, 'PATH_MISSING')
            continue
        need(not stat.S_ISLNK(observed.st_mode)
             and not (getattr(observed, 'st_file_attributes', 0) & 0x400), 'REPARSE_POINT_REJECTED')
        need(stat.S_ISDIR(observed.st_mode) or current == path and stat.S_ISREG(observed.st_mode), 'SPECIAL_FILE_REJECTED')
    return path


def owned_path(value, allowed, missing=False, root=ROOT):
    need(isinstance(value, str) and value and '\\' not in value and ':' not in value, 'PORTABLE_PATH_REQUIRED')
    rel = PurePosixPath(value)
    need(not rel.is_absolute() and all(p not in ('', '.', '..') for p in value.split('/')), 'PATH_ESCAPE')
    path = no_links(Path(root) / value, missing=missing)
    need(path.is_relative_to(Path(allowed)) and path != Path(allowed), 'PATH_OUTSIDE_TASK_SCOPE')
    return path


def inventory(directory):
    directory = no_links(directory)
    need(directory.is_dir(), 'REAL_DIRECTORY_REQUIRED')
    records = []
    def visit(path):
        info = path.lstat()
        need(not stat.S_ISLNK(info.st_mode) and not (getattr(info, 'st_file_attributes', 0) & 0x400), 'REPARSE_POINT_REJECTED')
        name = path.relative_to(directory).as_posix()
        if stat.S_ISDIR(info.st_mode):
            records.append({'path': name, 'type': 'directory'})
            for child in sorted(path.iterdir(), key=lambda item: item.name):
                visit(child)
        else:
            need(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, 'ORDINARY_NONHARDLINK_FILE_REQUIRED')
            records.append({'path': name, 'type': 'file', 'bytes': info.st_size, 'sha256': digest(path)})
    visit(directory)
    return sorted(records, key=lambda row: row['path'])


def sqlite_inventory(records):
    selected = [row for row in records if row['type'] == 'file' and row['path'].lower().endswith('/better_sqlite3.node')]
    need(selected and all(row['path'].startswith('resources/app.asar.unpacked/') for row in selected), 'SQLITE_BINDINGS_MISSING_OR_OUTSIDE_UNPACKED')
    return selected


def compare_payload(expected, actual, additions):
    old = {row['path']: row for row in expected}
    new = {row['path']: row for row in actual}
    need(len(old) == len(expected) and len(new) == len(actual), 'DUPLICATE_INVENTORY_ENTRY')
    need(all(new.get(name) == row for name, row in old.items()), 'CANDIDATE_PAYLOAD_CHANGED')
    added = sorted(set(new) - set(old))
    need(set(added).issubset(additions) and all(new[name]['type'] == 'file' for name in added), 'UNEXPECTED_INSTALLED_PAYLOAD')
    return [new[name] for name in added]


def validate_manifest(manifest, candidate):
    need(manifest['schemaVersion'] == 2 and manifest['platformKey'] == candidate['platformKey'] == 'win32-x64'
         and manifest['sourceCommit'] == candidate['sourceCommit'], 'SOURCE_XRAY_IDENTITY_MISMATCH')
    need(manifest['version'] == candidate['runtimeVersion'] and manifest['entryProtocol'] == candidate['entryProtocol'] == 'socks5'
         and manifest['host']['protocolVersion'] == candidate['hostProtocolVersion'] == 1
         and manifest['core']['file'] == 'xray.exe' and manifest['host']['file'] == 'XrayHost.exe'
         and manifest['core']['sha256'] == candidate['coreSha256']
         and manifest['host']['sha256'] == candidate['hostSha256'], 'SOURCE_XRAY_CONTRACT_MISMATCH')


def check_hashes(directory, candidate):
    for field, suffix in HASH_PATHS.items():
        need(re.fullmatch(r'[0-9a-f]{64}', candidate.get(field, '')), 'CANDIDATE_SHA256_REQUIRED')
        need(digest(no_links(directory / suffix)) == candidate[field], 'FROZEN_SOURCE_FILE_DIGEST_MISMATCH_' + field)
    validate_manifest(read(directory / 'resources/xray/manifest.runtime.json'), candidate)


def nsis_command(installer, destination):
    """Quote the value for builder's second parser, StdUtils.GetParameter D.

    The native NSIS parser's unquoted remainder is subsequently overwritten by
    multiUser.nsh. Same-version native probe proves unquoted input truncates at
    the first space in StdUtils; quoted-value input yields the exact target.
    """
    for value in (str(installer), str(destination)):
        path = PureWindowsPath(value)
        need(path.is_absolute() and re.fullmatch(r'[A-Za-z]:', path.drive), 'LOCAL_ABSOLUTE_WINDOWS_PATH_REQUIRED')
        need(not any(c in value for c in '"\r\n\0') and not any(ord(c) < 32 for c in value), 'COMMAND_PATH_INVALID')
        need(all(p not in ('.', '..') and not p.endswith((' ', '.')) and ':' not in p for p in path.parts[1:]), 'COMMAND_PATH_ALIAS_REJECTED')
    need(PureWindowsPath(installer).suffix.lower() == '.exe', 'NSIS_EXECUTABLE_REQUIRED')
    need(len(str(destination)) < 240, 'NSIS_DESTINATION_TOO_LONG')
    need(' ' in str(destination) and any('\u4e00' <= c <= '\u9fff' for c in str(destination)), 'CHINESE_AND_SPACE_INSTALL_PATH_REQUIRED')
    # Never hand this string to cmd.exe, PowerShell or a shell. CreateProcessW
    # receives the separately verified installer as lpApplicationName.
    return subprocess.list2cmdline([str(installer)]) + ' /S /currentuser /D="' + str(destination) + '"'


def registry_snapshot(reg=None):
    if reg is None:
        import winreg as reg
    records = []
    for hive_name, hive in [('HKCU', reg.HKEY_CURRENT_USER), ('HKLM', reg.HKEY_LOCAL_MACHINE)]:
        for view_name, view in [('32', reg.KEY_WOW64_32KEY), ('64', reg.KEY_WOW64_64KEY)]:
            for key_name in (INSTALL_KEY, UNINSTALL_KEY):
                try:
                    handle = reg.OpenKey(hive, key_name, 0, reg.KEY_READ | view)
                except FileNotFoundError:
                    records.append({'hive': hive_name, 'view': view_name, 'key': key_name, 'exists': False})
                    continue
                with handle:
                    count = reg.QueryInfoKey(handle)[1]
                    values = {}; truncated = []
                    for i in range(count):
                        name, value, kind = reg.EnumValue(handle, i)
                        if name in ('InstallLocation', 'DisplayName', 'UninstallString', 'QuietUninstallString', 'DisplayVersion', 'DisplayIcon'):
                            need(kind in (reg.REG_SZ, reg.REG_EXPAND_SZ), 'APP_REGISTRY_VALUE_TYPE_INVALID')
                            if len(value) > 4096: truncated.append(name)
                            values[name] = value[:4096]
                records.append({'hive': hive_name, 'view': view_name, 'key': key_name, 'exists': True, 'values': values,
                                **({'truncatedValues': truncated} if truncated else {})})
    return records


def require_absent_registry(records):
    expected = {(hive, view, key) for hive in ('HKCU', 'HKLM') for view in ('32', '64') for key in (INSTALL_KEY, UNINSTALL_KEY)}
    need(len(records) == 8 and {(r['hive'], r['view'], r['key']) for r in records} == expected, 'COMPLETE_REGISTRY_SNAPSHOT_REQUIRED')
    need(all(r['exists'] is False for r in records), 'EXISTING_APP_REGISTRATION_REFUSED')


def validate_installed_registry(records, destination, expected_display_name):
    need(isinstance(expected_display_name, str) and expected_display_name, 'EXPECTED_UNINSTALL_DISPLAY_NAME_REQUIRED')
    need(not any(row.get('truncatedValues') for row in records), 'INSTALL_REGISTRY_VALUE_TRUNCATED')
    present = [row for row in records if row['exists']]
    need(present and all(row['hive'] == 'HKCU' for row in present), 'PER_USER_REGISTRATION_REQUIRED')
    need({row['key'] for row in present} == {INSTALL_KEY, UNINSTALL_KEY}, 'INSTALL_REGISTRATION_INCOMPLETE')
    uninstall = str(destination / 'Uninstall MultiZen.exe')
    for row in present:
        values = row['values']
        if row['key'] == INSTALL_KEY:
            need(PureWindowsPath(values.get('InstallLocation', '')) == PureWindowsPath(str(destination)), 'INSTALL_LOCATION_MISMATCH')
        else:
            need(values.get('DisplayName') == expected_display_name
                 and values.get('UninstallString') == '"' + uninstall + '" /currentuser'
                 and values.get('QuietUninstallString') == '"' + uninstall + '" /currentuser /S', 'UNINSTALL_REGISTRATION_MISMATCH')


def destination_diagnostics(destination, registry):
    """Observe only the exact requested target; never search/adopt another install."""
    def observed(path):
        try:
            value = path.lstat()
            return {'exists': True, 'directory': stat.S_ISDIR(value.st_mode), 'file': stat.S_ISREG(value.st_mode),
                    'reparsePoint': bool(getattr(value, 'st_file_attributes', 0) & 0x400) or stat.S_ISLNK(value.st_mode)}
        except FileNotFoundError:
            return {'exists': False}
        except OSError as error:
            return {'exists': None, 'errorType': type(error).__name__, 'winerror': getattr(error, 'winerror', None)}
    return {'requestedNativePath': str(destination), 'parameterForm': 'quoted-value /D="..."; last argument; CreateProcessW without shell',
            'exactRequestedDirectory': observed(destination), 'exactRequestedExecutable': observed(destination / 'MultiZen.exe'),
            'registeredLocations': [{'hive': row['hive'], 'view': row['view'], 'rawValue': row['values'].get('InstallLocation'),
                                     'equalsRequested': PureWindowsPath(row['values'].get('InstallLocation', '')) == PureWindowsPath(str(destination))}
                                    for row in registry if row['exists'] and row['key'] == INSTALL_KEY],
            'alternativeInstallLocationsProbed': False}


def record_installed_registry(report, registry, destination, expected_display_name):
    # Preserve the bounded raw values and exact target observations even when
    # the assertion below refuses the installation result.
    report['registryAfter'] = registry
    report['nativeTargetDiagnostic'] = destination_diagnostics(destination, registry)
    report['nativeTargetDiagnostic']['expectedUninstallDisplayName'] = expected_display_name
    validate_installed_registry(registry, destination, expected_display_name)


def existing_installations():
    """Read-only checks; errors always propagate, never count as absence."""
    import ctypes
    import winreg
    shell = ctypes.WinDLL('shell32', use_last_error=True)
    shell.SHGetFolderPathW.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint, ctypes.c_wchar_p]
    shell.SHGetFolderPathW.restype = ctypes.c_long
    def folder(csidl):
        output = ctypes.create_unicode_buffer(32768)
        need(shell.SHGetFolderPathW(None, csidl, None, 0, output) == 0 and output.value, 'KNOWN_FOLDER_UNOBSERVABLE')
        return no_links(output.value)
    local, roaming = folder(0x1c), folder(0x1a)
    # sanitize-filename('@multizen/desktop') is '@multizendesktop'.
    paths = [local / 'Programs/MultiZen', local / 'MultiZen', roaming / 'MultiZen',
             roaming / '@multizen/desktop', local / '@multizendesktop-updater',
             folder(0x26) / 'MultiZen', folder(0x2a) / 'MultiZen']
    for csidl in (0x10, 0x19, 0x02, 0x17):
        base = folder(csidl)
        paths.extend([base / 'MultiZen.lnk', base / 'MultiZen'])
    for path in paths:
        try:
            path.lstat()
        except FileNotFoundError:
            continue
        raise RuntimeError('EXISTING_APP_LOCATION_REFUSED')
    # Catch a prior custom GUID with the same product name, in either view.
    for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
        for view in (winreg.KEY_WOW64_32KEY, winreg.KEY_WOW64_64KEY):
            try:
                root = winreg.OpenKey(hive, UNINSTALL_ROOT, 0, winreg.KEY_READ | view)
            except FileNotFoundError:
                continue
            with root:
                for index in range(winreg.QueryInfoKey(root)[0]):
                    name = winreg.EnumKey(root, index)
                    with winreg.OpenKey(root, name, 0, winreg.KEY_READ | view) as item:
                        try:
                            value, kind = winreg.QueryValueEx(item, 'DisplayName')
                        except FileNotFoundError:
                            continue
                        need(not (isinstance(value, str) and value.casefold().startswith('multizen')), 'EXISTING_NAMED_APP_REGISTRATION_REFUSED')
    return {'checkedKnownLocations': len(paths), 'allRegistryViews': True,
            'scope': 'Hosted disposable image, product registrations and known locations; arbitrary unrelated portable copies are not enumerated'}


def clean_environment(env):
    removed = {'node_options', 'node_path', 'electron_run_as_node', 'github_token', 'gh_token', 'xray_engine_github_token',
               'electron_renderer_url', 'multizen_xray_prepared_directory', 'multizen_user_data_dir'}
    return {k: v for k, v in env.items() if k.casefold() not in removed}


def crash_diagnostic(application, process, output):
    """Optional bounded evidence. Caller must still fail on the original exit."""
    try:
        check_context(os.environ, sys.platform, platform.machine(), ROOT, True)
        output = no_links(output, missing=True)
        need(output.is_relative_to(ROOT / 'scripts/xray-cross-platform') and not output.exists(), 'NEW_OWNED_DIAGNOSTIC_REQUIRED')
        report = CRASH.collect(application, process)
        report.update(sourceCommit=os.environ['GITHUB_SHA'], runId=os.environ['GITHUB_RUN_ID'],
                      runAttempt=os.environ['GITHUB_RUN_ATTEMPT'], installerSha256=digest(application))
        write(output, report)
        return {'path': output.relative_to(ROOT).as_posix(), 'sha256': digest(output), 'status': report['status']}
    except Exception as error:
        return {'status': 'UNAVAILABLE', 'errorType': type(error).__name__}


def run_owned(application, command_line, cwd, log, timeout, env):
    """Create suspended -> assign private kill-on-close Job -> resume.

    Handles, not process names, own the controller and all descendants. The
    function is never called by local tests. Nested Job failure refuses to run.
    """
    check_context(os.environ, sys.platform, platform.machine(), ROOT, True)
    import ctypes as c
    from ctypes import wintypes as w
    import msvcrt
    kernel = c.WinDLL('kernel32', use_last_error=True)
    ULONG_PTR = c.c_size_t
    class STARTUPINFO(c.Structure):
        _fields_ = [('cb', w.DWORD), ('lpReserved', w.LPWSTR), ('lpDesktop', w.LPWSTR), ('lpTitle', w.LPWSTR),
                    ('dwX', w.DWORD), ('dwY', w.DWORD), ('dwXSize', w.DWORD), ('dwYSize', w.DWORD),
                    ('dwXCountChars', w.DWORD), ('dwYCountChars', w.DWORD), ('dwFillAttribute', w.DWORD),
                    ('dwFlags', w.DWORD), ('wShowWindow', w.WORD), ('cbReserved2', w.WORD),
                    ('lpReserved2', c.POINTER(w.BYTE)), ('hStdInput', w.HANDLE), ('hStdOutput', w.HANDLE), ('hStdError', w.HANDLE)]
    class PROCESSINFO(c.Structure):
        _fields_ = [('hProcess', w.HANDLE), ('hThread', w.HANDLE), ('dwProcessId', w.DWORD), ('dwThreadId', w.DWORD)]
    class BASICLIMIT(c.Structure):
        _fields_ = [('PerProcessUserTimeLimit', c.c_longlong), ('PerJobUserTimeLimit', c.c_longlong), ('LimitFlags', w.DWORD),
                    ('MinimumWorkingSetSize', ULONG_PTR), ('MaximumWorkingSetSize', ULONG_PTR), ('ActiveProcessLimit', w.DWORD),
                    ('Affinity', ULONG_PTR), ('PriorityClass', w.DWORD), ('SchedulingClass', w.DWORD)]
    class IOCOUNTERS(c.Structure):
        _fields_ = [(name, c.c_ulonglong) for name in ('ReadOperationCount', 'WriteOperationCount', 'OtherOperationCount',
                                                      'ReadTransferCount', 'WriteTransferCount', 'OtherTransferCount')]
    class EXTENDEDLIMIT(c.Structure):
        _fields_ = [('BasicLimitInformation', BASICLIMIT), ('IoInfo', IOCOUNTERS), ('ProcessMemoryLimit', ULONG_PTR),
                    ('JobMemoryLimit', ULONG_PTR), ('PeakProcessMemoryUsed', ULONG_PTR), ('PeakJobMemoryUsed', ULONG_PTR)]
    class ACCOUNTING(c.Structure):
        _fields_ = [(name, c.c_longlong) for name in ('TotalUserTime', 'TotalKernelTime', 'ThisPeriodTotalUserTime', 'ThisPeriodTotalKernelTime')] + [
                    (name, w.DWORD) for name in ('TotalPageFaultCount', 'TotalProcesses', 'ActiveProcesses', 'TotalTerminatedProcesses')]
    signatures = {
        'CreateJobObjectW': ([c.c_void_p, w.LPCWSTR], w.HANDLE),
        'SetInformationJobObject': ([w.HANDLE, c.c_int, c.c_void_p, w.DWORD], w.BOOL),
        'QueryInformationJobObject': ([w.HANDLE, c.c_int, c.c_void_p, w.DWORD, c.c_void_p], w.BOOL),
        'AssignProcessToJobObject': ([w.HANDLE, w.HANDLE], w.BOOL),
        'TerminateJobObject': ([w.HANDLE, w.UINT], w.BOOL),
        'CreateProcessW': ([w.LPCWSTR, w.LPWSTR, c.c_void_p, c.c_void_p, w.BOOL, w.DWORD, c.c_void_p, w.LPCWSTR,
                            c.POINTER(STARTUPINFO), c.POINTER(PROCESSINFO)], w.BOOL),
        'ResumeThread': ([w.HANDLE], w.DWORD), 'TerminateProcess': ([w.HANDLE, w.UINT], w.BOOL),
        'WaitForSingleObject': ([w.HANDLE, w.DWORD], w.DWORD),
        'GetExitCodeProcess': ([w.HANDLE, c.POINTER(w.DWORD)], w.BOOL), 'CloseHandle': ([w.HANDLE], w.BOOL),
    }
    for name, (args, result) in signatures.items():
        getattr(kernel, name).argtypes = args
        getattr(kernel, name).restype = result
    def checked(result, code):
        if not result:
            raise RuntimeError(code + '_WINERROR_' + str(c.get_last_error()))
    job = kernel.CreateJobObjectW(None, None)
    checked(job, 'JOB_CREATE_FAILED')
    info = PROCESSINFO()
    assigned = False
    finished = False
    try:
        limits = EXTENDEDLIMIT()
        limits.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        checked(kernel.SetInformationJobObject(job, 9, c.byref(limits), c.sizeof(limits)), 'JOB_LIMIT_FAILED')
        startup = STARTUPINFO(); startup.cb = c.sizeof(startup); startup.dwFlags = 0x101  # stdout + hidden window
        environment = c.create_unicode_buffer('\0'.join(k + '=' + v for k, v in sorted(env.items(), key=lambda row: row[0].casefold())) + '\0\0')
        with open(log, 'xb') as output, open(os.devnull, 'rb') as input_stream:
            out_handle, in_handle = msvcrt.get_osfhandle(output.fileno()), msvcrt.get_osfhandle(input_stream.fileno())
            startup.hStdInput, startup.hStdOutput, startup.hStdError = in_handle, out_handle, out_handle
            os.set_handle_inheritable(out_handle, True); os.set_handle_inheritable(in_handle, True)
            try:
                started_utc = datetime.now(timezone.utc).isoformat()
                checked(kernel.CreateProcessW(str(application), c.create_unicode_buffer(command_line), None, None, True,
                                               0x4 | 0x400 | 0x08000000, environment, str(cwd), c.byref(startup), c.byref(info)), 'CREATE_OWNED_PROCESS_FAILED')
            finally:
                os.set_handle_inheritable(out_handle, False); os.set_handle_inheritable(in_handle, False)
            checked(kernel.AssignProcessToJobObject(job, info.hProcess), 'JOB_ASSIGN_FAILED')
            assigned = True
            need(kernel.ResumeThread(info.hThread) != 0xffffffff, 'OWNED_PROCESS_RESUME_FAILED')
            start = time.monotonic(); terminated = False
            while True:
                accounting = ACCOUNTING()
                checked(kernel.QueryInformationJobObject(job, 1, c.byref(accounting), c.sizeof(accounting), None), 'JOB_ACCOUNTING_FAILED')
                if accounting.ActiveProcesses == 0:
                    break
                if time.monotonic() - start > timeout:
                    checked(kernel.TerminateJobObject(job, 1460), 'OWNED_JOB_TIMEOUT_TERMINATION_FAILED')
                    terminated = True
                    # Bounded confirmation. No process-name or machine-wide kill.
                    for _ in range(100):
                        checked(kernel.QueryInformationJobObject(job, 1, c.byref(accounting), c.sizeof(accounting), None), 'JOB_ACCOUNTING_FAILED')
                        if accounting.ActiveProcesses == 0:
                            break
                        time.sleep(0.1)
                    need(accounting.ActiveProcesses == 0, 'OWNED_JOB_CLEANUP_UNCONFIRMED')
                    break
                time.sleep(0.2)
            code = w.DWORD()
            checked(kernel.GetExitCodeProcess(info.hProcess, c.byref(code)), 'OWNED_PROCESS_EXIT_UNOBSERVABLE')
            finished = True
            return {'pid': info.dwProcessId, 'exitCode': code.value, 'timedOut': terminated,
                    'startedUtc': started_utc, 'finishedUtc': datetime.now(timezone.utc).isoformat(),
                    'cleanupConfirmed': accounting.ActiveProcesses == 0, 'containedProcesses': accounting.TotalProcesses,
                    'ownership': 'Created suspended; assigned to private kill-on-close Windows Job before resume',
                    'elapsedMs': round((time.monotonic() - start) * 1000)}
    finally:
        try:
            if info.hProcess and not assigned:
                # Only our still-suspended creation handle. Never resumed if
                # AssignProcessToJobObject failed, so it has no descendants.
                checked(kernel.TerminateProcess(info.hProcess, 1), 'SUSPENDED_CHILD_TERMINATION_FAILED')
                need(kernel.WaitForSingleObject(info.hProcess, 5000) == 0, 'SUSPENDED_CHILD_CLEANUP_UNCONFIRMED')
            elif assigned and not finished:
                checked(kernel.TerminateJobObject(job, 1), 'OWNED_JOB_EXCEPTION_TERMINATION_FAILED')
                remaining = ACCOUNTING()
                for _ in range(100):
                    checked(kernel.QueryInformationJobObject(job, 1, c.byref(remaining), c.sizeof(remaining), None), 'OWNED_JOB_EXCEPTION_CLEANUP_UNOBSERVABLE')
                    if remaining.ActiveProcesses == 0: break
                    time.sleep(0.1)
                need(remaining.ActiveProcesses == 0, 'OWNED_JOB_EXCEPTION_CLEANUP_UNCONFIRMED')
        finally:
            kernel.CloseHandle(job)
            if info.hThread: kernel.CloseHandle(info.hThread)
            if info.hProcess: kernel.CloseHandle(info.hProcess)


def validate_normal_installer(source, artifact, version, root=ROOT):
    desktop = Path(root) / 'apps/desktop'
    installer = owned_path(artifact['path'], desktop / 'release', root=root)
    need(installer.parent == source.parent and installer.name == 'MultiZen-' + version + '-windows-x64-setup.exe', 'NORMAL_NSIS_LAYOUT_REQUIRED')
    need(installer.stat().st_size == artifact['bytes'] and digest(installer) == artifact['sha256'] and artifact['publish'] == 'never', 'NORMAL_NSIS_BYTES_CHANGED')
    config_path = owned_path(artifact['config'], root, root=root)
    need(digest(config_path) == artifact['configSha256'], 'NORMAL_NSIS_CONFIG_CHANGED')
    config = read(config_path)
    need('publish' not in config and Path(config['extends']) == desktop / 'packaging/windows/x64.json', 'INHERITED_NORMAL_PACKAGE_PROVIDER_REQUIRED')
    return installer, config_path


class Verifier:
    def __init__(self, options):
        check_context(os.environ, sys.platform, platform.machine(), ROOT, options.execute_hosted_install)
        self.candidate_path = owned_path(options.candidate, ROOT / 'scripts/xray-cross-platform')
        self.candidate = read(self.candidate_path)
        self.candidate_sha = digest(self.candidate_path)
        commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()
        need(commit == os.environ['GITHUB_SHA'] == self.candidate['sourceCommit'], 'EXACT_CANDIDATE_COMMIT_REQUIRED')
        self.source = owned_path(self.candidate['executable'], DESKTOP / 'release').parent
        need(self.source / 'MultiZen.exe' == ROOT / self.candidate['executable']
             and self.source / 'resources/xray' == ROOT / self.candidate['resourceDirectory'], 'SOURCE_LAYOUT_MISMATCH')
        check_hashes(self.source, self.candidate)
        self.original = inventory(self.source)
        self.sqlite = sqlite_inventory(self.original)
        package = owned_path(self.candidate['packageReceipt'], DESKTOP / 'release/xray-staging')
        receipt = read(package); entry = read(package.parents[1] / 'entry-receipt.json')
        need(receipt['status'] == 'VERIFIED_PACKAGE_RESOURCES' and receipt['sourceCommit'] == commit
             and receipt['platformKey'] == 'win32-x64' and receipt['resourceDirectory'] == self.candidate['resourceDirectory'], 'PACKAGE_RECEIPT_MISMATCH')
        need(entry['status'] == 'PASS_PACKAGE_ENTRY' and entry['target'] == 'win32-x64' and entry['publish'] == 'never', 'NONPUBLISHING_PACKAGE_ENTRY_REQUIRED')
        guard = read(package.parents[1] / 'workspace-native-guard.json')
        need(guard['status'] == 'PASS_NATIVE_WORKSPACE_GUARD' and guard['changed'] == [], 'WORKSPACE_NATIVE_GUARD_REQUIRED')
        need(read(DESKTOP / 'node_modules/app-builder-lib/package.json')['version'] == '25.1.8', 'PINNED_BUILDER_REQUIRED')
        metadata = read(DESKTOP / 'package.json')
        need(metadata['name'] == '@multizen/desktop' and metadata['productName'] == 'MultiZen', 'PRODUCT_IDENTITY_CHANGED')
        need(isinstance(metadata.get('version'), str) and re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.+-]+)?', metadata['version']), 'PRODUCT_VERSION_REQUIRED')
        # Builder 25.1.8 NsisTarget defaults uninstallDisplayName to exactly
        # '${productName} ${version}'. Do not change installer behavior to fit
        # the assertion, and do not accept a merely matching name prefix.
        self.expected_display_name = metadata['productName'] + ' ' + metadata['version']
        self.expected_version = metadata['version']
        self.installer, self.normal_config = validate_normal_installer(self.source, self.candidate['nsisInstaller'], metadata['version'])
        need(not (ROOT / 'build/installer.nsi').exists(), 'UNAUDITED_CUSTOM_NSIS_SCRIPT_REFUSED')
        self.frozen_sources = {path.relative_to(ROOT).as_posix(): digest(no_links(path)) for path in [
            Path(__file__), BASE / 'smoke-system-path.mjs', BASE / 'updater-config.mjs', BASE / 'crash-diagnostics.py', BASE / 'crash-events.ps1', DESKTOP / 'scripts/xray/tests/product-package-smoke.mjs',
            ROOT / 'scripts/xray-cross-platform/m4/product/support.mjs', DESKTOP / 'scripts/xray/entry.mjs',
            DESKTOP / 'packaging/windows/x64.json', DESKTOP / 'packaging/windows/x64.nsh', DESKTOP / 'electron-builder.yml',
            DESKTOP / 'node_modules/app-builder-lib/out/targets/nsis/NsisTarget.js',
            DESKTOP / 'node_modules/app-builder-lib/out/targets/nsis/nsisUtil.js',
            DESKTOP / 'node_modules/app-builder-lib/templates/nsis/installSection.nsh',
            DESKTOP / 'node_modules/app-builder-lib/templates/nsis/assistedInstaller.nsh',
            DESKTOP / 'node_modules/app-builder-lib/templates/nsis/multiUser.nsh',
            DESKTOP / 'node_modules/app-builder-lib/templates/nsis/include/installer.nsh',
            DESKTOP / 'node_modules/app-builder-lib/templates/nsis/include/installUtil.nsh',
        ]}
        self.registry_before = registry_snapshot(); require_absent_registry(self.registry_before)
        self.absence = existing_installations()
        self.node = no_links(options.node)
        need(self.node.is_file() and self.node.name.lower() == 'node.exe', 'EXPLICIT_CONTROL_NODE_REQUIRED')
        need(subprocess.check_output([str(self.node), '-p', 'process.version'], env=clean_environment(os.environ), text=True).strip() == 'v22.23.5', 'EXACT_CONTROL_NODE_REQUIRED')
        self.output = owned_path(options.output, ROOT / 'scripts/xray-cross-platform', missing=True)
        need(not self.output.exists(), 'OUTPUT_ALREADY_EXISTS')
        self.task = no_links(DESKTOP / 'release/xray-installation/windows' / str(uuid.uuid4()), missing=True)
        self.task.mkdir(parents=True, exist_ok=False)
        self.output.parent.mkdir(parents=True, exist_ok=True)
        self.installed = self.task / 'MultiZen 安装 副本'
        self.commands = []
        self.report = {'schemaVersion': 1, 'status': 'RUNNING', 'platformKey': 'win32-x64', 'sourceCommit': commit,
                       'candidateSha256': self.candidate_sha, 'sourceInventorySha256': inventory_hash(self.original),
                       'sourceSqliteBindings': self.sqlite, 'registryBefore': self.registry_before, 'preflight': self.absence,
                       'commands': self.commands, 'checks': [], 'cleanupErrors': [], 'installed': None,
                       'scope': 'Disposable hosted-runner fresh per-user NSIS install and cold startup; no user installation, upgrade, rollback, signing trust or release approval'}

    def command(self, name, executable, arguments, timeout, raw=None):
        line = raw if raw is not None else subprocess.list2cmdline([str(executable), *map(str, arguments)])
        log = self.output.parent / (name + '.log')
        try:
            result = run_owned(executable, line, self.task, log, timeout, clean_environment(os.environ))
        except Exception as error:
            self.commands.append({'name': name, 'status': 'FAILED_PROCESS_CONTROL', 'errorType': type(error).__name__, 'error': str(error)})
            if 'UNCONFIRMED' in str(error) or 'UNOBSERVABLE' in str(error) or 'TERMINATION_FAILED' in str(error):
                self.report['cleanupErrors'].append(str(error))
            raise
        self.commands.append({'name': name, 'executable': str(executable), 'arguments': list(map(str, arguments)),
                              **({'nativeCommandLine': line} if raw is not None else {}),
                              'log': log.relative_to(ROOT).as_posix(), **result})
        if name == 'install-nsis' and result['exitCode'] != 0:
            self.commands[-1]['crashDiagnostic'] = crash_diagnostic(executable, result, self.output.parent / 'install-nsis-crash.json')
        need(result['exitCode'] == 0 and not result['timedOut'] and result['cleanupConfirmed'], 'OWNED_COMMAND_FAILED_' + name)
        return result

    def absence_check(self):
        require_absent_registry(registry_snapshot())
        existing_installations()
        powershell = no_links(Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe')
        # This is a refusal-only read. Never terminate or select by name for cleanup.
        code = "$ErrorActionPreference='Stop'; $p=@(Get-CimInstance Win32_Process -Filter \"Name='MultiZen.exe'\"); if($p.Count -ne 0){exit 23}"
        self.command('existing-process-check-' + str(len(self.commands)), powershell, ['-NoProfile', '-NonInteractive', '-Command', code], 30)

    def run(self):
        try:
            self.absence_check()
            payload = self.source; produced = inventory(payload); additions = []
            installer = no_links(self.installer); config = self.normal_config
            need(produced == self.original, 'NORMAL_PACKAGE_BYTES_CHANGED')
            self.report['updaterConfiguration'] = json.loads(subprocess.check_output([str(self.node), str(BASE / 'updater-config.mjs'),
                str(payload / 'resources/app-update.yml')], env=clean_environment(os.environ), timeout=30, text=True))
            need(self.report['updaterConfiguration']['sha256'] == self.candidate['updaterConfigSha256'], 'NORMAL_UPDATER_BYTES_CHANGED')
            frozen_installer = digest(installer)
            need(frozen_installer == self.candidate['nsisInstaller']['sha256'], 'NORMAL_NSIS_CHANGED_BEFORE_INSTALL')
            self.report['producer'] = {'mode': 'normal-package-existing-installer', 'publish': 'never', 'candidateSha256': self.candidate_sha, 'sourceCommit': self.candidate['sourceCommit'],
                'configSha256': digest(config), 'installerSha256': frozen_installer, 'installer': installer.relative_to(ROOT).as_posix(),
                'prepackagedInventorySha256': inventory_hash(produced), 'builderAddedFiles': additions,
                'builder': '25.1.8', 'sourceCandidateUnmodified': inventory(self.source) == self.original}
            need(self.report['producer']['sourceCandidateUnmodified'], 'SOURCE_CHANGED_DURING_REPACKAGE')
            self.absence_check()
            need(not self.installed.exists(), 'NEW_INSTALLATION_DIRECTORY_REQUIRED')
            no_links(self.installed, missing=True)
            need(digest(installer) == frozen_installer and digest(self.candidate_path) == self.candidate_sha, 'INPUT_CHANGED_BEFORE_INSTALL')
            self.command('install-nsis', installer, ['/S', '/currentuser', '/D=' + str(self.installed)], 300,
                         raw=nsis_command(installer, self.installed))
            after = registry_snapshot()
            record_installed_registry(self.report, after, self.installed, self.expected_display_name)
            need(all(row['values'].get('DisplayVersion') == self.expected_version for row in after if row['exists'] and row['key'] == UNINSTALL_KEY), 'INSTALLED_SEMVER_MISMATCH')
            installed_inventory = inventory(self.installed)
            extra = compare_payload(produced, installed_inventory, {'Uninstall MultiZen.exe', 'uninstallerIcon.ico'})
            need(any(row['path'] == 'Uninstall MultiZen.exe' for row in extra), 'NSIS_UNINSTALLER_MISSING')
            check_hashes(self.installed, self.candidate)
            need(sqlite_inventory(installed_inventory) == self.sqlite, 'INSTALLED_SQLITE_BINDING_SET_MISMATCH')
            self.report['checks'].append({'name': 'genuine_nsis_exact_payload_installation', 'passed': True})
            smoke = self.output.parent / 'smoke.json'; environment = self.output.parent / 'environment.json'
            self.command('installed-smoke', self.node, [BASE / 'smoke-system-path.mjs', '--target', 'win32-x64',
                         '--executable', self.installed / 'MultiZen.exe', '--output', smoke, '--environment-output', environment], 180)
            smoke_report, env_report = read(smoke), read(environment)
            need(smoke_report['status'] == 'PASS_PACKAGED_MULTIZEN_SMOKE'
                 and len(smoke_report['checks']) == 3 and {row['name'] for row in smoke_report['checks']} == SMOKE_NAMES
                 and all(row['passed'] is True for row in smoke_report['checks'])
                 and smoke_report['executableSha256'] == self.candidate['executableSha256'], 'INSTALLED_SMOKE_FAILED')
            need(env_report['status'] == 'PASS_PRODUCT_SYSTEM_PATH' and env_report['externalNodeOnProductPath'] is False
                 and env_report['harnessPathUnchanged'] is True and env_report['cleanup']['confirmed'] is True, 'INSTALLED_ENVIRONMENT_FAILED')
            need(inventory(self.installed) == installed_inventory, 'INSTALLED_APPLICATION_CHANGED_DURING_SMOKE')
            self.report['checks'].append({'name': 'installed_cold_start_system_path', 'passed': True})
            self.report['installed'] = {**self.candidate,
                'executable': (self.installed / 'MultiZen.exe').relative_to(ROOT).as_posix(),
                'resourceDirectory': (self.installed / 'resources/xray').relative_to(ROOT).as_posix(),
                'inventorySha256': inventory_hash(installed_inventory), 'installerSha256': frozen_installer,
                'installerAddedFiles': extra, 'scope': 'Actual fresh NSIS-installed task copy; per-user registration on disposable runner only'}
            need(inventory(payload) == produced and digest(installer) == frozen_installer, 'INSTALLER_OR_PRODUCER_CHANGED')
            self.report['status'] = 'PASS_WINDOWS_NSIS_INSTALLATION'
        except Exception as error:
            self.report['status'] = 'FAIL_WINDOWS_NSIS_INSTALLATION'
            self.report['error'] = {'type': type(error).__name__, 'message': str(error)}
        finally:
            try:
                need(inventory(self.source) == self.original and digest(self.candidate_path) == self.candidate_sha, 'ORIGINAL_CANDIDATE_CHANGED')
                need(all(digest(ROOT / name) == value for name, value in self.frozen_sources.items()), 'VALIDATION_OR_BUILD_SOURCES_CHANGED')
                self.report['sourceAppUnchanged'] = True
            except Exception as error:
                self.report['sourceAppUnchanged'] = False
                self.report['cleanupErrors'].append(str(error))
                self.report['status'] = 'FAIL_WINDOWS_NSIS_INSTALLATION'
            self.report['cleanupPolicy'] = 'No uninstaller, registry deletion, application-directory deletion, profile cleanup or process-name kill. Private jobs contain only owned processes; runner disposal removes installation side effects.'
            self.report['sourceSha256'] = self.frozen_sources
            # Logs and reports use portable repo paths; never expose the local checkout.
            serialized = json.dumps(self.report, ensure_ascii=False).replace(json.dumps(str(ROOT), ensure_ascii=False)[1:-1], '<repo>')
            write(self.output, json.loads(serialized))
        return self.report['status'] == 'PASS_WINDOWS_NSIS_INSTALLATION'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--candidate', required=True, help='Repository-relative exact runner candidate.json')
    parser.add_argument('--node', required=True, help='Absolute pinned Node 22.23.5 executable')
    parser.add_argument('--output', required=True, help='New repository-relative task evidence JSON')
    parser.add_argument('--execute-hosted-install', action='store_true')
    options = parser.parse_args()
    try:
        success = Verifier(options).run()
    except Exception as error:
        print(json.dumps({'status': 'REFUSED_WINDOWS_NSIS_INSTALLATION', 'errorType': type(error).__name__, 'error': str(error)}))
        return 2
    print(json.dumps({'status': 'PASS_WINDOWS_NSIS_INSTALLATION' if success else 'FAIL_WINDOWS_NSIS_INSTALLATION', 'output': options.output}))
    return 0 if success else 2


if __name__ == '__main__':
    sys.exit(main())
