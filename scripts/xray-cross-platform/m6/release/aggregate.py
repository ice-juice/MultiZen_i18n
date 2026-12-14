"""Read-only local release-evidence aggregation. Never build, install or publish.

Target receipts are a producer contract, not a new native test framework. They
must be emitted in the existing job after its detailed native gates pass.
"""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path, PurePosixPath
import re
import stat

HERE = Path(__file__).resolve().parent
CONTRACT = json.loads((HERE / 'contract.json').read_text(encoding='utf-8'))
SHA256 = re.compile('[0-9a-f]{64}')
MAX_JSON = 2 * 1024 * 1024
MAX_SOURCE_REPORT = 8 * 1024 * 1024
_spec = importlib.util.spec_from_file_location('release_canonical_sources', HERE / 'canonical.py')
CANONICAL = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(CANONICAL)
MAX_SOURCE_MANIFEST = CANONICAL.MAX_MANIFEST_BYTES
_spec = importlib.util.spec_from_file_location('release_updater_evidence', HERE / 'updater.py')
UPDATER = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(UPDATER)
_spec = importlib.util.spec_from_file_location('release_installer_evidence', HERE / 'installer.py')
INSTALLER = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(INSTALLER)
_spec = importlib.util.spec_from_file_location('release_mac_keychain_evidence', HERE / 'mac_keychain.py')
MAC_KEYCHAIN = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(MAC_KEYCHAIN)
_spec = importlib.util.spec_from_file_location('release_mac_keychain_runtime', HERE / 'mac_keychain_runtime.py')
MAC_KEYCHAIN_RUNTIME = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(MAC_KEYCHAIN_RUNTIME)
_spec = importlib.util.spec_from_file_location('release_mac_keychain_closure', HERE / 'mac_keychain_closure.py')
MAC_KEYCHAIN_CLOSURE = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(MAC_KEYCHAIN_CLOSURE)
IMPLEMENTATION_FILES = ('produce.py', 'canonical.py', 'aggregate.py', 'contract.json', 'updater.py', 'installer.py', 'mac_keychain.py', 'mac_keychain_runtime.py', 'mac_keychain_closure.py')


def requirement_names(target):
    return [*CONTRACT['requirements'], *CONTRACT['targets'][target].get('additionalRequirements', [])]


def need(condition, code):
    if not condition: raise ValueError(code)


def json_object(pairs):
    value = {}
    for key, item in pairs:
        need(key not in value, 'DUPLICATE_JSON_KEY:' + key); value[key] = item
    return value


def digest(path):
    value = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''): value.update(block)
    return value.hexdigest()


def owned_file(root, name):
    need(isinstance(name, str) and name and '\\' not in name and ':' not in name, 'RELATIVE_BUNDLE_PATH_REQUIRED')
    path = PurePosixPath(name)
    need(not path.is_absolute() and all(part not in ('', '.', '..') for part in name.split('/')), 'BUNDLE_PATH_ESCAPE')
    actual = root
    for part in path.parts:
        actual /= part
        item = actual.lstat()
        need(not stat.S_ISLNK(item.st_mode) and not getattr(item, 'st_file_attributes', 0) & 0x400, 'BUNDLE_LINK_OR_REPARSE_POINT')
    need(actual.is_file() and actual.resolve().is_relative_to(root), 'REGULAR_OWNED_FILE_REQUIRED')
    return actual


def referenced(root, reference, as_json=True, max_bytes=MAX_JSON):
    need(isinstance(reference, dict) and SHA256.fullmatch(reference.get('sha256', '')), 'EVIDENCE_SHA256_REQUIRED')
    path = owned_file(root, reference.get('path'))
    if not as_json:
        need(digest(path) == reference['sha256'], 'EVIDENCE_BYTES_CHANGED:' + reference['path'])
        return path
    need(path.stat().st_size <= max_bytes, 'BOUNDED_JSON_REQUIRED')
    with path.open('rb') as stream: data = stream.read(max_bytes + 1)
    need(len(data) <= max_bytes, 'BOUNDED_JSON_REQUIRED')
    need(hashlib.sha256(data).hexdigest() == reference['sha256'], 'EVIDENCE_BYTES_CHANGED:' + reference['path'])
    return json.loads(data.decode('utf-8'), object_pairs_hook=json_object)


def fingerprint(value):
    need(set(value) == set(CONTRACT['fingerprintFields']) and all(SHA256.fullmatch(item) for item in value.values()), 'COMPLETE_CANDIDATE_FINGERPRINT_REQUIRED')
    return value


def requirement_status(spec, name):
    if name in ('product', 'installation', 'runtime'): return 'status', spec[name + 'Status']
    return 'result', spec.get('roundTripResult', 'PASS_APPLICATION_PACKAGE_ROUNDTRIP') if name == 'data-roundtrip' else spec.get('disabledResult', 'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP')


def native_job_name(target):
    return ('M5 UNPACKED + APPIMAGE ' if target.startswith('linux-') else 'PRODUCT ') + target


