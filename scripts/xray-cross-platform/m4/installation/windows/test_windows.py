"""Pure logic / temporary-file tests. No registry access or spawned applications."""
import importlib.util
import json
import os
from pathlib import Path, PureWindowsPath
import tempfile
import subprocess
import sys
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('windows_installation', Path(__file__).with_name('run-windows.py'))
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class ContextTests(unittest.TestCase):
    def setUp(self):
        self.root = Path.cwd()
        self.env = {'GITHUB_ACTIONS': 'true', 'RUNNER_OS': 'Windows', 'RUNNER_ARCH': 'X64',
                    'RUNNER_ENVIRONMENT': 'github-hosted', 'GITHUB_RUN_ID': '1234', 'GITHUB_RUN_ATTEMPT': '2',
                    'GITHUB_SHA': 'a' * 40, 'GITHUB_WORKSPACE': str(self.root), 'RUNNER_TEMP': tempfile.gettempdir()}

    def check(self, env=None, execute=True, system='win32', machine='AMD64'):
        return MODULE.check_context(env or self.env, system, machine, self.root, execute)

    def test_explicit_hosted_context(self):
        self.check()

    def test_opt_in_required(self):
        with self.assertRaisesRegex(RuntimeError, 'OPT_IN'):
            self.check(execute=False)

    def test_self_hosted_and_missing_hosted_rejected(self):
        for value in ('self-hosted', '', 'github-hosted '):
            with self.subTest(value=value), self.assertRaisesRegex(RuntimeError, 'DISPOSABLE'):
                self.check({**self.env, 'RUNNER_ENVIRONMENT': value})

    def test_local_machine_without_gha_rejected(self):
        with self.assertRaisesRegex(RuntimeError, 'DISPOSABLE'):
            self.check({**self.env, 'GITHUB_ACTIONS': 'false'})

    def test_arm_and_other_platform_rejected(self):
        for system, machine in [('darwin', 'arm64'), ('win32', 'ARM64'), ('win32', 'x86')]:
            with self.subTest(system=system, machine=machine), self.assertRaisesRegex(RuntimeError, 'NATIVE'):
                self.check(system=system, machine=machine)

    def test_run_identity_and_commit_required(self):
        for key, value in [('GITHUB_RUN_ID', '0'), ('GITHUB_RUN_ATTEMPT', '-1'), ('GITHUB_SHA', 'HEAD')]:
            with self.subTest(key=key), self.assertRaisesRegex(RuntimeError, 'IDENTITY'):
                self.check({**self.env, key: value})

    def test_different_checkout_rejected(self):
        with self.assertRaisesRegex(RuntimeError, 'CHECKOUT'):
            self.check({**self.env, 'GITHUB_WORKSPACE': str(self.root / 'other')})


class CommandTests(unittest.TestCase):
    def test_nsis_D_value_is_quoted_for_builder_second_parser_and_last(self):
        exe = r'C:\task space\中文\setup.exe'
        destination = r'C:\task space\安装 副本'
        line = MODULE.nsis_command(exe, destination)
        self.assertEqual(line, '"' + exe + '" /S /currentuser /D="' + destination + '"')
        self.assertEqual(line.split(' /D=', 1)[1], '"' + destination + '"')
        self.assertNotIn('"/D=', line)

    def test_shell_metacharacters_are_literal_without_shell(self):
        destination = r'C:\task & ^ % (目录)\安装 副本'
        self.assertTrue(MODULE.nsis_command(r'C:\task\setup.exe', destination).endswith('/D="' + destination + '"'))

    def test_quote_control_unc_relative_ads_traversal_rejected(self):
        for value in [r'C:\bad"\安装 副本', 'C:\\bad\n\\安装 副本', r'\\server\share\安装 副本',
                      r'C:安装 副本', r'C:\..\安装 副本', r'C:\x:ads\安装 副本', 'C:\\安装 副本.']:
            with self.subTest(value=value), self.assertRaises(RuntimeError):
                MODULE.nsis_command(r'C:\task\setup.exe', value)

    def test_coverage_path_requires_both_chinese_and_space(self):
        for value in [r'C:\installation', r'C:\安装副本', r'C:\install copy']:
            with self.subTest(value=value), self.assertRaisesRegex(RuntimeError, 'CHINESE_AND_SPACE'):
                MODULE.nsis_command(r'C:\task\setup.exe', value)

    def test_no_force_run_allusers_or_uninstall_flags(self):
        line = MODULE.nsis_command(r'C:\task\setup.exe', r'C:\task\安装 副本')
        self.assertNotIn('force-run', line)
        self.assertNotIn('allusers', line)
        self.assertNotIn('uninstall', line)


class FileTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        # macOS exposes /var as a system alias; test inside the real directory
        # so the strict no-links guard can inspect the fixture under test.
        self.root = Path(self.temporary.name).resolve()

    def tearDown(self):
        self.temporary.cleanup()

    def file(self, name, value=b'original'):
        result = self.root / name
        result.parent.mkdir(parents=True, exist_ok=True)
        result.write_bytes(value)
        return result

    def test_owned_portable_path_and_outside_rejection(self):
        allowed = self.root / 'allowed'; self.file('allowed/a')
        self.assertEqual(MODULE.owned_path('allowed/a', allowed, root=self.root), allowed / 'a')
        for value in ['../outside', '/absolute', 'C:/absolute', 'allowed/../other', 'allowed//a', 'allowed/./a', 'allowed\\a']:
            with self.subTest(value=value), self.assertRaises(RuntimeError):
                MODULE.owned_path(value, allowed, root=self.root)

    def test_inventory_rejects_hardlink(self):
        source = self.file('payload/a')
        os.link(source, self.root / 'payload/b')
        with self.assertRaisesRegex(RuntimeError, 'NONHARDLINK'):
            MODULE.inventory(self.root / 'payload')

    def test_inventory_detects_changed_byte(self):
        path = self.file('payload/a')
        before = MODULE.inventory(path.parent)
        path.write_bytes(b'changed!')
        with self.assertRaisesRegex(RuntimeError, 'CANDIDATE_PAYLOAD_CHANGED'):
            MODULE.compare_payload(before, MODULE.inventory(path.parent), set())

    def test_normal_installer_binds_the_original_build_output_version_config_and_bytes(self):
        source = self.root / 'apps/desktop/release/current/win-unpacked'; source.mkdir(parents=True)
        installer = self.file('apps/desktop/release/current/MultiZen-0.4.7-windows-x64-setup.exe', b'fixture installer')
        config = self.file('builder.json', json.dumps({'extends': str(self.root / 'apps/desktop/packaging/windows/x64.json')}).encode())
        row = {'path': installer.relative_to(self.root).as_posix(), 'sha256': MODULE.digest(installer), 'bytes': installer.stat().st_size,
               'config': 'builder.json', 'configSha256': MODULE.digest(config), 'publish': 'never'}
        self.assertEqual(MODULE.validate_normal_installer(source, row, '0.4.7', self.root), (installer, config))
        for changed in ({**row, 'publish': 'always'}, {**row, 'sha256': 'f' * 64}):
            with self.assertRaises(RuntimeError): MODULE.validate_normal_installer(source, changed, '0.4.7', self.root)
        with self.assertRaisesRegex(RuntimeError, 'LAYOUT'): MODULE.validate_normal_installer(source, row, '0.4.6', self.root)
        installer.write_bytes(b'new build same name')
        with self.assertRaisesRegex(RuntimeError, 'BYTES_CHANGED'): MODULE.validate_normal_installer(source, row, '0.4.7', self.root)

    def test_only_explicit_producer_and_nsis_files_allowed(self):
        self.file('payload/resources/app.asar')
        before = MODULE.inventory(self.root / 'payload')
        self.file('payload/resources/elevate.exe')
        after = MODULE.inventory(self.root / 'payload')
        self.assertEqual(MODULE.compare_payload(before, after, {'resources/elevate.exe'})[0]['path'], 'resources/elevate.exe')
        self.file('payload/unknown.exe')
        with self.assertRaisesRegex(RuntimeError, 'UNEXPECTED'):
            MODULE.compare_payload(before, MODULE.inventory(self.root / 'payload'), {'resources/elevate.exe'})

    def test_sqlite_binding_set_catches_nested_copy(self):
        self.file('payload/resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node')
        first = MODULE.sqlite_inventory(MODULE.inventory(self.root / 'payload'))
        self.file('payload/resources/app.asar.unpacked/node_modules/nested/node_modules/better-sqlite3/build/Release/better_sqlite3.node')
        second = MODULE.sqlite_inventory(MODULE.inventory(self.root / 'payload'))
        self.assertEqual(len(first), 1); self.assertEqual(len(second), 2)
        self.assertNotEqual(first, second)

    def test_no_sqlite_binding_rejected(self):
        self.file('payload/a')
        with self.assertRaisesRegex(RuntimeError, 'SQLITE_BINDINGS'):
            MODULE.sqlite_inventory(MODULE.inventory(self.root / 'payload'))

    def test_reparse_attribute_rejected_without_real_junction(self):
        path = self.file('payload/a')
        actual = path.lstat()
        class Redirected:
            st_mode = actual.st_mode
            st_file_attributes = 0x400
        with patch.object(Path, 'lstat', return_value=Redirected()), self.assertRaisesRegex(RuntimeError, 'REPARSE'):
            MODULE.no_links(path)

    def test_hashes_and_manifest_bind_source_commit(self):
        candidate = {'platformKey': 'win32-x64', 'sourceCommit': 'a' * 40, 'runtimeVersion': '26.11.9',
                     'entryProtocol': 'socks5', 'hostProtocolVersion': 1}
        for field, name in MODULE.HASH_PATHS.items():
            if field != 'runtimeManifestSha256':
                candidate[field] = MODULE.digest(self.file('payload/' + name))
        manifest = {'schemaVersion': 2, 'platformKey': 'win32-x64', 'sourceCommit': candidate['sourceCommit'],
                    'version': '26.11.9', 'entryProtocol': 'socks5',
                    'core': {'file': 'xray.exe', 'sha256': candidate['coreSha256']},
                    'host': {'file': 'XrayHost.exe', 'sha256': candidate['hostSha256'], 'protocolVersion': 1}}
        manifest_file = self.file('payload/resources/xray/manifest.runtime.json', json.dumps(manifest).encode())
        candidate['runtimeManifestSha256'] = MODULE.digest(manifest_file)
        MODULE.check_hashes(self.root / 'payload', candidate)
        with self.assertRaisesRegex(RuntimeError, 'IDENTITY'):
            MODULE.check_hashes(self.root / 'payload', {**candidate, 'sourceCommit': 'b' * 40})
        self.file('payload/MultiZen.exe', b'mutated')
        with self.assertRaisesRegex(RuntimeError, 'DIGEST'):
            MODULE.check_hashes(self.root / 'payload', candidate)

    def test_mismatched_install_retains_raw_registry_and_exact_target_diagnostic(self):
        destination = self.root / 'MultiZen 安装 副本'
        rows = MODULE.registry_snapshot(FakeRegistry())
        for row in rows:
            if row['hive'] == 'HKCU' and row['view'] == '64':
                row['exists'] = True
                row['values'] = {'InstallLocation': r'C:\truncated'} if row['key'] == MODULE.INSTALL_KEY else {}
        report = {}
        with self.assertRaisesRegex(RuntimeError, 'INSTALL_LOCATION_MISMATCH'):
            MODULE.record_installed_registry(report, rows, destination, 'MultiZen 0.4.6')
        self.assertIs(report['registryAfter'], rows)
        diagnostic = report['nativeTargetDiagnostic']
        self.assertEqual(diagnostic['registeredLocations'][0]['rawValue'], r'C:\truncated')
        self.assertFalse(diagnostic['exactRequestedDirectory']['exists'])
        self.assertFalse(diagnostic['exactRequestedExecutable']['exists'])
        self.assertFalse(diagnostic['alternativeInstallLocationsProbed'])
        self.assertEqual(diagnostic['expectedUninstallDisplayName'], 'MultiZen 0.4.6')


