"""Synthetic full raw-graph adapter tests; no install, registry, process or network."""
import copy
import importlib.util
import json
import os
from pathlib import Path, PureWindowsPath
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('tested_windows_installer', HERE / 'installer.py')
I = importlib.util.module_from_spec(spec)
spec.loader.exec_module(I)
spec = importlib.util.spec_from_file_location('updater_test_fixtures', HERE / 'test_updater.py')
T = importlib.util.module_from_spec(spec)
spec.loader.exec_module(T)
sha = T.sha


def native(reference):
    return {'path': 'C:\\fixture-reports\\' + reference['path'].replace('/', '\\'), 'sha256': reference['sha256']}


def registry(destination, version):
    rows = []
    uninstall = str(PureWindowsPath(destination) / 'Uninstall MultiZen.exe')
    for hive in ('HKCU', 'HKLM'):
        for view in ('32', '64'):
            for key in (I.INSTALL_KEY, I.UNINSTALL_KEY):
                exists = hive == 'HKCU' and view == '64'
                values = ({'InstallLocation': destination} if key == I.INSTALL_KEY else
                          {'DisplayName': 'MultiZen ' + version, 'DisplayVersion': version,
                           'UninstallString': '"' + uninstall + '" /currentuser',
                           'QuietUninstallString': '"' + uninstall + '" /currentuser /S'}) if exists else {}
                rows.append({'hive': hive, 'view': view, 'key': key, 'exists': exists, 'values': values})
    return rows