def workflow_invocation(run_record, target, source_commit):
    callee = CONTRACT['targets'][target]['workflow']; caller = run_record['path'].split('@', 1)[0]
    need(re.fullmatch(r'\.github/workflows/[A-Za-z0-9_.-]+\.ya?ml', caller), 'REPOSITORY_WORKFLOW_PATH_REQUIRED')
    if caller == callee: return {'kind': 'direct', 'caller': caller, 'callee': callee, 'sourceCommit': source_commit}
    references = [row for row in run_record.get('referenced_workflows', [])
                  if row.get('path', '').split('@', 1)[0] == CONTRACT['repository'] + '/' + callee]
    need(len(references) == 1 and references[0].get('sha') == source_commit, 'EXACT_REUSABLE_WORKFLOW_SOURCE_REQUIRED')
    return {'kind': 'reusable', 'caller': caller, 'callee': callee, 'sourceCommit': source_commit}


def matching_job_name(name, target, invocation):
    if not isinstance(name, str): return False
    expected = native_job_name(target)
    return name == expected if invocation['kind'] == 'direct' else name.endswith(' / ' + expected) and len(name) > len(expected) + 3


def validate_runtime_reports(root, proof, receipt):
    """Recheck concrete completion/binding, leaving detailed oracles in native jobs."""
    startup = referenced(root, proof['startupReport'])
    need(startup.get('status') == 'PASS_PACKAGED_MULTIZEN_SMOKE' and startup['executableSha256'] == receipt['subject']['executableSha256']
         and len(startup['checks']) == 3 and all(row['passed'] is True for row in startup['checks']), 'ACTUAL_STARTUP_EVIDENCE_REQUIRED')
    native = next((row['runtime'] for row in startup['checks'] if 'runtime' in row), None)
    need(native is not None, 'ACTUAL_STARTUP_RUNTIME_OBSERVATION_MISSING')
    need(native['packaged'] is True and native['electron'] == CONTRACT['toolchain']['electron']
         and native['abi'] == CONTRACT['toolchain']['electronAbi'] and native['platformKey'] == receipt['platformKey'], 'ACTUAL_EMBEDDED_RUNTIME_MISMATCH')
    installation = referenced(root, receipt['requirements']['installation']['rawReport'])
    environment = referenced(root, receipt['environmentEvidence'])
    candidate = referenced(root, receipt['candidateEvidence'])
    need(set(proof['matrices']) == {'ordinary', 'shared'}, 'BOTH_REAL_BROWSER_MATRICES_REQUIRED')
    for kind, expected_count in CONTRACT['runtimeMatrixChecks'].items():
        matrix = referenced(root, proof['matrices'][kind])
        need(matrix.get('result') == 'PASS' and matrix['platformKey'] == receipt['platformKey'] and matrix['packaged'] is True
             and matrix['appVersion'] == receipt['candidate']['version']
             and len(matrix['checks']) == len(set(matrix['checks'])) == expected_count
             and matrix['cleanupErrors'] == [] and matrix['pageErrors'] == [], 'RAW_BROWSER_MATRIX_INCOMPLETE:' + kind)
        for field, value in receipt['subject'].items():
            if field != 'packagedSqliteSha256': need(matrix['candidate'].get(field) == value, 'BROWSER_MATRIX_USES_ANOTHER_PAYLOAD')
        need(matrix['sourceSha256']['scripts/test-network-app.mjs'] == environment['sourceSha256']['apps/desktop/scripts/test-network-app.mjs'], 'BROWSER_HARNESS_SOURCE_CHANGED')
        if receipt['platformKey'].startswith('darwin-'):
            executable = installation['installed']['dmg' if kind == 'ordinary' else 'zip']['executable']
        elif receipt['platformKey'].startswith('linux-'):
            executable = installation['mountIdentity']['mountpoint'] + '/' + PurePosixPath(candidate['executable']).name
        else: executable = installation['installed']['executable']
        need(matrix['applicationExecutable'].removeprefix('<repo>/') == executable.removeprefix('<repo>/'), 'MATRIX_DID_NOT_RUN_INSTALLED_CANDIDATE')
        need(matrix['isolation']['userDataVerified'] is True and matrix['isolation']['sessionDataVerified'] is True
             and matrix['isolation']['userProfilesReused'] is False, 'REAL_MATRIX_ISOLATION_REQUIRED')
        need({row['engine'] for row in matrix['browserProcesses']} == {'cloakbrowser', 'camoufox'}, 'BOTH_REAL_ENGINES_REQUIRED')
        for field in ('applicationCleanup', 'productCleanup', 'browserCleanup'):
            cleanup = matrix[field]
            need(cleanup['confirmed'] is True and cleanup['roles'] and not cleanup.get('forced')
                 and all(row['observation']['status'] in ('missing', 'different', 'same-stopped')
                         and (not row.get('port') or row.get('portBindable') is True) for row in cleanup['roles']), 'OBSERVED_RUNTIME_CLEANUP_REQUIRED')