class FakeRegistry:
    HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE = 'HKCU', 'HKLM'
    KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY = 1, 2, 4
    REG_SZ, REG_EXPAND_SZ = 1, 2
    def __init__(self, records=None, error=None):
        self.records = records or {}; self.error = error; self.calls = []
    class Handle:
        def __init__(self, values): self.values = values
        def __enter__(self): return self
        def __exit__(self, *args): pass
    def OpenKey(self, hive, key, reserved, access):
        self.calls.append((hive, key, access))
        if self.error: raise self.error
        identity = (hive, key, access)
        if identity not in self.records: raise FileNotFoundError()
        return self.Handle(self.records[identity])
    def QueryInfoKey(self, handle): return (0, len(handle.values), 0)
    def EnumValue(self, handle, index): return handle.values[index]


class RegistryTests(unittest.TestCase):
    def test_uuid_matches_builder_25(self):
        self.assertEqual(MODULE.APP_GUID, '68ab3620-d415-5ac1-8ab6-cf75ca0d3558')

    def test_all_eight_exact_key_hive_view_combinations(self):
        reg = FakeRegistry(); result = MODULE.registry_snapshot(reg)
        MODULE.require_absent_registry(result)
        self.assertEqual(len(reg.calls), 8)
        self.assertEqual({row[2] for row in reg.calls}, {3, 5})

    def test_any_registration_even_empty_key_refused(self):
        for hive in ('HKCU', 'HKLM'):
            for view in (3, 5):
                for key in (MODULE.INSTALL_KEY, MODULE.UNINSTALL_KEY):
                    with self.subTest(hive=hive, view=view, key=key), self.assertRaisesRegex(RuntimeError, 'EXISTING_APP'):
                        MODULE.require_absent_registry(MODULE.registry_snapshot(FakeRegistry({(hive, key, view): []})))

    def test_access_denied_and_unknown_error_never_mean_absent(self):
        for error in (PermissionError('denied'), OSError('unobservable')):
            with self.subTest(error=type(error).__name__), self.assertRaises(type(error)):
                MODULE.registry_snapshot(FakeRegistry(error=error))

    def test_raw_registry_values_are_bounded_and_cannot_pass_when_truncated(self):
        values = [('InstallLocation', 'x' * 5000, FakeRegistry.REG_SZ)]
        rows = MODULE.registry_snapshot(FakeRegistry({('HKCU', MODULE.INSTALL_KEY, 5): values}))
        present = next(row for row in rows if row['exists'])
        self.assertEqual(len(present['values']['InstallLocation']), 4096)
        self.assertEqual(present['truncatedValues'], ['InstallLocation'])
        with self.assertRaisesRegex(RuntimeError, 'TRUNCATED'):
            MODULE.validate_installed_registry(rows, PureWindowsPath(r'C:\owned'), 'MultiZen 0.4.6')

    def test_missing_or_duplicate_view_rejected(self):
        result = MODULE.registry_snapshot(FakeRegistry())
        for rows in (result[:-1], result[:-1] + [result[0]]):
            with self.assertRaisesRegex(RuntimeError, 'COMPLETE'):
                MODULE.require_absent_registry(rows)

    def installed_rows(self):
        destination = PureWindowsPath(r'C:\task\安装 副本')
        uninstaller = str(destination / 'Uninstall MultiZen.exe')
        rows = MODULE.registry_snapshot(FakeRegistry())
        for row in rows:
            if row['hive'] == 'HKCU' and row['view'] == '64':
                row['exists'] = True
                row['values'] = ({'InstallLocation': str(destination)} if row['key'] == MODULE.INSTALL_KEY else
                                 {'DisplayName': 'MultiZen 0.4.6', 'UninstallString': '"' + uninstaller + '" /currentuser',
                                  'QuietUninstallString': '"' + uninstaller + '" /currentuser /S'})
        return destination, rows

    def test_installed_registration_binds_owned_location(self):
        destination, rows = self.installed_rows()
        MODULE.validate_installed_registry(rows, destination, 'MultiZen 0.4.6')
        for row in rows:
            if row['exists'] and row['key'] == MODULE.INSTALL_KEY:
                row['values']['InstallLocation'] = r'C:\other'
        with self.assertRaisesRegex(RuntimeError, 'LOCATION_MISMATCH'):
            MODULE.validate_installed_registry(rows, destination, 'MultiZen 0.4.6')

    def test_machine_wide_registration_refused(self):
        destination, rows = self.installed_rows()
        rows[-1]['exists'] = True
        with self.assertRaisesRegex(RuntimeError, 'PER_USER'):
            MODULE.validate_installed_registry(rows, destination, 'MultiZen 0.4.6')

    def test_uninstall_display_name_binds_exact_product_and_version(self):
        for display_name in ('MultiZen', 'MultiZen 0.4.60', 'MultiZen 0.4.6 extra', 'multizen 0.4.6'):
            destination, rows = self.installed_rows()
            for row in rows:
                if row['exists'] and row['key'] == MODULE.UNINSTALL_KEY:
                    row['values']['DisplayName'] = display_name
            with self.subTest(display_name=display_name), self.assertRaisesRegex(RuntimeError, 'UNINSTALL_REGISTRATION_MISMATCH'):
                MODULE.validate_installed_registry(rows, destination, 'MultiZen 0.4.6')


