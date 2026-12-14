"""Strict Windows manual-NSIS evidence adapter. No process/install/network calls.

validate_reports(root, proof, receipt, source) is the producer's pre-copy gate;
its RAW_EVIDENCE result is not a retained-package qualification. validate(...)
also reads the one retained NSIS and checks its bytes, hash and six-field payload.

proof references: gateReport, rawReport, preparationReport, environmentReport,
finalSessionReport, admissionReport, baselineBuildReport (a-source-build),
originalBaselineBuildReport, m4InstallationReport, builderConfigurationFile;
inputs={A,B}; inventories={A,B,oldBefore,oldAfter}; ciphertextReports keyed by
STAGES; prerequisiteGates={product,dataRoundtrip,platformDisabled}.
receipt.packagedUpdater is independently revalidated, never a supplied verdict.
"""
import hashlib
import importlib.util
import json
from pathlib import Path, PureWindowsPath, PurePosixPath
import re
import stat
import subprocess  # list2cmdline is a pure formatter; no subprocess is executed.
import uuid

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location('installer_packaged_updater', HERE / 'updater.py')
U = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(U)
need, referenced = U.need, U.referenced
BASELINE = '6ff86bcc19811531477c9e3edd3fbfb38cb40ca69e7bfe8b93ae56d6250a06ee'
STAGES = ('A-create', 'B-upgrade', 'A-rollback', 'B-restored')
ROUTES = ('xray', 'chain', 'app', 'ordinary')
VERSIONS = ('0.4.6', '0.4.7', '0.4.6', '0.4.7')
RESULT = 'PASS_WINDOWS_MANUAL_NSIS_SEMVER_ROUNDTRIP'
METHOD = 'NSIS_PER_USER_MANUAL'
GUID = str(uuid.uuid5(uuid.UUID('50e065bc-3134-11e6-9bab-38c9862bdaf3'), 'com.multizen.desktop'))
INSTALL_KEY = 'Software\\' + GUID
UNINSTALL_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + GUID
REQUIRED_SOURCES = tuple('scripts/xray-cross-platform/m6/installer-compatibility/' + name for name in
                         ('ci.mjs', 'runtime-contract.mjs', 'installation.py', 'prepare.mjs', 'run-windows.mjs', 'support.mjs')) + (
    'scripts/xray-cross-platform/m4/installation/windows/run-windows.py', U.CHECKER,
    'scripts/xray-cross-platform/m4/installation/windows/crash-diagnostics.py',
    'scripts/xray-cross-platform/m4/installation/windows/crash-events.ps1',
    'scripts/xray-cross-platform/m4/product/support.mjs',
    'scripts/xray-cross-platform/m6/compatibility/inputs.mjs',
    'scripts/xray-cross-platform/m6/compatibility/baseline-support.mjs',
    'scripts/xray-cross-platform/m6/compatibility/baseline-ci.mjs',
    'scripts/xray-cross-platform/m6/compatibility/disabled/source-variant.mjs',
    'scripts/xray-cross-platform/m6/compatibility/posix/ciphertext-snapshot.py',
    'scripts/xray-cross-platform/m6/compatibility/disabled/runtime-contract.mjs',
    'apps/desktop/scripts/fixtures/xray-app-peers.mjs', 'apps/desktop/tests/fixtures/networkServers.ts',
    'apps/desktop/tests/fixtures/network-test-key.pem', 'apps/desktop/tests/fixtures/network-test-cert.pem',
    'apps/desktop/tests/fixtures/network-geo-cert.pem')
HASH_PATHS = {'executableSha256': 'MultiZen.exe', 'appAsarSha256': 'resources/app.asar',
              'coreSha256': 'resources/xray/xray.exe', 'hostSha256': 'resources/xray/XrayHost.exe',
              'packagedSqliteSha256': 'resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node'}


def linked(raw, kept, code):
    need(isinstance(raw, dict) and raw.get('sha256') == kept['sha256'], code)
    need(isinstance(raw.get('path'), str) and raw['path'] and '\0' not in raw['path'], 'NATIVE_REFERENCE_PATH_MISSING')
    # Native absolute paths are preserved as provenance, never followed here.


def win_path(value):
    need(isinstance(value, str) and not any(c in value for c in '"\0\r\n'), 'INVALID_NATIVE_WINDOWS_PATH')
    path = PureWindowsPath(value)
    need(path.is_absolute() and re.fullmatch(r'[A-Za-z]:', path.drive) and all(x not in ('.', '..') for x in path.parts[1:]),
         'EXACT_LOCAL_WINDOWS_PATH_REQUIRED')
    return path


def relative_path(value):
    need(isinstance(value, str) and value and not any(x in value for x in ('\\', ':', '\0'))
         and all(x not in ('', '.', '..') for x in value.split('/')), 'EXACT_PORTABLE_NATIVE_PATH_REQUIRED')
    return PurePosixPath(value)