def validate_linux_session_closure(root, proof, receipt, raw, gate, source, gate_kind):
    controller = referenced(root, proof['controllerReport'])
    session = referenced(root, proof['privateSessionReport'])
    context = referenced(root, proof['sessionContextReport'])
    product = referenced(root, receipt['requirements']['product']['rawReport'])
    need(gate.get('kind') == gate_kind
         and gate.get('controllerSha256') == proof['controllerReport']['sha256'], 'LINUX_ROUNDTRIP_CONTROLLER_BINDING_REQUIRED')
    need(gate.get('cleanupErrors') == [], 'LINUX_SESSION_GATE_CLEANUP_REQUIRED')
    for document in (raw, controller):
        need(all(document.get(key) == gate[key] for key in ('platformKey', 'sourceCommit', 'runId', 'runAttempt', 'sessionId')),
             'LINUX_ROUNDTRIP_SAME_SESSION_REQUIRED')
        need(document.get('privateSessionClosure') == 'DEFERRED_TO_M5_OUTER_GATE'
             and document.get('cleanupErrors') == [], 'LINUX_ROUNDTRIP_INNER_CLEANUP_REQUIRED')
        if source is not None:
            CANONICAL.validate_checkout({'sourceCommit': gate['sourceCommit'], 'platformKey': receipt['platformKey'],
                                         'sourceSha256': document['sourceSha256']}, source)
    need(isinstance(gate.get('sessionId'), str) and gate['sessionId']
         and gate['sessionId'] == session.get('sessionId') == context.get('sessionId')
         and context.get('status') == 'READY_PRIVATE_DESKTOP_SESSION'
         and session.get('sessionContextSha256') == proof['sessionContextReport']['sha256']
         and product.get('privateSessionSha256') == proof['privateSessionReport']['sha256']
         and product.get('sameSourceAfterSession') is True, 'LINUX_ROUNDTRIP_OUTER_HASH_BINDING_REQUIRED')
    need(session.get('status') == 'PASS_PRIVATE_DESKTOP_WRAPPER' and session.get('outerLauncherExitCode') == 0
         and session.get('privateDbusSession') is True and session.get('privateXdgKeyring') is True
         and session.get('secretServiceOwnerConfirmed') is True and session.get('forcedPasswordStore') is False
         and session.get('sandboxBypassed') is False and session.get('globalPolicyChanged') is False
         and session.get('userKeyringOpened') is False and session.get('policyBefore') == session.get('policyAfter')
         and session.get('cleanup', {}).get('keyringStopped') is True
         and session['cleanup'].get('forced') is False, 'LINUX_ROUNDTRIP_NORMAL_OUTER_CLOSURE_REQUIRED')
    need(controller.get('status') == 'PASS_M6_LINUX_CONTROLLER'
         and controller.get('harnessExitCode') == 0 and controller.get('harnessStopped') is True
         and controller.get('fixtureCleanupConfirmed') is True and controller.get('policyCleanupConfirmed') is True
         and controller.get('inputsAndSourcesUnchanged') is True
         and not controller.get('forcedHarnessCleanup') and not controller.get('forcedActorCleanup')
         and gate.get('policyCleanupConfirmed') is True and gate.get('inputsAndSourcesUnchanged') is True,
         'LINUX_ROUNDTRIP_CONTROLLER_CLEANUP_REQUIRED')
    return controller, session, context, product


def validate_linux_roundtrip_closure(root, proof, receipt, raw, gate, source):
    controller, _, _, _ = validate_linux_session_closure(root, proof, receipt, raw, gate, source,
        'M6_LINUX_SAME_SESSION_ROUNDTRIP_GATE')
    need(raw.get('dataResetBetweenStages') is False and raw.get('fixtureCleanup', {}).get('confirmed') is True
         and raw.get('taskRunId') == controller.get('taskRunId') and raw.get('taskRunId')
         and [row.get('packageRole') for row in raw.get('stages', [])] == ['baseline', 'candidate', 'baseline', 'candidate']
         and all(row.get('result') == 'PASS_LINUX_APPLICATION_STAGE' for row in raw['stages'])
         and raw.get('acceptance', {}).get('stageCount') == 4
         and raw['acceptance'].get('authenticatedRequestCount') == 10
         and raw['acceptance'].get('unsupportedRouteRefusals') == 3, 'LINUX_FOUR_STAGE_ACCEPTANCE_REQUIRED')