class InstallerFixture(T.Fixture):
    def __init__(self, root, mutate=None, **fixture_options):
        super().__init__(root, source_names=I.REQUIRED_SOURCES, mutate=mutate, **fixture_options)
        candidate_version = self.receipt['candidate']['version']
        self.native_root = PureWindowsPath('C:/work/native-repo')
        self.execution = '12345678-1234-4123-8123-123456789abc'
        self.session_relative = 'scripts/xray-cross-platform/m6/installer-compatibility/.runtime/' + self.execution
        self.installed_relative = 'apps/desktop/release/xray-installation/windows/owned/MultiZen installed copy'
        destination = str(self.native_root / self.installed_relative)
        data = str(self.native_root / self.session_relative / 'userData')
        run = 'product-ci-' + self.context['runId'] + '-' + self.context['runAttempt']
        output = 'apps/desktop/release/xray-product-ci/' + run + '/win32-x64'
        config_relative = 'scripts/xray-cross-platform/m4/.runtime/' + run + '/win32-x64/builder.json'
        builder = self.put('builder.json', {'extends': str(self.native_root / 'apps/desktop/packaging/windows/x64.json'),
                                          'electronVersion': '33.4.11'})
        self.nsis = b'tiny synthetic B NSIS - never executable'
        self.candidate.update(executable=output + '/win-unpacked/MultiZen.exe', nsisInstaller={
            'path': output + '/MultiZen-' + candidate_version + '-windows-x64-setup.exe', 'sha256': sha(self.nsis), 'bytes': len(self.nsis),
            'config': config_relative, 'configSha256': builder['sha256'], 'publish': 'never'})
        self.receipt['candidateEvidence'] = self.put('candidate.json', self.candidate)
        self.receipt['testedArtifactSha256'] = {'nsis': sha(self.nsis)}
        package_b = {'version': candidate_version, 'productName': 'MultiZen', 'platformKey': 'win32-x64', 'manifestSchemaVersion': 2,
                     'mainSha256': sha('B main'), 'manifestSourceCommit': self.context['sourceCommit'],
                     **{('manifestSha256' if k == 'runtimeManifestSha256' else k): v for k, v in self.receipt['subject'].items()}}
        package_a = {'version': '0.4.6', 'productName': 'MultiZen', 'platformKey': 'win32-x64', 'manifestSchemaVersion': 1,
                     'mainSha256': sha('A main'), 'manifestSourceCommit': None,
                     **{('manifestSha256' if k == 'runtimeManifestSha256' else k): sha('A ' + k) for k in self.receipt['subject']}}
        package = {'A': package_a, 'B': package_b}
        self.payloads = {}
        for role in ('A', 'B'):
            rows = [{'path': '.', 'type': 'directory'}]
            mapping = {**I.HASH_PATHS, 'manifestSha256': 'resources/xray/' + ('manifest.json' if role == 'A' else 'manifest.runtime.json')}
            rows += [{'path': path, 'type': 'file', 'bytes': 8, 'sha256': package[role][field]} for field, path in mapping.items()]
            rows.append({'path': 'resources/app-update.yml', 'type': 'file', 'bytes': self.inspection['bytes'], 'sha256': self.inspection['sha256']})
            self.payloads[role] = sorted(rows, key=lambda x: x['path'])
        inventories = {role: self.put(role + '-inventory.json', self.payloads[role]) for role in ('A', 'B')}
        inventories.update({key: self.put(key + '.json', self.payloads['A']) for key in ('oldBefore', 'oldAfter')})
        self.additions = {role: [{'path': 'Uninstall MultiZen.exe', 'type': 'file', 'bytes': 7, 'sha256': sha(role + ' uninstall')}]
                          for role in ('A', 'B')}
        installed_b = sorted(self.payloads['B'] + self.additions['B'], key=lambda x: x['path'])
        attributes_b = {row['path']: 0 for row in installed_b}
        source_a = self.native_root / 'scripts/xray-cross-platform/m6/.runtime/baseline/fresh/win-unpacked'
        source_b = self.native_root / output / 'win-unpacked'
        installers = {'A': {'path': str(source_a.parent / 'MultiZen-0.4.6-windows-x64-setup.exe'), 'sha256': sha('A NSIS')},
                      'B': {'path': str(self.native_root / self.candidate['nsisInstaller']['path']), 'sha256': sha(self.nsis)}}
        old_a = {'kind': 'M6_GENUINE_BASELINE_SOURCE_BUILD', 'status': 'PASS_BASELINE_SOURCE_PACKAGE',
                 'sourceCommit': I.BASELINE, 'sourceCodeUnchanged': True, 'context': self.context,
                 'package': copy.deepcopy(package_a), 'sourceFiles': [{'path': 'main.js', 'sha256': sha('source A')}],
                 'sourceArchiveSha256': sha('genuine A archive')}
        old_a_ref = self.put('original-baseline.json', old_a)
        new_a = {**copy.deepcopy(old_a), 'originalBuild': native(old_a_ref), 'package': package_a,
                 'installerBuild': {'installer': installers['A']}}
        new_a_ref = self.put('a-build.json', new_a)
        inputs = {}
        for role, directory in [('A', source_a), ('B', source_b)]:
            inputs[role] = {'kind': 'M6_COMPLETE_APPLICATION_INPUT', 'role': 'baseline' if role == 'A' else 'candidate',
                            'executable': str(directory / 'MultiZen.exe'), 'package': package[role],
                            'provenance': {'sourceCommit': I.BASELINE if role == 'A' else self.context['sourceCommit'],
                                           'receiptSha256': (new_a_ref if role == 'A' else self.receipt['candidateEvidence'])['sha256']}}
        input_refs = {role: self.put(role + '-input.json', value) for role, value in inputs.items()}
        m4 = {'status': 'PASS_WINDOWS_NSIS_INSTALLATION', **self.context, 'cleanupErrors': [], 'sourceAppUnchanged': True,
              'updaterConfiguration': self.inspection, 'installed': {'installerSha256': sha(self.nsis),
                'inventorySha256': I.inventory_hash(installed_b), 'executable': self.installed_relative + '/MultiZen.exe'},
              'producer': {'mode': 'normal-package-existing-installer', 'publish': 'never', 'sourceCandidateUnmodified': True,
                'installer': self.candidate['nsisInstaller']['path'], 'installerSha256': sha(self.nsis), 'configSha256': builder['sha256']}}
        m4_ref = self.put('m4-installation.json', m4)
        prerequisites = {'product': self.proof['productGateReport']}
        for key, status in [('dataRoundtrip', 'PASS_APPLICATION_PACKAGE_ROUNDTRIP'), ('platformDisabled', 'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP')]:
            prerequisites[key] = self.put(key + '-gate.json', {**self.context, 'status': status, 'sourceSha256': self.source_map,
                                                              'checks': [{'name': 'synthetic prerequisite', 'passed': True}]})
        nested = {'GITHUB_SHA': self.context['sourceCommit'], 'GITHUB_RUN_ID': self.context['runId'], 'GITHUB_RUN_ATTEMPT': self.context['runAttempt']}
        environment_ref = self.put('installer-environment.json', {'kind': 'M6_WINDOWS_INSTALLER_ENVIRONMENT', 'context': nested, 'sourceSha256': self.source_map})
        prepared = {'kind': 'M6_GENUINE_INSTALLER_PREPARATION', 'status': 'PASS_GENUINE_INSTALLER_PREPARATION', 'context': nested,
                    'sourceSha256': self.source_map, 'oldBaselineUnchanged': True, 'automaticUpdateExecuted': False,
                    'baselineBuild': native(old_a_ref), 'm4Installation': native(m4_ref),
                    'm4Gate': native(prerequisites['product']), 'roundtripGate': native(prerequisites['dataRoundtrip']),
                    'disabledGate': native(prerequisites['platformDisabled']), 'installedDirectory': destination,
                    'oldBaselineInventoryBefore': native(inventories['oldBefore']), 'oldBaselineInventoryAfter': native(inventories['oldAfter'])}
        for role, directory in [('A', source_a), ('B', source_b)]:
            prepared[role] = {'version': package[role]['version'], 'input': native(input_refs[role]), 'inventory': native(inventories[role]),
                              'updaterConfiguration': self.inspection, 'sourceDirectory': str(directory), 'installer': installers[role]}
        prepared_ref = self.put('preparation.json', prepared)
        account = {'sidSha256': sha('test SID'), 'profileSha256': sha('test profile')}
        admission = {'kind': 'M6_OWNED_INSTALLER_SESSION', 'context': nested, 'preparation': native(prepared_ref), 'account': account,
                     'installedDirectory': destination, 'data': data, 'userDataIdentity': {'device': '12', 'inode': '34'},
                     'initialRegistry': registry(destination, candidate_version), 'originalBInventory': installed_b, 'originalBAttributes': attributes_b,
                     'protectionModifiedByHarness': False}
        admission_ref = self.put('admission.json', admission)
        ids = {'nodeId': 'node-one', 'proxyId': 'proxy-one', 'enabledId': 'enabled-one', 'disabledId': 'disabled-one',
               'profiles': [{'kind': kind, 'id': 'profile-' + kind} for kind in I.ROUTES]}
        networks = [{'version': 1, 'mode': 'xray', 'instanceId': ids['enabledId']},
                    {'version': 1, 'mode': 'chain', 'upstream': {'source': 'xray', 'instanceId': ids['enabledId']}, 'exitProxyId': ids['proxyId']},
                    {'version': 1, 'mode': 'app'}, {'version': 1, 'mode': 'profile', 'proxyId': ids['proxyId']}]
        saved = {'nodes': [{'id': ids['nodeId'], 'hasAuth': True}], 'proxies': [{'id': ids['proxyId'], 'hasAuth': True}],
                 'instances': [{'id': ids['enabledId'], 'proxyId': ids['nodeId'], 'enabled': True},
                               {'id': ids['disabledId'], 'proxyId': ids['nodeId'], 'enabled': False}],
                 'profiles': [{'id': row['id'], 'network': network} for row, network in zip(ids['profiles'], networks)],
                 'references': [{'id': ids['enabledId'], 'references': [{'id': 'profile-xray'}, {'id': 'profile-chain'}]}],
                 'settings': {'appProxyMode': 'xray', 'appXrayInstanceId': ids['enabledId']}}
        credentials = [{'id': ids['nodeId'], 'protocol': 'vless', 'bytes': 64, 'ciphertextSha256': sha('encrypted node')},
                       {'id': ids['proxyId'], 'protocol': 'socks5', 'bytes': 64, 'ciphertextSha256': sha('encrypted proxy')}]
        runtime = {'kind': 'M6_WINDOWS_INSTALLED_SEMVER_ROUNDTRIP', 'result': I.RESULT, **self.context, 'sourceSha256': self.source_map,
                   'executionId': self.execution, 'preparationSha256': prepared_ref['sha256'], 'admission': admission,
                   'automaticUpdateExecuted': False, 'otherPlatformsAccepted': False, 'dataReusedWithoutReset': True,
                   'databaseEditedByHarness': False, 'installationSession': self.session_relative + '/session.json',
                   'inputs': {'baseline': inputs['A'], 'candidate': inputs['B']}, 'fixtureIds': ids,
                   'fixtureProcesses': [{'pid': 100, 'stopped': True}],
                   'fixtureReclamation': {'confirmed': True, 'roles': [{'portBindable': True}]}, 'cleanupErrors': [],
                   'installationFinal': {'status': 'PASS_WINDOWS_NSIS_INSTALLER_BYTES_RESTORED', 'transitions': 4, 'originalBRestored': True,
                                          'applicationAcceptanceGranted': False, 'otherPlatformsAccepted': False}, 'stages': [], 'installations': []}
        ciphertext_refs = {}
        previous, previous_attrs, previous_role = installed_b, attributes_b, 'B'
        for index, name in enumerate(I.STAGES):
            role = 'A' if index % 2 == 0 else 'B'
            after = sorted(self.payloads[role] + self.additions[role], key=lambda x: x['path'])
            attrs = {row['path']: 0 for row in after}
            transition = {'stage': name, 'status': 'PASS_REAL_NSIS_TRANSITION', 'fromRole': previous_role, 'toRole': role,
                          'fromVersion': package[previous_role]['version'], 'toVersion': package[role]['version'],
                          'installer': installers[role], 'protectionModifiedByHarness': False, 'account': account,
                          'process': {'exitCode': 0, 'timedOut': False, 'cleanupConfirmed': True},
                          'nativeCommandLine': subprocess.list2cmdline([installers[role]['path']]) + ' /S /currentuser /D="' + destination + '"',
                          'beforeInventorySha256': I.inventory_hash(previous), 'beforeAttributes': previous_attrs,
                          'registryBefore': registry(destination, package[previous_role]['version']), 'registryAfter': registry(destination, package[role]['version']),
                          'installerAddedFiles': self.additions[role], 'afterInventorySha256': I.inventory_hash(after), 'afterAttributes': attrs}
            ciphertext = {'schemaVersion': 2, 'status': 'PASS_READ_ONLY_CIPHERTEXT_SNAPSHOT', 'databaseUnchangedDuringRead': True,
                          'decryptionExecuted': False, 'credentials': copy.deepcopy(credentials),
                          'databaseFiles': [{'suffix': '', 'exists': True, 'bytes': 53248, 'sha256': sha('database stage ' + str(index)),
                                             'device': '7831860794061730932', 'inode': str(2**64 - 1), 'mode': 33206,
                                             'mtimeNs': str(1796345962109311400 + index)}]
                                          + [{'suffix': suffix, 'exists': False} for suffix in ('-wal', '-shm', '-journal')]}
            ciphertext_refs[name] = self.put(name + '-ciphertext.json', ciphertext)
            witness = {'roles': [{'pid': 100, 'start': 'stable-peer-start', 'observation': {'status': 'same-running'}}], 'sentinel': {'payloadBytes': 1024}}
            stage = {'name': name, 'packageRole': 'baseline' if role == 'A' else 'candidate', 'package': package[role], 'result': 'PASS_APPLICATION_STAGE',
                     'savedState': copy.deepcopy(saved), 'isolation': {'userData': self.session_relative + '/userData',
                       'applicationExecutable': self.installed_relative + '/MultiZen.exe', 'userDataVerified': True, 'sessionDataVerified': True, 'userProfilesReused': False},
                     'runtime': {'electron': '33.4.11', 'modules': '130'}, 'storageAvailable': True, 'account': account,
                     'applicationSidSha256': account['sidSha256'], 'preflight': {'integrity': True, 'storage': True},
                     'credentialReadbackAbsent': True, 'packageUnchanged': True, 'generation': 'fresh-generation-' + str(index),
                     'applicationCleanup': {'confirmed': True}, 'runtimeCleanup': {'confirmed': True}, 'cleanupErrors': [], 'pageErrors': [],
                     'requests': [{'kind': kind, 'geoIp': '192.0.2.44', 'controlledGeoHits': 1, 'xrayPeerRequests': int(kind != 'ordinary'),
                                   'authenticatedExitRequests': int(kind in ('chain', 'ordinary'))} for kind in I.ROUTES],
                     'ciphertext': ciphertext, 'independentBefore': copy.deepcopy(witness), 'independentAfter': copy.deepcopy(witness)}
            runtime['stages'].append(stage)
            runtime['installations'].append(transition)
            previous, previous_attrs, previous_role = after, attrs, role
        runtime_ref = self.put('runtime.json', runtime)
        session_ref = self.put('session.json', {'admission': native(admission_ref), 'status': 'RUNNING', 'pending': None, 'currentRole': 'B',
                                              'originalBRestored': True, 'transitions': runtime['installations']})
        acceptance = {'status': I.RESULT, 'platformKey': 'win32-x64', 'method': I.METHOD, 'versions': ['0.4.6', candidate_version, '0.4.6', candidate_version],
                      'realInstallerTransitions': 4, 'realAuthenticatedRequests': 16, 'originalBRestored': True,
                      'automaticUpdateExecuted': False, 'otherPlatformsAccepted': False, 'minimumOsValidationComplete': False, 'publicationAuthorized': False}
        gate = {'kind': 'M6_WINDOWS_INSTALLER_SEMVER_GATE', 'status': I.RESULT, **self.context, 'sourceSha256': self.source_map,
                'originalBRestored': True, 'automaticUpdateExecuted': False, 'otherPlatformsAccepted': False, 'publicationAuthorized': False,
                'executionId': self.execution, 'runtimeSha256': runtime_ref['sha256'], 'preparationSha256': prepared_ref['sha256'],
                'finalSessionSha256': session_ref['sha256'], 'environmentSha256': environment_ref['sha256'], 'admissionSha256': admission_ref['sha256'],
                'runtime': native(runtime_ref), 'preparation': native(prepared_ref), 'finalSession': native(session_ref), 'acceptance': acceptance}
        self.installer_proof = {'gateReport': self.put('installer-gate.json', gate), 'rawReport': runtime_ref, 'preparationReport': prepared_ref,
                               'environmentReport': environment_ref, 'finalSessionReport': session_ref, 'admissionReport': admission_ref,
                               'baselineBuildReport': new_a_ref, 'originalBaselineBuildReport': old_a_ref, 'm4InstallationReport': m4_ref,
                               'builderConfigurationFile': builder, 'inputs': input_refs, 'inventories': inventories,
                               'ciphertextReports': ciphertext_refs, 'prerequisiteGates': prerequisites}
        self.receipt['requirements'] = {'product': {'rawReport': prerequisites['product']}, 'installation': {'rawReport': m4_ref},
                                        'data-roundtrip': {'gateReport': prerequisites['dataRoundtrip']}, 'platform-disabled': {'gateReport': prerequisites['platformDisabled']}}

    def validate_reports(self):
        return I.validate_reports(self.root, self.installer_proof, self.receipt, self.source)

    def retain(self):
        self.receipt['artifacts'] = [{**self.put('retained/normal-setup.exe', self.nsis), 'role': 'nsis', 'bytes': len(self.nsis), 'payload': self.receipt['subject']}]

    def validate(self):
        return I.validate(self.root, self.installer_proof, self.receipt, self.source)