def native_layout(candidate, prepared, inputs, builder, m4, expected):
    run = 'product-ci-' + expected['runId'] + '-' + expected['runAttempt']
    output = PurePosixPath('apps/desktop/release/xray-product-ci') / run / 'win32-x64'
    executable = relative_path(candidate['executable'])
    need(executable == output / 'win-unpacked/MultiZen.exe', 'NORMAL_B_PACKAGE_OUTPUT_CHANGED')
    actual = win_path(inputs['B']['executable'])
    native_root = actual.parents[len(executable.parts) - 1]
    need(actual == native_root.joinpath(*executable.parts)
         and win_path(prepared['B']['sourceDirectory']) == actual.parent, 'NORMAL_B_NATIVE_WORKSPACE_CHANGED')
    artifact = candidate['nsisInstaller']
    installer = output / ('MultiZen-' + prepared['B']['version'] + '-windows-x64-setup.exe')
    configuration = PurePosixPath('scripts/xray-cross-platform/m4/.runtime') / run / 'win32-x64/builder.json'
    need(relative_path(artifact['path']) == installer and relative_path(artifact['config']) == configuration
         and win_path(prepared['B']['installer']['path']) == native_root.joinpath(*installer.parts), 'NORMAL_B_INSTALLER_OR_CONFIG_PATH_CHANGED')
    need(win_path(builder['extends']) == native_root / 'apps/desktop/packaging/windows/x64.json', 'NORMAL_WINDOWS_X64_CONFIGURATION_REQUIRED')
    installed = relative_path(m4['installed']['executable'])
    need(installed.is_relative_to(PurePosixPath('apps/desktop/release/xray-installation/windows'))
         and installed.name == 'MultiZen.exe'
         and win_path(prepared['installedDirectory']) == native_root.joinpath(*installed.parts).parent, 'EXACT_M4_INSTALLED_DIRECTORY_REQUIRED')
    return native_root


def inventory(records):
    need(isinstance(records, list) and records, 'COMPLETE_WINDOWS_INVENTORY_REQUIRED')
    result = {}
    for row in records:
        name = row['path']
        need(isinstance(name, str) and name and '\\' not in name and ':' not in name and '\0' not in name
             and not name.startswith('/') and (name == '.' or all(x not in ('', '.', '..') for x in name.split('/'))), 'UNSAFE_INVENTORY_PATH')
        need(name not in result, 'DUPLICATE_INVENTORY_ENTRY')
        need(row['type'] in ('file', 'directory'), 'NONORDINARY_INVENTORY_ENTRY')
        if row['type'] == 'file':
            need(type(row['bytes']) is int and row['bytes'] >= 0 and U.SHA.fullmatch(row['sha256']), 'INVALID_INVENTORY_FILE')
        result[name] = row
    return result