def validate_linux_disabled_closure(root, proof, receipt, raw, gate, source):
    controller, _, context, product = validate_linux_session_closure(root, proof, receipt, raw, gate, source,
        'M6_SAME_SESSION_LINUX_DISABLED_POLICY_ROUNDTRIP_GATE')
    preparation = referenced(root, proof['preparationReport'], max_bytes=MAX_SOURCE_REPORT)
    need(product.get('sessionId') == gate['sessionId'] and product.get('m6DisabledRequested') is True
         and product.get('m6DisabledPolicyRoundtripAcceptance') is True
         and product.get('m6DisabledRuntimeSha256') == proof['rawReport']['sha256']
         and product.get('m6DisabledControllerSha256') == proof['controllerReport']['sha256']
         and product.get('m6DisabledGateSha256') == proof['gateReport']['sha256']
         and product.get('m6DisabledPreparationSha256') == proof['preparationReport']['sha256'],
         'LINUX_DISABLED_OUTER_ACCEPTANCE_HASH_BINDING_REQUIRED')
    need(gate.get('preparationSha256') == proof['preparationReport']['sha256']
         and preparation.get('m5PreparedRuntimeSha256') == product.get('preparedRuntimeSha256')
         and preparation.get('candidateBPackage') == 'NOT_REQUIRED_BEFORE_M5_SESSION'
         and preparation.get('compatibilityResult') == preparation.get('runtimeResult') == 'NOT_EXECUTED'
         and preparation.get('sessionBound') is False and preparation.get('guiApplicationLaunched') is False,
         'LINUX_DISABLED_PRE_SESSION_PREPARATION_REQUIRED')
    need(controller.get('kind') == 'M6_LINUX_DISABLED_CONTROLLER'
         and gate.get('disabledCommit') == controller.get('disabledCommit') == raw.get('disabledCommit')
         and raw.get('taskRunId') == controller.get('taskRunId') and raw.get('taskRunId')
         and controller.get('actorOrder', {}).get('status') == 'PASS_LOGICAL_ACTOR_LEASE_ORDER'
         and [row.get('stage') for row in controller['actorOrder'].get('completed', [])] == ['B-create', 'D-disabled', 'B-restored']
         and controller['actorOrder'].get('current', 'MISSING') is None,
         'LINUX_DISABLED_THREE_STAGE_CONTROLLER_REQUIRED')
    validation = raw.get('validation', {})
    inventories = raw.get('packageInventories', {})
    need(isinstance(inventories.get('before'), dict) and set(inventories['before']) == {'B', 'D'}
         and all(isinstance(value, str) and SHA256.fullmatch(value) for value in inventories['before'].values())
         and inventories['before'] == inventories.get('after'), 'LINUX_DISABLED_COMPLETE_UNCHANGED_INVENTORIES_REQUIRED')
    need(validation.get('status') == 'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP'
         and validation.get('stages') == 3 and validation.get('publicRouteProbes') == 12
         and validation.get('realAuthenticatedSuccesses') == 9 and validation.get('explicitPolicyRefusals') == 3
         and raw.get('fixtureReclamation', {}).get('confirmed') is True
         and raw.get('browserEnginesLaunched') is False and raw.get('installerSemverUpgradeTested') is False,
         'LINUX_DISABLED_NATIVE_BUSINESS_RESULT_REQUIRED')
    stages = raw.get('stages', [])
    need([row.get('name') for row in stages] == ['B-create', 'D-disabled', 'B-restored']
         and all(row.get('result') == 'PASS_DISABLED_POLICY_STAGE' and row.get('leaseReleaseStatus') == 'CONFIRMED'
                 and row.get('leaseCleanup', {}).get('confirmed') is True
                 and row.get('allApplicationActorsStopped', {}).get('confirmed') is True
                 and row.get('runtimeCleanup', {}).get('confirmed') is True
                 and not row.get('runtimeCleanup', {}).get('forced') for row in stages),
         'LINUX_DISABLED_STAGE_OR_LEASE_CLEANUP_REQUIRED')
    first = stages[0]
    need(type(first.get('account', {}).get('uid')) is int and first['account']['uid'] > 0
         and first['account']['uid'] == first['account'].get('euid'), 'LINUX_DISABLED_ORDINARY_ACCOUNT_REQUIRED')
    for stage in stages:
        need(stage.get('account') == first['account'] and stage.get('session') == first.get('session')
             and stage['session'].get('sessionId') == context['sessionId']
             and stage.get('storage', {}).get('platform') == 'linux' and stage['storage'].get('available') is True
             and stage['storage'].get('backend') == first['storage'].get('backend')
             and stage['storage']['backend'] not in ('basic_text', 'unknown', '', None)
             and SHA256.fullmatch(stage.get('secretServiceOwnerSha256', ''))
             and stage['secretServiceOwnerSha256'] == first['secretServiceOwnerSha256']
             and stage.get('linuxLaunch', {}).get('status') == 'PASS_LINUX_ELECTRON_LAUNCH',
             'LINUX_DISABLED_SAME_REAL_KEYRING_ACCOUNT_REQUIRED')