class InstallerTests(unittest.TestCase):
    def test_real_javascript_roundtrip_preserves_large_file_ids_and_strict_raw_graph(self):
        script = 'let s="";process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>process.stdout.write(JSON.stringify(JSON.parse(s))));'
        def serialize_runtime(name, value):
            if name == 'runtime.json':
                result = subprocess.run([os.environ.get('XRAY_TEST_NODE', 'node'), '-e', script], input=json.dumps(value),
                                        text=True, capture_output=True, timeout=10, check=True)
                value.clear()
                value.update(json.loads(result.stdout))
        with tempfile.TemporaryDirectory() as root:
            f = InstallerFixture(root, mutate=serialize_runtime)
            result = f.validate_reports()
            self.assertEqual(result['status'], 'PASS_WINDOWS_MANUAL_NSIS_RAW_EVIDENCE')
            for stage in f.values['runtime.json']['stages']:
                row = stage['ciphertext']['databaseFiles'][0]
                self.assertEqual(row['device'], '7831860794061730932')
                self.assertEqual(row['inode'], str(2**64 - 1))

    def test_database_identities_reject_numbers_noncanonical_strings_and_single_digit_changes(self):
        for field in ('device', 'inode', 'mtimeNs'):
            for invalid in (7831860794061730932, 1.0, True, '', '01', '+1', '1e18', '1.0', ' 1', '-0'):
                with self.subTest(field=field, invalid=invalid):
                    self.rejected('A-create-ciphertext.json', lambda v, field=field, invalid=invalid:
                                  v['databaseFiles'][0].update({field: invalid}), 'EXACT_DECIMAL_DATABASE_IDENTITY')
            self.rejected('runtime.json', lambda v, field=field: v['stages'][0]['ciphertext']['databaseFiles'][0].update(
                {field: str(int(v['stages'][0]['ciphertext']['databaseFiles'][0][field]) + 1)}), 'ORIGINAL_ENCRYPTED_CREDENTIALS_CHANGED')
        self.rejected('A-create-ciphertext.json', lambda v: v.update(schemaVersion=1), 'SNAPSHOT_SCHEMA_REQUIRED')
        self.rejected('A-create-ciphertext.json', lambda v: v['databaseFiles'].pop(), 'COMPLETE_DATABASE')
        self.rejected('runtime.json', lambda v: v['stages'][0]['ciphertext']['databaseFiles'][0].update(sha256='f' * 64),
                      'ORIGINAL_ENCRYPTED_CREDENTIALS_CHANGED')
        self.rejected('runtime.json', lambda v: v['stages'][0]['ciphertext']['databaseFiles'][0].update(bytes=53249),
                      'ORIGINAL_ENCRYPTED_CREDENTIALS_CHANGED')

    def test_full_raw_cycle_and_actual_retained_nsis_have_different_results(self):
        with tempfile.TemporaryDirectory() as root:
            f = InstallerFixture(root)
            raw = f.validate_reports()
            self.assertEqual(raw['status'], 'PASS_WINDOWS_MANUAL_NSIS_RAW_EVIDENCE')
            self.assertIs(raw['retainedInstallerVerified'], False)
            f.retain()
            qualified = f.validate()
            self.assertEqual(qualified['status'], I.RESULT)
            self.assertEqual(qualified['method'], 'NSIS_PER_USER_MANUAL')
            self.assertIs(qualified['retainedInstallerVerified'], True)
            for key in ('installerSemverValidationComplete', 'automaticUpdateExecuted', 'otherPlatformsAccepted',
                        'minimumOsValidationComplete', 'publicationAuthorized', 'cleanFirstAInstallValidated'):
                self.assertIs(qualified[key], False)
            self.assertEqual(qualified['realAuthenticatedRequests'], 16)

    def rejected(self, filename, mutate, code=None):
        with tempfile.TemporaryDirectory() as root:
            f = InstallerFixture(root, mutate=lambda name, value: mutate(value) if name == filename else None)
            with self.assertRaisesRegex(ValueError, code or '.'):
                f.validate_reports()

    def test_context_sources_and_raw_links_are_independently_bound(self):
        self.rejected('installer-environment.json', lambda v: v['context'].update(GITHUB_RUN_ATTEMPT='3'), 'CONTEXT_CHANGED')
        self.rejected('runtime.json', lambda v: v.update(sourceSha256={'foreign.py': 'f' * 64}), 'FROZEN_SOURCES_CHANGED')
        self.rejected('installer-gate.json', lambda v: v.update(runtimeSha256='f' * 64), 'RAW_HASH_CHANGED')
        self.rejected('session.json', lambda v: v['admission'].update(sha256='f' * 64), 'SESSION_ADMISSION_CHANGED')
        self.rejected('preparation.json', lambda v: v['m4Gate'].update(sha256='f' * 64), 'PREREQUISITE_REFERENCE_CHANGED')

    def test_builder_must_inherit_the_same_workspace_and_publish_configuration(self):
        self.rejected('builder.json', lambda v: v.update(publish=None), 'NORMAL_BUILDER_CONFIGURATION_CHANGED')
        self.rejected('builder.json', lambda v: v.update(extends='C:/other/apps/desktop/packaging/windows/x64.json'), 'CONFIGURATION_REQUIRED')
        self.rejected('candidate.json', lambda v: v['nsisInstaller'].update(config='other/builder.json') if 'nsisInstaller' in v else None,
                      'INSTALLER_OR_CONFIG_PATH_CHANGED')

    def test_repacked_installer_or_payload_and_replaced_source_are_rejected(self):
        self.rejected('m4-installation.json', lambda v: v['producer'].update(mode='rebuilt-from-prepackaged'), 'REPACKED_OR_REPLACED')
        self.rejected('B-input.json', lambda v: v['package'].update(appAsarSha256='f' * 64), 'PAYLOAD_INVENTORY_HASH_CHANGED')
        self.rejected('a-build.json', lambda v: v.update(sourceCommit='f' * 64), 'GENUINE_UNCHANGED_A_REQUIRED')
        self.rejected('a-build.json', lambda v: v.update(sourceFiles=[]), 'BASELINE_SOURCE_ARCHIVE_CHANGED')
        self.rejected('oldAfter.json', lambda v: v.append({'path': 'injected', 'type': 'directory'}), 'EARLIER_A_PACKAGE_WAS_OVERWRITTEN')

    def test_same_versions_and_missing_installer_hash_are_rejected(self):
        self.rejected('preparation.json', lambda v: v['A'].update(version='0.4.7'), 'EXACT_A_B_VERSIONS_REQUIRED')
        self.rejected('preparation.json', lambda v: v['A']['installer'].update(sha256=''), 'EXACT_INSTALLER_SHA256_REQUIRED')
        self.rejected('B-input.json', lambda v: v['package'].update(manifestSourceCommit='f' * 64), 'B_RUNTIME_MANIFEST_SOURCE_CHANGED')
        self.rejected('B-input.json', lambda v: v['package'].update(productName='Other'), 'GENUINE_APPLICATION_MAIN_REQUIRED')

    def test_method_and_global_scope_cannot_be_widened(self):
        for key in ('automaticUpdateExecuted', 'otherPlatformsAccepted', 'publicationAuthorized'):
            self.rejected('installer-gate.json', lambda v, key=key: v.update({key: True}), 'SCOPE_WIDENED')
        for key, value in [('method', 'AUTO_UPDATE'), ('minimumOsValidationComplete', True), ('realAuthenticatedRequests', 17)]:
            self.rejected('installer-gate.json', lambda v, key=key, value=value: v['acceptance'].update({key: value}), 'ACCEPTANCE_DIFFERS')

    def test_partial_duplicate_cycles_and_unrestored_b_are_rejected(self):
        self.rejected('runtime.json', lambda v: v['stages'].pop(), 'FOUR_INSTALLED_APPLICATION_STAGES')
        self.rejected('runtime.json', lambda v: v['stages'][2].update(name='B-upgrade'), 'FOUR_INSTALLED_APPLICATION_STAGES')
        self.rejected('session.json', lambda v: v.update(originalBRestored=False), 'COMPLETE_RESTORED_SESSION')
        self.rejected('session.json', lambda v: v.update(pending={'status': 'RUNNING'}), 'COMPLETE_RESTORED_SESSION')
        self.rejected('runtime.json', lambda v: v['installationFinal'].update(originalBRestored=False), 'FINAL_INSTALLED_B')

    def test_same_sid_userdata_and_actual_installed_paths_are_required(self):
        self.rejected('runtime.json', lambda v: v['stages'][1].update(applicationSidSha256='f' * 64), 'SAME_ACCOUNT_ENCRYPTION')
        self.rejected('runtime.json', lambda v: v['stages'][1]['isolation'].update(userData='elsewhere/data'), 'SAME_INSTALLED_APP_AND_USERDATA')
        self.rejected('runtime.json', lambda v: [s['isolation'].update(applicationExecutable='elsewhere/MultiZen.exe') for s in v['stages']], 'ADMITTED_INSTALLED_PATHS_CHANGED')
        self.rejected('admission.json', lambda v: v.update(data='C:/Users/real-user/profile'), 'OWNED_EXTERNAL_USERDATA')
        self.rejected('runtime.json', lambda v: v.update(databaseEditedByHarness=True), 'NO_RESET_SAME_USERDATA')

    def test_saved_enabled_intent_references_and_encryption_cannot_be_recreated(self):
        self.rejected('runtime.json', lambda v: v['stages'][0]['savedState']['instances'][1].update(enabled=True), 'SAVED_ENABLED_INTENT_CHANGED')
        self.rejected('runtime.json', lambda v: v['stages'][0]['savedState']['references'][0].update(references=[]), 'CONSUMER_REFERENCES_CHANGED')
        self.rejected('runtime.json', lambda v: v['stages'][2].update(storageAvailable=False), 'SAME_ACCOUNT_ENCRYPTION')
        self.rejected('B-upgrade-ciphertext.json', lambda v: v['credentials'][0].update(ciphertextSha256='f' * 64), 'ORIGINAL_ENCRYPTED_CREDENTIALS_CHANGED')
        self.rejected('A-create-ciphertext.json', lambda v: v['credentials'][0].update(protocol='http'), 'COMPLETE_ENCRYPTED_CREDENTIAL_REQUIRED')

    def test_per_user_command_registry_payload_and_protection_are_checked(self):
        self.rejected('runtime.json', lambda v: v['installations'][0].update(nativeCommandLine='installer /allusers'), 'PER_USER_NSIS_COMMAND')
        self.rejected('runtime.json', lambda v: v['installations'][0]['registryAfter'].pop(), 'EIGHT_REGISTRY_VIEWS')
        self.rejected('runtime.json', lambda v: v['installations'][0].update(afterInventorySha256='f' * 64), 'AFTER_INSTALL_PAYLOAD_CHANGED')
        self.rejected('runtime.json', lambda v: v['installations'][0]['afterAttributes'].update({'.': 1}), 'READONLY_OR_UNKNOWN')
        self.rejected('runtime.json', lambda v: v['installations'][0]['process'].update(exitCode=3221225477), 'EXIT_OR_CLEANUP_UNKNOWN')
        self.rejected('runtime.json', lambda v: v['installations'][0]['installerAddedFiles'].append({'path': 'unexpected.dll', 'type': 'file', 'bytes': 1, 'sha256': 'f' * 64}), 'KNOWN_ADDITIONS_REQUIRED')

    def test_authenticated_routes_process_witnesses_and_cleanup_are_required(self):
        self.rejected('runtime.json', lambda v: v['stages'][2]['requests'][1].update(authenticatedExitRequests=0), 'AUTHENTICATED_ROUTES')
        self.rejected('runtime.json', lambda v: v['stages'][2]['independentAfter']['roles'][0].update(pid=99), 'PROCESS_WITNESS_CHANGED')
        self.rejected('runtime.json', lambda v: v['stages'][2].update(generation='fresh-generation-1'), 'FINAL_RUNTIME_CLEANUP')
        self.rejected('runtime.json', lambda v: v['stages'][1]['applicationCleanup'].update(forced=True), 'APPLICATION_CLEANUP_UNKNOWN')
        self.rejected('runtime.json', lambda v: v['fixtureReclamation']['roles'][0].update(portBindable=False), 'FINAL_RUNTIME_CLEANUP')

    def test_actual_retained_nsis_bytes_size_payload_and_requirements_are_mandatory(self):
        for mode in ('missing', 'changed', 'size', 'payload', 'duplicate', 'prerequisite'):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as root:
                f = InstallerFixture(root)
                f.retain()
                if mode == 'missing':
                    f.receipt['artifacts'] = []
                elif mode == 'changed':
                    (Path(root) / f.receipt['artifacts'][0]['path']).write_bytes(b'changed')
                elif mode == 'size':
                    f.receipt['artifacts'][0]['bytes'] += 1
                elif mode == 'payload':
                    f.receipt['artifacts'][0]['payload'] = {**f.receipt['subject'], 'appAsarSha256': 'f' * 64}
                elif mode == 'duplicate':
                    f.receipt['artifacts'].append(copy.deepcopy(f.receipt['artifacts'][0]))
                else:
                    f.receipt['requirements']['installation']['rawReport'] = {'path': 'other.json', 'sha256': 'f' * 64}
                with self.assertRaises(ValueError):
                    f.validate()

    def test_missing_raw_ciphertext_and_unhashed_raw_edit_are_rejected(self):
        with tempfile.TemporaryDirectory() as root:
            f = InstallerFixture(root)
            f.installer_proof['ciphertextReports'].pop('B-restored')
            with self.assertRaisesRegex(ValueError, 'FOUR_RAW_CIPHERTEXT'):
                f.validate_reports()
        with tempfile.TemporaryDirectory() as root:
            f = InstallerFixture(root)
            (Path(root) / 'runtime.json').write_text('{}', encoding='utf-8')
            with self.assertRaisesRegex(ValueError, 'RAW_REFERENCE_BYTES_CHANGED'):
                f.validate_reports()


if __name__ == '__main__':
    unittest.main()