def inventory_hash(records):
    inventory(records)
    return hashlib.sha256(json.dumps(records, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def attributes(value, paths=None):
    need(isinstance(value, dict) and value and all(type(x) is int and 0 <= x <= 7 and not x & 1 for x in value.values()),
         'READONLY_OR_UNKNOWN_INSTALLED_PROTECTION')
    if paths is not None:
        need(set(value) == set(paths), 'INCOMPLETE_PROTECTION_SNAPSHOT')


def registry(rows, destination, version):
    combinations = {(h, v, k) for h in ('HKCU', 'HKLM') for v in ('32', '64') for k in (INSTALL_KEY, UNINSTALL_KEY)}
    need(len(rows) == 8 and {(x['hive'], x['view'], x['key']) for x in rows} == combinations, 'EIGHT_REGISTRY_VIEWS_REQUIRED')
    need(all(type(x['exists']) is bool and not x.get('truncatedValues') for x in rows), 'REGISTRY_OBSERVATION_UNKNOWN')
    present = [x for x in rows if x['exists']]
    need(present and all(x['hive'] == 'HKCU' for x in present)
         and {x['key'] for x in present} == {INSTALL_KEY, UNINSTALL_KEY}, 'PER_USER_SAME_APP_REGISTRATION_REQUIRED')
    uninstall = str(win_path(destination) / 'Uninstall MultiZen.exe')
    for row in present:
        values = row['values']
        if row['key'] == INSTALL_KEY:
            need(win_path(values['InstallLocation']) == win_path(destination), 'INSTALL_LOCATION_CHANGED')
        else:
            need(values['DisplayName'] == 'MultiZen ' + version and values['DisplayVersion'] == version
                 and values['UninstallString'] == '"' + uninstall + '" /currentuser'
                 and values['QuietUninstallString'] == '"' + uninstall + '" /currentuser /S', 'INSTALLED_VERSION_OR_UNINSTALLER_CHANGED')


def package_inventory(rows, package, configuration):
    observed = inventory(rows)
    mapping = {**HASH_PATHS, 'manifestSha256': 'resources/xray/' + ('manifest.json' if package['manifestSchemaVersion'] == 1 else 'manifest.runtime.json')}
    need(package['manifestSchemaVersion'] in (1, 2) and package['platformKey'] == 'win32-x64', 'WINDOWS_PACKAGE_SCHEMA_CHANGED')
    need(package['productName'] == 'MultiZen' and isinstance(package['mainSha256'], str)
         and U.SHA.fullmatch(package['mainSha256']), 'GENUINE_APPLICATION_MAIN_REQUIRED')
    for field, path in mapping.items():
        need(U.SHA.fullmatch(package[field]) and observed[path]['type'] == 'file' and observed[path]['sha256'] == package[field], 'PAYLOAD_INVENTORY_HASH_CHANGED:' + field)
    U.inspection(configuration)
    need(observed['resources/app-update.yml']['sha256'] == configuration['sha256']
         and observed['resources/app-update.yml']['bytes'] == configuration['bytes'], 'PAYLOAD_UPDATER_HASH_CHANGED')
    return observed


def saved_fixture(saved, ids):
    need([x['kind'] for x in ids['profiles']] == list(ROUTES) and len({x['id'] for x in ids['profiles']}) == 4, 'FOUR_DISTINCT_ROUTE_PROFILES_REQUIRED')
    nodes = {x['id']: x for x in saved['nodes']}
    proxies = {x['id']: x for x in saved['proxies']}
    instances = {x['id']: x for x in saved['instances']}
    profiles = {x['id']: x for x in saved['profiles']}
    refs = {x['id']: x for x in saved['references']}
    need(len(nodes) == 1 and len(proxies) == 1 and len(instances) == 2 and len(profiles) == 4, 'CONTROLLED_SAVED_FIXTURE_CHANGED')
    need(nodes[ids['nodeId']]['hasAuth'] is True and proxies[ids['proxyId']]['hasAuth'] is True, 'AUTHENTICATED_SAVED_SECRETS_REQUIRED')
    need(instances[ids['enabledId']]['enabled'] is True and instances[ids['disabledId']]['enabled'] is False, 'SAVED_ENABLED_INTENT_CHANGED')
    need(all(instances[key]['proxyId'] == ids['nodeId'] for key in (ids['enabledId'], ids['disabledId'])), 'SAVED_NODE_REFERENCE_CHANGED')
    need(saved['settings']['appProxyMode'] == 'xray' and saved['settings']['appXrayInstanceId'] == ids['enabledId'], 'SAVED_APP_SELECTION_CHANGED')
    routes = {'xray': {'version': 1, 'mode': 'xray', 'instanceId': ids['enabledId']},
              'chain': {'version': 1, 'mode': 'chain', 'upstream': {'source': 'xray', 'instanceId': ids['enabledId']}, 'exitProxyId': ids['proxyId']},
              'app': {'version': 1, 'mode': 'app'}, 'ordinary': {'version': 1, 'mode': 'profile', 'proxyId': ids['proxyId']}}
    for profile in ids['profiles']:
        need(profiles[profile['id']]['network'] == routes[profile['kind']], 'SAVED_ROUTE_REFERENCE_CHANGED')
    need(sorted(x['id'] for x in refs[ids['enabledId']]['references']) == sorted(x['id'] for x in ids['profiles'] if x['kind'] in ('xray', 'chain')), 'CONSUMER_REFERENCES_CHANGED')


def ciphertext_snapshot(value):
    need(value.get('schemaVersion') == 2, 'EXACT_CIPHERTEXT_SNAPSHOT_SCHEMA_REQUIRED')
    files = value.get('databaseFiles')
    need(isinstance(files, list) and [row.get('suffix') for row in files] == ['', '-wal', '-shm', '-journal'],
         'COMPLETE_DATABASE_AND_SIDECAR_SNAPSHOT_REQUIRED')
    for row in files:
        need(type(row.get('exists')) is bool, 'DATABASE_FILE_EXISTENCE_UNKNOWN')
        if not row['exists']:
            need(row['suffix'] != '' and set(row) == {'suffix', 'exists'}, 'DATABASE_FILE_ABSENCE_CHANGED')
            continue
        need(set(row) == {'suffix', 'exists', 'bytes', 'sha256', 'device', 'inode', 'mode', 'mtimeNs'}, 'DATABASE_FILE_SNAPSHOT_FIELDS_CHANGED')
        need(type(row['bytes']) is int and 0 <= row['bytes'] <= 128 * 1024 * 1024
             and isinstance(row['sha256'], str) and U.SHA.fullmatch(row['sha256'])
             and type(row['mode']) is int and stat.S_ISREG(row['mode']), 'DATABASE_FILE_BYTES_OR_MODE_INVALID')
        need(row['suffix'] not in ('-wal', '-journal') or row['bytes'] == 0, 'UNMERGED_DATABASE_JOURNAL_REFUSED')
        for name in ('device', 'inode', 'mtimeNs'):
            pattern = r'0|-?[1-9][0-9]*' if name == 'mtimeNs' else r'0|[1-9][0-9]*'
            need(isinstance(row[name], str) and re.fullmatch(pattern, row[name]), 'EXACT_DECIMAL_DATABASE_IDENTITY_REQUIRED:' + name)


def _reports(root, proof, receipt, source):
    expected, candidate = U.bind_source(root, receipt, source, ('updater.py', 'installer.py'))
    version = receipt['candidate']['version']
    need(expected['platformKey'] == 'win32-x64' and re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version)
         and tuple(map(int, version.split('.'))) > (0, 4, 6), 'STABLE_WINDOWS_UPGRADE_FROM_FROZEN_BASELINE_REQUIRED')
    updater = U.validate(root, receipt['packagedUpdater'], receipt, source)
    fields = {'gate': 'gateReport', 'runtime': 'rawReport', 'preparation': 'preparationReport', 'environment': 'environmentReport',
              'session': 'finalSessionReport', 'admission': 'admissionReport', 'newA': 'baselineBuildReport',
              'oldA': 'originalBaselineBuildReport', 'm4': 'm4InstallationReport', 'builder': 'builderConfigurationFile'}
    raw = {key: referenced(root, proof[name]) for key, name in fields.items()}
    gate, runtime, prepared, environment = (raw[x] for x in ('gate', 'runtime', 'preparation', 'environment'))
    for value in (gate, runtime):
        U.flat_context(value, expected)
    for value in (environment, prepared, raw['admission']):
        U.nested_context(value, expected)
    need(environment['kind'] == 'M6_WINDOWS_INSTALLER_ENVIRONMENT', 'INSTALLER_ENVIRONMENT_KIND_CHANGED')
    U.source_map(environment['sourceSha256'], expected, source, REQUIRED_SOURCES)
    need(all(value['sourceSha256'] == environment['sourceSha256'] for value in (gate, runtime, prepared)), 'INSTALLER_FROZEN_SOURCES_CHANGED')
    need(gate['kind'] == 'M6_WINDOWS_INSTALLER_SEMVER_GATE' and gate['status'] == RESULT and not gate.get('error'), 'INSTALLER_GATE_NOT_ACCEPTED')
    need(runtime['kind'] == 'M6_WINDOWS_INSTALLED_SEMVER_ROUNDTRIP' and runtime['result'] == RESULT, 'REAL_INSTALLED_RUNTIME_REQUIRED')
    need(prepared['kind'] == 'M6_GENUINE_INSTALLER_PREPARATION' and prepared['status'] == 'PASS_GENUINE_INSTALLER_PREPARATION'
         and prepared['oldBaselineUnchanged'] is True, 'GENUINE_INSTALLER_PREPARATION_REQUIRED')
    need(re.fullmatch(r'[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}', runtime['executionId'])
         and gate['executionId'] == runtime['executionId'], 'INSTALLER_EXECUTION_ID_CHANGED')
    for flat, field in [('runtimeSha256', 'rawReport'), ('preparationSha256', 'preparationReport'), ('finalSessionSha256', 'finalSessionReport'),
                        ('environmentSha256', 'environmentReport'), ('admissionSha256', 'admissionReport')]:
        need(gate[flat] == proof[field]['sha256'], 'INSTALLER_GATE_RAW_HASH_CHANGED:' + flat)
    for key, field in [('runtime', 'rawReport'), ('preparation', 'preparationReport'), ('finalSession', 'finalSessionReport')]:
        linked(gate[key], proof[field], 'INSTALLER_GATE_REFERENCE_CHANGED:' + key)
    need(runtime['preparationSha256'] == proof['preparationReport']['sha256'], 'RUNTIME_PREPARATION_CHANGED')
    linked(raw['session']['admission'], proof['admissionReport'], 'SESSION_ADMISSION_CHANGED')
    linked(raw['admission']['preparation'], proof['preparationReport'], 'ADMISSION_PREPARATION_CHANGED')
    need(runtime['admission'] == raw['admission'], 'RUNTIME_ADMISSION_DIFFERS')
    linked(prepared['baselineBuild'], proof['originalBaselineBuildReport'], 'ORIGINAL_BASELINE_BUILD_CHANGED')
    linked(raw['newA']['originalBuild'], proof['originalBaselineBuildReport'], 'NEW_A_ORIGINAL_BUILD_CHANGED')
    linked(prepared['m4Installation'], proof['m4InstallationReport'], 'M4_INSTALLATION_REFERENCE_CHANGED')
    need(set(proof['prerequisiteGates']) == {'product', 'dataRoundtrip', 'platformDisabled'}, 'THREE_PREREQUISITES_REQUIRED')
    for name, field, status in [('product', 'm4Gate', 'PASS_PRODUCT_AND_NSIS_INSTALLATION'),
                               ('dataRoundtrip', 'roundtripGate', 'PASS_APPLICATION_PACKAGE_ROUNDTRIP'),
                               ('platformDisabled', 'disabledGate', 'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP')]:
        reference = proof['prerequisiteGates'][name]
        linked(prepared[field], reference, 'PREREQUISITE_REFERENCE_CHANGED:' + name)
        prerequisite = referenced(root, reference)
        U.flat_context(prerequisite, expected)
        need(prerequisite['status'] == status and prerequisite.get('checks')
             and all(row.get('passed') is True for row in prerequisite['checks']), 'PREREQUISITE_GATE_NOT_ACCEPTED:' + name)
        if name != 'product':
            U.source_map(prerequisite['sourceSha256'], expected, source)
    need(proof['prerequisiteGates']['product']['sha256'] == receipt['packagedUpdater']['productGateReport']['sha256'], 'M4_PRODUCT_GATE_CHANGED')
    for name in ('oldA', 'newA'):
        value = raw[name]
        need(value['kind'] == 'M6_GENUINE_BASELINE_SOURCE_BUILD' and value['status'] == 'PASS_BASELINE_SOURCE_PACKAGE'
             and value['sourceCommit'] == BASELINE and value['sourceCodeUnchanged'] is True, 'GENUINE_UNCHANGED_A_REQUIRED')
        need(all(value['context'].get(k) == expected[k] for k in ('sourceCommit', 'runId', 'runAttempt')), 'BASELINE_BUILD_JOB_CHANGED')
    need(raw['newA']['sourceFiles'] == raw['oldA']['sourceFiles'] and raw['newA']['sourceArchiveSha256'] == raw['oldA']['sourceArchiveSha256']
         and U.SHA.fullmatch(raw['newA']['sourceArchiveSha256']), 'BASELINE_SOURCE_ARCHIVE_CHANGED')
    baseline_files = raw['oldA']['sourceFiles']
    need(isinstance(baseline_files, list) and baseline_files
         and len({row['path'] for row in baseline_files}) == len(baseline_files), 'NONEMPTY_BASELINE_SOURCE_INVENTORY_REQUIRED')
    for row in baseline_files:
        relative_path(row['path'])
        need(isinstance(row['sha256'], str) and U.SHA.fullmatch(row['sha256']), 'BASELINE_SOURCE_DIGEST_REQUIRED')
    need(set(proof['inputs']) == {'A', 'B'} and set(proof['inventories']) == {'A', 'B', 'oldBefore', 'oldAfter'}, 'COMPLETE_INSTALLER_INPUTS_REQUIRED')
    inputs = {role: referenced(root, ref) for role, ref in proof['inputs'].items()}
    inventories = {role: referenced(root, ref) for role, ref in proof['inventories'].items()}
    linked(prepared['oldBaselineInventoryBefore'], proof['inventories']['oldBefore'], 'OLD_A_BEFORE_INVENTORY_CHANGED')
    linked(prepared['oldBaselineInventoryAfter'], proof['inventories']['oldAfter'], 'OLD_A_AFTER_INVENTORY_CHANGED')
    need(inventories['oldBefore'] == inventories['oldAfter'], 'EARLIER_A_PACKAGE_WAS_OVERWRITTEN')
    inventory(inventories['oldBefore'])
    for role, version in [('A', '0.4.6'), ('B', receipt['candidate']['version'])]:
        bound = inputs[role]
        linked(prepared[role]['input'], proof['inputs'][role], 'INSTALLER_BOUND_INPUT_CHANGED:' + role)
        linked(prepared[role]['inventory'], proof['inventories'][role], 'INSTALLER_INVENTORY_REFERENCE_CHANGED:' + role)
        need(bound['kind'] == 'M6_COMPLETE_APPLICATION_INPUT' and bound['role'] == ('baseline' if role == 'A' else 'candidate')
             and bound['package']['version'] == prepared[role]['version'] == version, 'EXACT_A_B_VERSIONS_REQUIRED')
        need(bound['package']['manifestSchemaVersion'] == (1 if role == 'A' else 2), 'EXACT_A_B_PACKAGE_SCHEMAS_REQUIRED')
        need(bound['provenance']['sourceCommit'] == (BASELINE if role == 'A' else expected['sourceCommit']), 'INSTALLER_INPUT_SOURCE_CHANGED')
        need(bound['provenance']['receiptSha256'] == (proof['baselineBuildReport']['sha256'] if role == 'A' else receipt['candidateEvidence']['sha256']), 'INSTALLER_INPUT_RECEIPT_CHANGED')
        package_inventory(inventories[role], bound['package'], prepared[role]['updaterConfiguration'])
        need(isinstance(prepared[role]['installer']['sha256'], str) and U.SHA.fullmatch(prepared[role]['installer']['sha256']), 'EXACT_INSTALLER_SHA256_REQUIRED')
        need(win_path(bound['executable']) == win_path(prepared[role]['sourceDirectory']) / 'MultiZen.exe', 'BOUND_INPUT_EXECUTABLE_CHANGED')
        need(win_path(prepared[role]['installer']['path']).name == 'MultiZen-' + version + '-windows-x64-setup.exe', 'EXACT_INSTALLER_NAME_REQUIRED')
        need(win_path(prepared[role]['installer']['path']).parent == win_path(prepared[role]['sourceDirectory']).parent, 'NORMAL_INSTALLER_LAYOUT_CHANGED')
    need(inputs['A']['package'] == raw['newA']['package'] and all(inputs['A']['package'][key] == raw['oldA']['package'][key]
         for key in ('mainSha256', 'coreSha256', 'hostSha256')), 'GENUINE_A_PAYLOAD_CHANGED')
    b_package = inputs['B']['package']
    need(b_package['manifestSourceCommit'] == expected['sourceCommit'], 'B_RUNTIME_MANIFEST_SOURCE_CHANGED')
    need({key: b_package['manifestSha256' if key == 'runtimeManifestSha256' else key] for key in U.FINGERPRINT_FIELDS} == receipt['subject'], 'INSTALLER_B_PAYLOAD_DIFFERS_FROM_CANDIDATE')
    need(inputs['A']['package']['appAsarSha256'] != b_package['appAsarSha256'] and inputs['A']['package']['mainSha256'] != b_package['mainSha256'], 'DISTINCT_A_B_CODE_REQUIRED')
    need(prepared['B']['updaterConfiguration']['sha256'] == updater['sha256'], 'B_UPDATER_DIFFERS_FROM_RETAINED_CONFIGURATION')
    need(raw['newA']['installerBuild']['installer']['sha256'] == prepared['A']['installer']['sha256'], 'A_NORMAL_INSTALLER_BUILD_CHANGED')
    artifact = candidate['nsisInstaller']
    need(artifact['publish'] == 'never' and type(artifact['bytes']) is int and artifact['bytes'] > 0
         and artifact['sha256'] == prepared['B']['installer']['sha256'] == receipt['testedArtifactSha256']['nsis'], 'NORMAL_B_NSIS_IDENTITY_CHANGED')
    need(prepared['A']['installer']['sha256'] != artifact['sha256'], 'DISTINCT_A_B_INSTALLERS_REQUIRED')
    need(proof['builderConfigurationFile']['sha256'] == artifact['configSha256'] and 'publish' not in raw['builder'], 'NORMAL_BUILDER_CONFIGURATION_CHANGED')
    m4 = raw['m4']
    native_layout(candidate, prepared, inputs, raw['builder'], m4, expected)
    need(m4['status'] == 'PASS_WINDOWS_NSIS_INSTALLATION' and m4['sourceCommit'] == expected['sourceCommit']
         and m4['platformKey'] == 'win32-x64' and m4['cleanupErrors'] == [] and m4['sourceAppUnchanged'] is True, 'M4_NSIS_INSTALLATION_NOT_ACCEPTED')
    producer = m4['producer']
    need(producer['mode'] == 'normal-package-existing-installer' and producer['publish'] == 'never'
         and producer['sourceCandidateUnmodified'] is True and producer['installer'] == artifact['path']
         and producer['installerSha256'] == m4['installed']['installerSha256'] == artifact['sha256']
         and producer['configSha256'] == artifact['configSha256'], 'NORMAL_NSIS_WAS_REPACKED_OR_REPLACED')
    need(m4['updaterConfiguration']['sha256'] == updater['sha256'], 'M4_INSTALLED_UPDATER_CHANGED')
    return expected, candidate, raw, inputs, inventories, updater


def validate_reports(root, proof, receipt, source):
    versions = ('0.4.6', receipt['candidate']['version'], '0.4.6', receipt['candidate']['version'])
    expected, candidate, raw, inputs, inventories, updater = _reports(root, proof, receipt, source)
    gate, runtime, prepared, session, admission = (raw[x] for x in ('gate', 'runtime', 'preparation', 'session', 'admission'))
    need(all(value['automaticUpdateExecuted'] is False for value in (gate, runtime, prepared))
         and gate['otherPlatformsAccepted'] is False and runtime['otherPlatformsAccepted'] is False
         and gate['publicationAuthorized'] is False, 'MANUAL_WINDOWS_SCOPE_WIDENED')
    need(gate['originalBRestored'] is True and runtime['dataReusedWithoutReset'] is True and runtime['databaseEditedByHarness'] is False,
         'NO_RESET_SAME_USERDATA_ROUNDTRIP_REQUIRED')
    need(admission['kind'] == 'M6_OWNED_INSTALLER_SESSION' and admission['protectionModifiedByHarness'] is False, 'OWNED_UNMODIFIED_INSTALLER_SESSION_REQUIRED')
    destination = admission['installedDirectory']
    win_path(destination)
    need(win_path(prepared['installedDirectory']) == win_path(destination), 'INSTALLED_DIRECTORY_CHANGED')
    native_root = native_layout(candidate, prepared, inputs, raw['builder'], raw['m4'], expected)
    data = win_path(admission['data'])
    need(data.is_relative_to(native_root / 'scripts/xray-cross-platform/m6/installer-compatibility/.runtime')
         and not data.is_relative_to(win_path(destination)), 'OWNED_EXTERNAL_USERDATA_REQUIRED')
    need(runtime['installationSession'].replace('\\', '/').endswith('/' + runtime['executionId'] + '/session.json'), 'INSTALLER_SESSION_EXECUTION_CHANGED')
    need(session['status'] == 'RUNNING' and session['pending'] is None and session['currentRole'] == 'B'
         and session['originalBRestored'] is True and session['transitions'] == runtime['installations'], 'COMPLETE_RESTORED_SESSION_REQUIRED')
    need(len(runtime['stages']) == len(runtime['installations']) == 4
         and [x['name'] for x in runtime['stages']] == list(STAGES), 'FOUR_INSTALLED_APPLICATION_STAGES_REQUIRED')
    need(runtime['inputs']['baseline'] == inputs['A'] and runtime['inputs']['candidate'] == inputs['B'], 'RUNTIME_FROZEN_INPUTS_CHANGED')
    need(set(proof['ciphertextReports']) == set(STAGES), 'FOUR_RAW_CIPHERTEXT_REPORTS_REQUIRED')
    original_b = inventory(admission['originalBInventory'])
    need(inventory_hash(admission['originalBInventory']) == raw['m4']['installed']['inventorySha256'], 'INITIAL_M4_B_PAYLOAD_CHANGED')
    attributes(admission['originalBAttributes'], original_b)
    registry(admission['initialRegistry'], destination, receipt['candidate']['version'])
    account = admission['account']
    need(all(isinstance(account[x], str) and U.SHA.fullmatch(account[x]) for x in ('sidSha256', 'profileSha256')), 'SAME_SID_PROFILE_REQUIRED')
    need(set(admission['userDataIdentity']) == {'device', 'inode'} and all(isinstance(x, str) and x for x in admission['userDataIdentity'].values()), 'ORIGINAL_USERDATA_IDENTITY_REQUIRED')
    first, generations = runtime['stages'][0], set()
    saved_fixture(first['savedState'], runtime['fixtureIds'])
    need(len(runtime['fixtureProcesses']) == 1 and runtime['fixtureProcesses'][0]['stopped'] is True, 'INDEPENDENT_FIXTURE_CLEANUP_REQUIRED')
    peer = runtime['fixtureProcesses'][0]
    need(type(peer['pid']) is int and peer['pid'] > 1, 'FIXTURE_PEER_IDENTITY_REQUIRED')
    previous_hash, previous_attributes = inventory_hash(admission['originalBInventory']), admission['originalBAttributes']
    previous_role = 'B'
    for index, (name, version) in enumerate(zip(STAGES, versions)):
        role = 'A' if index % 2 == 0 else 'B'
        stage, install = runtime['stages'][index], runtime['installations'][index]
        need(stage['packageRole'] == ('baseline' if role == 'A' else 'candidate') and stage['package'] == inputs[role]['package']
             and stage['package']['version'] == version, 'INSTALLED_STAGE_PACKAGE_CHANGED')
        need(install['stage'] == name and install['status'] == 'PASS_REAL_NSIS_TRANSITION'
             and install['fromRole'] == previous_role and install['toRole'] == role
             and install['fromVersion'] == prepared[previous_role]['version'] and install['toVersion'] == version
             and install['installer'] == prepared[role]['installer'], 'REAL_FIXED_INSTALLER_TRANSITION_REQUIRED')
        need(install['protectionModifiedByHarness'] is False and install['account'] == account
             and install['process']['exitCode'] == 0 and install['process']['timedOut'] is False
             and install['process']['cleanupConfirmed'] is True, 'INSTALLER_EXIT_OR_CLEANUP_UNKNOWN')
        need(install['nativeCommandLine'] == subprocess.list2cmdline([prepared[role]['installer']['path']]) + ' /S /currentuser /D="' + destination + '"',
             'EXACT_PER_USER_NSIS_COMMAND_REQUIRED')
        need(install['beforeInventorySha256'] == previous_hash and install['beforeAttributes'] == previous_attributes, 'INSTALLED_TRANSITION_CHAIN_BROKEN')
        registry(install['registryBefore'], destination, prepared[previous_role]['version'])
        registry(install['registryAfter'], destination, version)
        additions = install['installerAddedFiles']
        need({x['path'] for x in additions} <= {'Uninstall MultiZen.exe', 'uninstallerIcon.ico'}
             and any(x['path'] == 'Uninstall MultiZen.exe' for x in additions) and all(x['type'] == 'file' for x in additions), 'REAL_UNINSTALLER_AND_ONLY_KNOWN_ADDITIONS_REQUIRED')
        after = sorted(inventories[role] + additions, key=lambda x: x['path'])
        need(inventory_hash(after) == install['afterInventorySha256'], 'AFTER_INSTALL_PAYLOAD_CHANGED')
        attributes(install['afterAttributes'], inventory(after))
        previous_hash, previous_attributes, previous_role = install['afterInventorySha256'], install['afterAttributes'], role
        if index == 3:
            need(after == admission['originalBInventory'] and previous_attributes == admission['originalBAttributes'], 'ORIGINAL_B_BYTES_OR_PROTECTION_NOT_RESTORED')
        need(stage['result'] == 'PASS_APPLICATION_STAGE' and stage['savedState'] == first['savedState'], 'REAL_PRESERVED_APPLICATION_STAGE_REQUIRED')
        isolation = stage['isolation']
        need(isolation['userData'] == first['isolation']['userData'] and isolation['applicationExecutable'] == first['isolation']['applicationExecutable']
             and isolation['userDataVerified'] is True and isolation['sessionDataVerified'] is True and isolation['userProfilesReused'] is False, 'SAME_INSTALLED_APP_AND_USERDATA_REQUIRED')
        need(native_root.joinpath(*relative_path(isolation['userData']).parts) == data
             and native_root.joinpath(*relative_path(isolation['applicationExecutable']).parts) == win_path(destination) / 'MultiZen.exe', 'ADMITTED_INSTALLED_PATHS_CHANGED')
        need(stage['runtime'] == {'electron': '33.4.11', 'modules': '130'} and stage['storageAvailable'] is True
             and stage['account'] == account and stage['applicationSidSha256'] == account['sidSha256'], 'REAL_SAME_ACCOUNT_ENCRYPTION_REQUIRED')
        need(stage['preflight']['integrity'] is True and stage['preflight']['storage'] is True and stage['credentialReadbackAbsent'] is True
             and stage['packageUnchanged'] is True and isinstance(stage['generation'], str) and stage['generation'], 'NATIVE_PACKAGE_RUNTIME_REQUIRED')
        generations.add(stage['generation'])
        need(stage['applicationCleanup']['confirmed'] is True and stage['applicationCleanup'].get('forced') is not True
             and stage['runtimeCleanup']['confirmed'] is True and stage['runtimeCleanup'].get('forced') is not True
             and stage['cleanupErrors'] == [] and stage['pageErrors'] == [], 'APPLICATION_CLEANUP_UNKNOWN')
        need([x['kind'] for x in stage['requests']] == list(ROUTES), 'FOUR_ROUTE_REQUESTS_REQUIRED')
        for request in stage['requests']:
            need(request['geoIp'] == '192.0.2.44' and request['controlledGeoHits'] > 0
                 and (request['xrayPeerRequests'] > 0) == (request['kind'] != 'ordinary')
                 and (request['authenticatedExitRequests'] > 0) == (request['kind'] in ('chain', 'ordinary')), 'REAL_AUTHENTICATED_ROUTES_REQUIRED')
        ciphertext = referenced(root, proof['ciphertextReports'][name])
        ciphertext_snapshot(ciphertext)
        need(stage['ciphertext'] == ciphertext and ciphertext['status'] == 'PASS_READ_ONLY_CIPHERTEXT_SNAPSHOT'
             and ciphertext['databaseUnchangedDuringRead'] is True and ciphertext['decryptionExecuted'] is False
             and len(ciphertext['credentials']) == 2 and ciphertext['credentials'] == first['ciphertext']['credentials'], 'ORIGINAL_ENCRYPTED_CREDENTIALS_CHANGED')
        credentials = {row['id']: row for row in ciphertext['credentials']}
        need(set(credentials) == {runtime['fixtureIds']['nodeId'], runtime['fixtureIds']['proxyId']}, 'EXACT_CREDENTIAL_IDENTITIES_REQUIRED')
        for identifier, protocol in [(runtime['fixtureIds']['nodeId'], 'vless'), (runtime['fixtureIds']['proxyId'], 'socks5')]:
            row = credentials[identifier]
            need(row['protocol'] == protocol and type(row['bytes']) is int and row['bytes'] >= 16
                 and isinstance(row['ciphertextSha256'], str) and U.SHA.fullmatch(row['ciphertextSha256']), 'COMPLETE_ENCRYPTED_CREDENTIAL_REQUIRED')
        for witness in (stage['independentBefore'], stage['independentAfter']):
            need(len(witness['roles']) == 1 and witness['roles'][0]['observation']['status'] == 'same-running'
                 and witness['roles'][0]['pid'] == peer['pid'] and witness['roles'][0]['start'] == first['independentBefore']['roles'][0]['start']
                 and witness['sentinel']['payloadBytes'] == 1024, 'INDEPENDENT_PROCESS_WITNESS_CHANGED')
    need(len(generations) == 4 and runtime['fixtureReclamation']['confirmed'] is True
         and runtime['fixtureReclamation']['roles'][0]['portBindable'] is True and runtime['cleanupErrors'] == [], 'FINAL_RUNTIME_CLEANUP_REQUIRED')
    need(runtime['installationFinal']['status'] == 'PASS_WINDOWS_NSIS_INSTALLER_BYTES_RESTORED'
         and runtime['installationFinal']['originalBRestored'] is True and runtime['installationFinal']['transitions'] == 4
         and runtime['installationFinal']['applicationAcceptanceGranted'] is False and runtime['installationFinal']['otherPlatformsAccepted'] is False,
         'INDEPENDENT_FINAL_INSTALLED_B_CHECK_REQUIRED')
    acceptance = {'status': RESULT, 'platformKey': 'win32-x64', 'method': METHOD, 'versions': list(versions),
                  'realInstallerTransitions': 4, 'realAuthenticatedRequests': 16, 'originalBRestored': True,
                  'automaticUpdateExecuted': False, 'otherPlatformsAccepted': False, 'minimumOsValidationComplete': False, 'publicationAuthorized': False}
    need(gate['acceptance'] == acceptance, 'INSTALLER_GATE_ACCEPTANCE_DIFFERS')
    return {**acceptance, **expected, 'status': 'PASS_WINDOWS_MANUAL_NSIS_RAW_EVIDENCE', 'retainedInstallerVerified': False,
            'installerSemverValidationComplete': False, 'cleanFirstAInstallValidated': False,
            'installerSha256': candidate['nsisInstaller']['sha256'], 'updaterConfigSha256': updater['sha256'],
            'gateReportSha256': proof['gateReport']['sha256'], 'runtimeReportSha256': proof['rawReport']['sha256']}


def validate(root, proof, receipt, source):
    result = validate_reports(root, proof, receipt, source)
    candidate = referenced(root, receipt['candidateEvidence'])
    artifacts = receipt['artifacts']
    need(len(artifacts) == 1 and artifacts[0]['role'] == 'nsis', 'EXACT_RETAINED_WINDOWS_NSIS_REQUIRED')
    artifact = artifacts[0]
    path = referenced(root, artifact, as_json=False)
    need(artifact['sha256'] == candidate['nsisInstaller']['sha256'] == result['installerSha256']
         and type(artifact['bytes']) is int and artifact['bytes'] == path.stat().st_size == candidate['nsisInstaller']['bytes']
         and artifact['payload'] == receipt['subject'], 'RETAINED_NSIS_BYTES_OR_PAYLOAD_CHANGED')
    for requirement, reference in [('product', proof['prerequisiteGates']['product']), ('installation', proof['m4InstallationReport']),
                                    ('data-roundtrip', proof['prerequisiteGates']['dataRoundtrip']), ('platform-disabled', proof['prerequisiteGates']['platformDisabled'])]:
        existing = receipt['requirements'][requirement]
        key = 'gateReport' if requirement in ('data-roundtrip', 'platform-disabled') else 'rawReport'
        need(existing[key]['sha256'] == reference['sha256'], 'INSTALLER_PREREQUISITE_DIFFERS_FROM_RELEASE_REQUIREMENT')
    return {**result, 'status': RESULT, 'retainedInstallerVerified': True}