def validate_requirement(root, name, proof, receipt, spec, artifact_hashes, source=None):
    need(proof.get('status') == 'PASS', 'REQUIREMENT_NOT_PASSED:' + name)
    need(proof['sourceCommit'] == receipt['candidate']['sourceCommit'] and proof['run'] == receipt['run']
         and proof['subject'] == receipt['subject'] and proof['artifactSha256'] == artifact_hashes,
         'REQUIREMENT_USES_ANOTHER_BUILD:' + name)
    need(proof['cleanupConfirmed'] is True, 'REQUIREMENT_CLEANUP_UNCONFIRMED:' + name)
    if name == 'installer-semver':
        qualification = INSTALLER.validate(root, proof, receipt, source)
        return {'status': 'PASS', 'rawReportSha256': proof['rawReport']['sha256'],
                'rawResult': qualification['status'], 'qualification': qualification}
    raw = referenced(root, proof['rawReport'])
    field, expected = requirement_status(spec, name)
    accepted = spec.get('installationStatuses', [expected]) if name == 'installation' else [expected]
    need(raw.get(field) in accepted, 'RAW_PRODUCT_GATE_NOT_PASSED:' + name)
    if 'cleanupErrors' in raw: need(raw['cleanupErrors'] == [], 'RAW_CLEANUP_ERRORS:' + name)
    if name in ('product', 'runtime'):
        need(raw.get('sourceCommit') == receipt['candidate']['sourceCommit'] and raw.get('platformKey') == receipt['platformKey']
             and raw.get('runId') == receipt['run']['id'] and raw.get('runAttempt') == receipt['run']['attempt'], 'RAW_NATIVE_RUN_MISMATCH')
        if not (name == 'runtime' and receipt['platformKey'].startswith('linux-')):
            need(raw.get('checks') and all(row.get('passed') is True for row in raw['checks']), 'RAW_NATIVE_CHECKS_INCOMPLETE')
    if name == 'installation':
        need(raw.get('sourceCommit') == receipt['candidate']['sourceCommit'] and raw.get('platformKey') == receipt['platformKey'], 'INSTALLATION_SOURCE_MISMATCH')
        if receipt['platformKey'].startswith('darwin-'): need(raw['artifactSha256'] == artifact_hashes, 'INSTALLED_ARCHIVES_DIFFER')
        elif receipt['platformKey'].startswith('linux-'): need(raw['artifactSha256'] == artifact_hashes['appimage'], 'INSTALLED_APPIMAGE_DIFFERS')
        else: need(raw['installed']['installerSha256'] == artifact_hashes['nsis'], 'INSTALLED_NSIS_DIFFERS')
    if name == 'runtime' and receipt['platformKey'].startswith('linux-'):
        need(raw.get('mountedTwoBrowserAcceptance') is True and raw.get('artifactSha256') == artifact_hashes['appimage']
             and raw.get('ordinaryMatrixPassed') is True and raw.get('sharedMatrixPassed') is True
             and raw.get('cleanupConfirmed') is True and raw.get('policyCleanupConfirmed') is True
             and set(raw['suites']) == {'product', 'shared'}, 'FULL_MOUNTED_MATRICES_REQUIRED')
        installation = referenced(root, receipt['requirements']['installation']['rawReport'])
        need(installation['appImageDualBrowserAcceptance'] is True and installation['matrixReport']['sha256'] == proof['rawReport']['sha256']
             and installation['mountIdentity'] == raw['mountIdentity'] and installation['taskRunId'] == raw['taskRunId'], 'MOUNTED_RUNTIME_LEASE_BINDING_REQUIRED')
        for kind, suite, count, launches in [('ordinary', 'product', 22, 2), ('shared', 'shared', 9, 1)]:
            row = raw['suites'][suite]
            need(row['status'] == 'PASS' and row['checks'] == count and row['applicationLaunches'] == launches
                 and row['sha256'] == proof['matrices'][kind]['sha256'] and row['cleanup']['confirmed'] is True
                 and row['cleanup']['forced'] is False, 'MOUNTED_MATRIX_HASH_OR_CLEANUP_CHANGED')
    if name == 'runtime': validate_runtime_reports(root, proof, receipt)
    if name == 'data-roundtrip':
        need(proof['scenario'] == spec['roundTripScenario'] and raw.get('dataReusedWithoutReset') is True
             and raw.get('databaseEditedByHarness') is False, 'REAL_PACKAGE_ROUNDTRIP_REQUIRED')
        a, b = raw['inputs']['baseline'], raw['inputs']['candidate']
        a_commit = a.get('provenance', {}).get('sourceCommit', a.get('sourceCommit'))
        b_commit = b.get('provenance', {}).get('sourceCommit', b.get('sourceCommit'))
        need(a['package']['appAsarSha256'] != b['package']['appAsarSha256'] and a['package']['mainSha256'] != b['package']['mainSha256']
             and a_commit != b_commit == receipt['candidate']['sourceCommit']
             and b['package']['version'] == receipt['candidate']['version'], 'GENUINE_DISTINCT_BASELINE_REQUIRED')
        for key, value in receipt['subject'].items():
            need(b['package'].get('manifestSha256' if key == 'runtimeManifestSha256' and receipt['platformKey'] == 'win32-x64' else key) == value, 'COMPATIBILITY_CANDIDATE_DIFFERS')
    if name == 'platform-disabled':
        preparation = referenced(root, proof['preparationReport'], max_bytes=MAX_SOURCE_REPORT); disabled_source = preparation['source']
        need(proof['scenario'] == 'B-D-B' and raw.get('databaseEditedByHarness') is False and raw.get('secretEditingCalled') is False
             and raw.get('environmentOverrideUsed', False) is False
             and raw.get('dataReusedWithoutReset') is True and raw.get('sourceGuardsVerified') is True
             and disabled_source['status'] == spec.get('disabledSourceStatus', 'PASS_DECLARED_DISABLED_SOURCE') and disabled_source['baseCommit'] == disabled_source['soleParent'] == receipt['candidate']['sourceCommit']
             and disabled_source['disabledCommit'] == raw['disabledCommit'] != disabled_source['baseCommit']
             and disabled_source['policy']['path'] == 'apps/desktop/src/main/xray/XrayReleasePolicy.ts'
             and disabled_source['policy']['disabledPlatforms'] == [receipt['platformKey']]
             and disabled_source['policy']['beforeSha256'] != disabled_source['policy']['afterSha256'], 'REAL_DISABLED_POLICY_VARIANT_REQUIRED')
        need(preparation['status'] == 'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION' and raw['preparationSha256'] == proof['preparationReport']['sha256']
             and [row['packageRole'] for row in raw['stages']] == ['B', 'D', 'B']
             and raw['stages'][0]['package'] == raw['stages'][2]['package'], 'COMPLETE_DISABLED_CYCLE_REQUIRED')
        for key, value in receipt['subject'].items():
            need(raw['inputs']['B']['package'].get('manifestSha256' if key == 'runtimeManifestSha256' and receipt['platformKey'] == 'win32-x64' else key) == value, 'DISABLED_CYCLE_CANDIDATE_DIFFERS')
    if name in ('data-roundtrip', 'platform-disabled'):
        gate = referenced(root, proof['gateReport'])
        need(gate.get('status', gate.get('result')) == expected and gate.get('sourceCommit') == receipt['candidate']['sourceCommit']
             and gate.get('platformKey') == receipt['platformKey'] and gate.get('runId') == receipt['run']['id']
             and gate.get('runAttempt') == receipt['run']['attempt'], 'SAME_JOB_COMPATIBILITY_GATE_REQUIRED')
        if source is not None:
            CANONICAL.validate_checkout({'sourceCommit': gate['sourceCommit'], 'platformKey': receipt['platformKey'], 'sourceSha256': gate['sourceSha256']}, source)
        if 'checks' in gate: need(gate['checks'] and all(row['passed'] is True for row in gate['checks']), 'COMPATIBILITY_NATIVE_GATE_FAILED')
        if receipt['platformKey'] == 'win32-x64' or receipt['platformKey'].startswith('linux-') or name == 'platform-disabled':
            key = 'roundtripSha256' if name == 'data-roundtrip' else 'runtimeSha256'
            if name == 'platform-disabled' and receipt['platformKey'].startswith('darwin-'):
                need(gate.get('kind') == 'M6_SAME_JOB_MAC_DISABLED_POLICY_ROUNDTRIP_GATE'
                     and gate.get('disabledCommit') == raw['disabledCommit']
                     and raw.get('cryptoBackendChanged') is False and raw.get('keychainOrAclModified') is False, 'MAC_DISABLED_POLICY_GATE_REQUIRED')
            need(gate[key] == proof['rawReport']['sha256'] and gate['fixtureReclamation']['confirmed'] is True, 'COMPATIBILITY_RAW_HASH_OR_CLEANUP_CHANGED')
            if receipt['platformKey'].startswith('linux-'):
                validator = validate_linux_roundtrip_closure if name == 'data-roundtrip' else validate_linux_disabled_closure
                validator(root, proof, receipt, raw, gate, source)
        else:
            need(gate == raw and raw.get('dataResetBetweenStages') is False, 'POSIX_SAME_RUN_RAW_REPORT_REQUIRED')
    result = {'status': 'PASS', 'rawReportSha256': proof['rawReport']['sha256'], 'rawResult': raw[field]}
    if name in ('data-roundtrip', 'platform-disabled') and receipt['platformKey'].startswith('darwin-'):
        from types import SimpleNamespace
        result['qualification'] = MAC_KEYCHAIN.validate(root, receipt['macKeychain'], receipt, source,
            SimpleNamespace(referenced=referenced, CANONICAL=CANONICAL, MAC_KEYCHAIN_RUNTIME=MAC_KEYCHAIN_RUNTIME), name)
    return result