class EnvironmentTests(unittest.TestCase):
    def test_secrets_and_node_injection_removed_case_insensitively(self):
        original = {'PATH': 'controller', 'SystemRoot': 'C:\\Windows', 'Node_Options': 'bad', 'NODE_PATH': 'bad',
                    'Electron_Run_As_Node': '1', 'github_token': 'secret', 'GH_TOKEN': 'secret', 'XRAY_ENGINE_GITHUB_TOKEN': 'secret'}
        clean = MODULE.clean_environment(original)
        self.assertEqual(clean, {'PATH': 'controller', 'SystemRoot': 'C:\\Windows'})
        self.assertEqual(original['GH_TOKEN'], 'secret')


class CrashDiagnosticTests(unittest.TestCase):
    def setUp(self):
        self.application = r'C:\task\MultiZen-0.4.7-windows-x64-setup.exe'
        self.process = {'pid': 6760, 'exitCode': 3221225477, 'timedOut': False, 'cleanupConfirmed': True,
                        'startedUtc': '2026-12-04T10:00:00+00:00', 'finishedUtc': '2026-12-04T10:00:02+00:00'}
        self.event = {'provider': 'Application Error', 'eventId': 1000, 'recordId': 55, 'timeCreatedUtc': '2026-12-04T10:00:01Z',
            'reportId': '11111111-2222-3333-4444-555555555555', 'processId': 6760, 'appName': PureWindowsPath(self.application).name,
            'appVersion': '0.4.7.0', 'moduleName': 'ntdll.dll', 'moduleVersion': '10.0.1.0', 'exceptionCode': 'c0000005', 'faultOffset': '000000ff'}

    def query(self, events):
        return {'status': 'QUERY_COMPLETE' if events else 'NO_MATCHING_EVENTS', 'queried': len(events), 'queryLimitReached': False, 'events': events}

    def test_exact_public_fault_and_bound_wer_are_diagnostic_only(self):
        wer = {key: self.event[key] for key in MODULE.CRASH.COMMON}; wer.update(provider='Windows Error Reporting', eventId=1001, recordId=56)
        report = MODULE.CRASH.collect(self.application, self.process, lambda *_: self.query([self.event, wer]))
        self.assertEqual(report['status'], 'MATCHED_PUBLIC_CRASH_EVENTS'); self.assertEqual(report['exitCodeHex'], '0xC0000005')
        self.assertFalse(report['installerOutcomeChanged']); self.assertFalse(report['installerRetried'])
        self.assertNotIn(self.application, json.dumps(report)); self.assertEqual(len(report['events']), 2)

    def test_other_pid_executable_time_raw_fields_and_unbound_wer_are_rejected(self):
        bad = [dict(self.event, processId=8), dict(self.event, appName='other.exe'), dict(self.event, timeCreatedUtc='2026-12-04T09:00:00Z'),
               dict(self.event, Message='SECRET'), dict(self.event, moduleName=r'C:\Users\SECRET\module.dll')]
        bad.append({**{key: self.event[key] for key in MODULE.CRASH.COMMON}, 'provider': 'Windows Error Reporting', 'eventId': 1001})
        for event in bad:
            with self.subTest(event=event):
                report = MODULE.CRASH.collect(self.application, self.process, lambda *_: self.query([event]))
                self.assertEqual(report['status'], 'UNAVAILABLE'); self.assertEqual(report['events'], [])
                self.assertNotIn('SECRET', json.dumps(report))

    def test_event_count_and_command_window_are_bounded_before_query(self):
        report = MODULE.CRASH.collect(self.application, self.process, lambda *_: self.query([self.event]*9))
        self.assertEqual(report['status'], 'UNAVAILABLE')
        for update in [{'finishedUtc':'2026-12-04T11:00:00Z'}, {'pid':1}, {'exitCode':0}, {'timedOut':True}, {'cleanupConfirmed':False}]:
            with self.subTest(update=update), patch.object(MODULE.CRASH, 'query_events') as query:
                self.assertEqual(MODULE.CRASH.collect(self.application, {**self.process, **update})['status'], 'UNAVAILABLE')
                query.assert_not_called()

    def test_no_event_timeout_and_errors_do_not_disclose_raw_output(self):
        self.assertEqual(MODULE.CRASH.collect(self.application, self.process, lambda *_: self.query([]))['status'], 'NO_MATCHING_PUBLIC_CRASH_EVENT')
        for error in [subprocess.TimeoutExpired('SECRET COMMAND',10,output=b'SECRET'), RuntimeError('SECRET LOG')]:
            with patch.object(MODULE.CRASH, 'query_events', side_effect=error):
                report = MODULE.CRASH.collect(self.application, self.process)
                self.assertEqual(report['status'], 'UNAVAILABLE'); self.assertNotIn('SECRET', json.dumps(report))

    def test_fixed_query_source_is_bound_to_early_python_source(self):
        raw = (MODULE.BASE/'crash-events.ps1').read_bytes().replace(b'\r\n',b'\n')
        self.assertEqual(MODULE.hashlib.sha256(raw).hexdigest(), MODULE.CRASH.QUERY_SOURCE_SHA256)

    def test_original_failed_command_is_not_retried_or_accepted(self):
        with tempfile.TemporaryDirectory() as temp:
            for status in ['UNAVAILABLE', 'MATCHED_PUBLIC_CRASH_EVENTS']:
                verifier = object.__new__(MODULE.Verifier); verifier.output=Path(temp)/'evidence.json'; verifier.task=Path(temp)
                verifier.commands=[]; verifier.report={'cleanupErrors':[]}
                with (patch.object(MODULE,'ROOT',Path(temp)), patch.object(MODULE,'run_owned',return_value=self.process) as run,
                      patch.object(MODULE,'crash_diagnostic',return_value={'status':status}) as diagnostic):
                    with self.assertRaisesRegex(RuntimeError,'OWNED_COMMAND_FAILED_install-nsis'):
                        verifier.command('install-nsis',self.application,[],300)
                    run.assert_called_once(); diagnostic.assert_called_once()
                    self.assertEqual(verifier.commands[0]['exitCode'],3221225477)

    @unittest.skipUnless(sys.platform == 'win32', 'Mocked PowerShell interpreter check is Windows-only')
    def test_powershell_filters_fake_event_source_without_reading_system_logs(self):
        from xml.sax.saxutils import escape
        fields={'AppPath':self.application,'ProcessId':'0x1a68','AppVersion':'0.4.7.0','ModuleName':'ntdll.dll',
                'ModuleVersion':'10.0.1.0','ExceptionCode':'c0000005','FaultingOffset':'ff','IntegratorReportId':self.event['reportId'],
                'UserSid':'SECRET_ACCOUNT','AttachedFiles':'SECRET_PATH'}
        def event_xml(values): return '<Event><EventData>'+''.join('<Data Name="'+key+'">'+escape(value)+'</Data>' for key,value in values.items())+'</EventData></Event>'
        base={'ProviderName':'Application Error','Id':1000,'RecordId':55,'TimeCreated':'2026-12-04T10:00:01Z','Xml':event_xml(fields)}
        fake=[base,dict(base,RecordId=56,Xml=event_xml({**fields,'ProcessId':'0x123'})),
              dict(base,RecordId=57,Xml=event_xml({**fields,'AppPath':r'C:\other\same-name.exe'})),
              dict(base,RecordId=58,TimeCreated='2026-12-04T09:00:00Z'),
              dict(base,RecordId=59,ProviderName='Windows Error Reporting',Id=1001,Xml=event_xml({'ReportId':self.event['reportId'],'AttachedFiles':'SECRET'})),
              dict(base,RecordId=60,ProviderName='Windows Error Reporting',Id=1001,Xml=event_xml({'ReportId':'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'}))]
        wrapper = r'''
$ErrorActionPreference='Stop'
$fakeRows=Get-Content -Raw -LiteralPath $env:MULTIZEN_CRASH_FIXTURE | ConvertFrom-Json
function Get-WinEvent {
 param($LogName,$FilterXPath,$MaxEvents,$ErrorAction)
 $expected="*[System[(EventID=1000 or EventID=1001) and (Provider[@Name='Application Error'] or Provider[@Name='Windows Error Reporting']) and TimeCreated[@SystemTime >= '2026-12-04T09:59:59.0000000Z' and @SystemTime <= '2026-12-04T10:00:04.0000000Z']]]"
 if($LogName -ne 'Application' -or $MaxEvents -ne 32 -or $FilterXPath -cne $expected){throw 'Unbounded query'}
 foreach($row in $fakeRows){$row.TimeCreated=[datetime]::Parse($row.TimeCreated);$row|Add-Member -MemberType ScriptMethod -Name ToXml -Value {return $this.Xml};$row}
}
'''
        with tempfile.TemporaryDirectory() as temp:
            folder=Path(temp); (folder/'events.json').write_text(json.dumps(fake),encoding='utf-8')
            shell=Path(os.environ['SystemRoot'])/'System32/WindowsPowerShell/v1.0/powershell.exe'
            source=wrapper+(MODULE.BASE/'crash-events.ps1').read_text(encoding='utf-8')
            encoded=MODULE.CRASH.base64.b64encode(source.encode('utf-16le')).decode('ascii')
            environment={**os.environ,'MULTIZEN_CRASH_FIXTURE':str(folder/'events.json'),'MULTIZEN_CRASH_APPLICATION':self.application,
                'MULTIZEN_CRASH_PID':'6760','MULTIZEN_CRASH_START':'2026-12-04T09:59:59+00:00','MULTIZEN_CRASH_END':'2026-12-04T10:00:04+00:00'}
            result=subprocess.run([str(shell),'-NoProfile','-NonInteractive','-EncodedCommand',encoded], env=environment,
                                  check=False,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=10,creationflags=subprocess.CREATE_NO_WINDOW)
            self.assertEqual(result.returncode,0,result.stderr.decode('utf-8',errors='replace'))
            self.assertNotIn(b'SECRET',result.stdout)
            value=MODULE.CRASH.validate_result(json.loads(result.stdout.decode('utf-8-sig')),self.application,self.process)
            self.assertEqual([row['recordId'] for row in value['events']],[55,59])


if __name__ == '__main__':
    unittest.main(verbosity=2)