def validate_target(root, target, receipt, common, published_names, source=None):
    spec = CONTRACT['targets'][target]
    need(receipt.get('kind') == 'XRAY_NATIVE_RELEASE_RECEIPT' and receipt['platformKey'] == target, 'NATIVE_TARGET_RECEIPT_REQUIRED')
    need(receipt['candidate'] == common, 'SOURCE_TOOLCHAIN_OR_VERSION_MISMATCH')
    need(receipt.get('status') == 'PASS_NATIVE_RELEASE_RECEIPT', 'PRODUCER_RECEIPT_INCOMPLETE:' + json.dumps(receipt.get('blockers', []), ensure_ascii=False))
    subject = fingerprint(receipt['subject'])
    run = receipt['run']
    need(run['workflow'] == spec['workflow'] and re.fullmatch('[1-9][0-9]*', run['id'])
         and re.fullmatch('[1-9][0-9]*', run['attempt']) and isinstance(run['job'], str) and run['job'], 'NATIVE_JOB_IDENTITY_REQUIRED')
    run_record = referenced(root, receipt['runEvidence'])
    need(str(run_record['id']) == run['id'] and str(run_record['run_attempt']) == run['attempt']
         and run_record['head_sha'] == common['sourceCommit'] and run_record['repository']['full_name'] == CONTRACT['repository'],
         'ACTUAL_GITHUB_RUN_MISMATCH')
    invocation = workflow_invocation(run_record, target, common['sourceCommit'])
    if source is not None: need(invocation['caller'] in source['files'] and invocation['callee'] in source['files'], 'UNCOMMITTED_CALLER_OR_CALLEE_WORKFLOW')
    job = referenced(root, receipt['jobEvidence'])
    need(job['id'] == run['jobId'] and str(job['run_id']) == run['id'] and str(job['run_attempt']) == run['attempt']
         and job['head_sha'] == common['sourceCommit'] and job['name'] == run['job'] and matching_job_name(job['name'], target, invocation)
         and job['runner_name'], 'ACTUAL_NATIVE_JOB_MISMATCH')
    native = receipt['native']
    need(native['system'] == spec['system'] and native['machine'] == spec['machine'] and native['emulated'] is False
         and isinstance(native['osVersion'], str) and native['osVersion'], 'REAL_NATIVE_MACHINE_REQUIRED')
    environment = referenced(root, receipt['environmentEvidence'])
    need(environment['sourceCommit'] == common['sourceCommit'] and environment['platformKey'] == target
         and environment['runId'] == run['id'] and environment['runAttempt'] == run['attempt'], 'NATIVE_ENVIRONMENT_IDENTITY_MISMATCH')
    need(environment['node'] == {'version': 'v' + common['toolchain']['node'], 'platform': target.split('-')[0],
                                'arch': target.split('-')[1], 'abi': '127'}, 'ACTUAL_NODE_TOOLCHAIN_MISMATCH')
    need(environment['system'] == native['system'] and environment['machine'] == native['machine']
         and environment['osRelease'] == native['osVersion'], 'NATIVE_OS_OBSERVATION_MISMATCH')
    if source is not None:
        CANONICAL.validate_checkout(environment, source)
        implementation = receipt['producer']['sourceSha256']
        need(set(implementation) == set(IMPLEMENTATION_FILES), 'EXACT_PRODUCER_SOURCE_REQUIRED')
        CANONICAL.validate_checkout({**environment, 'sourceSha256': {'scripts/xray-cross-platform/m6/release/' + name: value for name, value in implementation.items()}}, source)
    tools = referenced(root, receipt['toolchainEvidence'])
    for raw, pinned in [('buildNode', 'node'), ('yarn', 'yarn'), ('electronBuilder', 'electronBuilder'), ('electron', 'electron'), ('requiredElectronAbi', 'electronAbi'), ('sqlite', 'appSqlite')]:
        need(tools[raw] == common['toolchain'][pinned], 'ACTUAL_TOOLCHAIN_CHANGED:' + raw)
    candidate = referenced(root, receipt['candidateEvidence'])
    need(candidate['sourceCommit'] == common['sourceCommit'] and candidate['platformKey'] == target
         and {key: candidate[key] for key in subject} == subject, 'ACTUAL_CANDIDATE_RECEIPT_MISMATCH')
    artifacts = receipt['artifacts']; roles = [item['role'] for item in artifacts]
    need(len(roles) == len(set(roles)) and set(roles) == set(spec['artifactRoles']), 'EXACT_DISTRIBUTION_ARTIFACTS_REQUIRED')
    artifact_hashes = {}
    for item in artifacts:
        path = referenced(root, item, as_json=False)
        need(type(item['bytes']) is int and item['bytes'] > 0 and path.stat().st_size == item['bytes'], 'ACTUAL_ARTIFACT_SIZE_MISMATCH')
        need(item['name'] == path.name and item['name'].casefold() not in published_names, 'PUBLIC_ASSET_NAME_COLLISION')
        need(item['payload'] == subject, 'ARCHIVE_PAYLOAD_IS_ANOTHER_CANDIDATE')
        published_names.add(item['name'].casefold()); artifact_hashes[item['role']] = item['sha256']
    trust = receipt['distributionTrust']
    need(trust['mode'] == ('adhoc' if target.startswith('darwin-') else 'unsigned')
         and trust['developerIdNotarized'] is False and trust['authenticodeTrusted'] is False, 'CURRENT_DISTRIBUTION_TRUST_SCOPE_CHANGED')
    packaged_updater = UPDATER.validate(root, receipt['packagedUpdater'], receipt, source)
    need(set(receipt['requirements']) == set(requirement_names(target)), 'COMPLETE_ACCEPTANCE_REQUIREMENTS_REQUIRED')
    checks, failures = {}, []
    if MAC_KEYCHAIN_CLOSURE.required(receipt, source):
        # A source-bound new K3 candidate cannot opt out by dropping a field.
        # Independent business runtime checks below retain their old meaning.
        from types import SimpleNamespace
        api = SimpleNamespace(referenced=referenced, owned_file=owned_file, json_object=json_object,
                              CANONICAL=CANONICAL, MAC_KEYCHAIN=MAC_KEYCHAIN)
        try:
            checks['mac-keychain-closure'] = MAC_KEYCHAIN_CLOSURE.validate(root, receipt['macKeychainClosure'], receipt, source, api)
        except (ValueError, KeyError, TypeError, OSError, AttributeError, StopIteration, TimeoutError) as error:
            checks['mac-keychain-closure'] = {'status': 'BLOCKED', 'reason': str(error)}; failures.append('mac-keychain-closure')
    for name in requirement_names(target):
        try: checks[name] = validate_requirement(root, name, receipt['requirements'][name], receipt, spec, artifact_hashes, source)
        except (ValueError, KeyError, TypeError, OSError, AttributeError, StopIteration) as error:
            checks[name] = {'status': 'BLOCKED', 'reason': str(error)}; failures.append(name)
    return {'platformKey': target, 'status': 'PASS' if not failures else 'BLOCKED', 'run': run, 'native': native,
            'subject': subject, 'artifactSha256': artifact_hashes, 'packagedUpdater': packaged_updater,
            'requirements': checks, 'blockedRequirements': failures}


def aggregate(root, manifest, targets=None):
    root = Path(root).resolve(strict=True)
    targets = tuple(CONTRACT['targets']) if targets is None else tuple(targets)
    need(targets and len(targets) == len(set(targets)) and set(targets) <= set(CONTRACT['targets']), 'VALID_RELEASE_TARGET_SCOPE_REQUIRED')
    rows = []; fatal = None
    try:
        need(isinstance(manifest, dict) and manifest.get('schemaVersion') == 1 and manifest.get('kind') == 'XRAY_RELEASE_CANDIDATE', 'CANDIDATE_MANIFEST_REQUIRED')
        common = manifest['candidate']
        need(common['gitObjectFormat'] in ('sha1', 'sha256') and re.fullmatch('[0-9a-f]{' + ('40' if common['gitObjectFormat'] == 'sha1' else '64') + '}', common['sourceCommit']), 'EXACT_GIT_OBJECT_REQUIRED')
        need(common['toolchain'] == CONTRACT['toolchain'] and re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?', common['version']), 'PINNED_RELEASE_TOOLCHAIN_REQUIRED')
        source = referenced(root, manifest['sourceManifest'], max_bytes=CANONICAL.MAX_MANIFEST_BYTES)
        need(source['sourceCommit'] == common['sourceCommit'] and source['files']
             and all(SHA256.fullmatch(value) for value in source['files'].values())
             and common['canonicalSourceManifestSha256'] == manifest['sourceManifest']['sha256'], 'CANONICAL_SOURCE_MANIFEST_REQUIRED')
        referenced(root, manifest['lockfile'], as_json=False)
        need(common['lockfileSha256'] == manifest['lockfile']['sha256'], 'FROZEN_LOCKFILE_REQUIRED')
        receipts = manifest['targets']
        need(set(receipts) == set(targets), 'ALL_FIVE_TARGETS_REQUIRED' if set(targets) == set(CONTRACT['targets']) else 'EXACT_SELECTED_TARGETS_REQUIRED')
        published_names = set()
        for target in targets:
            try: rows.append(validate_target(root, target, referenced(root, receipts[target]), common, published_names, source))
            except (ValueError, KeyError, TypeError, OSError, AttributeError) as error: rows.append({'platformKey': target, 'status': 'BLOCKED', 'reason': str(error)})
    except (ValueError, KeyError, TypeError, OSError, AttributeError) as error: fatal = str(error)
    observed = {row['platformKey'] for row in rows}
    for target in targets:
        if target not in observed: rows.append({'platformKey': target, 'status': 'BLOCKED', 'reason': fatal or 'TARGET_NOT_ASSESSED'})
    ready = fatal is None and len(rows) == len(targets) and all(row['status'] == 'PASS' for row in rows)
    common = manifest.get('candidate', {}) if isinstance(manifest, dict) else {}
    return {'schemaVersion': 1, 'status': 'PASS_CURRENT_SCOPE_EVIDENCE' if ready else 'BLOCKED_RELEASE_EVIDENCE',
            'fiveTargetCandidateReady': ready and len(targets) == 5, 'selectedTargetCandidateReady': ready, 'selectedTargets': list(targets), 'minimumOsValidationComplete': False, 'publicationAuthorized': False,
            'installerSemverValidationComplete': False, 'automaticUpdateValidationComplete': False,
            'sourceCommit': common.get('sourceCommit') if isinstance(common, dict) else None, 'platforms': rows, 'fatalError': fatal,
            'inputManifestCanonicalSha256': hashlib.sha256(json.dumps(manifest, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest(),
            'minimumMacOS': CONTRACT['minimumMacOS'], 'contractSha256': digest(HERE / 'contract.json'),
            'scope': 'Local bytes and producer receipt binding only. Detailed native test oracles, authenticated artifact intake, minimum OS and publication authority remain separate.'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True); parser.add_argument('--manifest', required=True)
    parser.add_argument('--output', type=Path)
    options = parser.parse_args()
    path = owned_file(options.root.resolve(strict=True), options.manifest)
    need(path.stat().st_size <= MAX_JSON, 'BOUNDED_JSON_REQUIRED')
    result = aggregate(options.root, json.loads(path.read_text(encoding='utf-8'), object_pairs_hook=json_object))
    text = json.dumps(result, indent=2, ensure_ascii=False) + '\n'
    if options.output:
        with options.output.open('x', encoding='utf-8') as stream: stream.write(text)
    print(text, end='')
    return 0 if result['fiveTargetCandidateReady'] else 2


if __name__ == '__main__': raise SystemExit(main())
