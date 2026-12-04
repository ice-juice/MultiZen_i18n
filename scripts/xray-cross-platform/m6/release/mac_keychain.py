"""Read-only adapter for the named preprovisioned native Keychain scenario.

All paths are retained bundle paths. Native absolute paths are provenance only.
This never opens a Keychain, executes a process, or upgrades a failed fixture.
"""
import hashlib
import json
from pathlib import PurePosixPath
import re

SCENARIO = 'm6-macos-preprovisioned-private-keychain-v1'
STATUS = 'PASS_PREPROVISIONED_MAC_BUSINESS_CLOSURE'
BASELINE = '6ff86bcc19811531477c9e3edd3fbfb38cb40ca69e7bfe8b93ae56d6250a06ee'
STAGES = {'roundtrip': ['A-create-unsupported', 'B-enable-and-save', 'A-unsupported-rollback', 'B-restore-and-authenticate'],
          'disabled': ['B-create', 'D-disabled', 'B-restored']}
ROOT_REFS = ('environmentReport', 'fixtureReport', 'recoveryReport', 'configFile',
             'sealedReadyReport', 'sealedPolicyReport', 'identityReport', 'originalConfigurationReport',
             'sealedAuditReport', 'finalAuditReport')
LIMITS = ('applicationFirstSystemItemCreateCovered', 'existingLoginItemUpgradeCovered', 'developerIdNoPromptCovered')
COMMANDS = ['pure-tests', 'prepare-mac-disabled', 'run-mac-disabled']
PREPARE_COMMANDS = ['yarn-version', 'locked-dependencies', 'private-electron-download',
                    'unchanged-unified-package-entry', 'packaged-electron-sqlite-abi']
REQUIRED_SOURCES = tuple('scripts/xray-cross-platform/m6/compatibility/posix/' + name for name in
    ('mac-keychain-fixture.c', 'mac-keychain-compile.mjs', 'mac-keychain-lease.py', 'mac-python-identity.py',
     'mac-keychain-child.py', 'mac-keychain-partition-pty.py', 'keychain-fixture-contract.mjs',
     'keychain-fixture-hooks.mjs', 'keychain-fixture-probe.mjs', 'keychain-fixture-verify.mjs',
     'keychain-fixture-ci.mjs', 'keychain-business-gate.mjs'))


def need(value, code):
    if not value: raise ValueError('MAC_KEYCHAIN_' + code)


def hex_data(value, maximum=65536):
    return isinstance(value, str) and 0 < len(value) <= maximum and re.fullmatch(r'(?:[a-f0-9]{2})+', value)


def stable(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode('utf-8')


def input_hashes(value, depth=0):
    if isinstance(value, list): return [input_hashes(x, depth + 1) for x in value]
    if isinstance(value, dict):
        if 'path' in value and 'sha256' in value: return value['sha256']
        return {k: input_hashes(v, depth + 1) for k, v in value.items() if depth or k != 'gateReport'}
    return value


def shape(proof):
    need(set(proof) == {'schemaVersion', 'kind', 'scenario', 'gateReport', *ROOT_REFS,
                        'admissionReports', 'auditReports', 'business'}, 'EXACT_PROOF_FIELDS_REQUIRED')
    need(proof['schemaVersion'] == 1 and proof['kind'] == 'M6_MAC_PREPROVISIONED_KEYCHAIN_PROOF'
         and proof['scenario'] == SCENARIO, 'NAMED_SCENARIO_REQUIRED')
    need(set(proof['admissionReports']) == {'a', 'aGate', 'b', 'd'}, 'ADMISSION_REFS_REQUIRED')
    need(set(proof['business']) == set(proof['auditReports']) == set(STAGES), 'BOTH_BUSINESSES_REQUIRED')
    for name, stages in STAGES.items():
        need(set(proof['business'][name]) == {'rawReport', 'environmentReport', 'ciphertextReports',
             *(['gateReport', 'commandLedger', 'commandLogs'] if name == 'disabled' else [])}, 'BUSINESS_REFS_REQUIRED')
        need(set(proof['business'][name]['ciphertextReports']) == set(stages), 'CIPHERTEXT_REFS_REQUIRED')
        need(len(proof['auditReports'][name]) == 2 + 2 * len(stages), 'EXACT_AUDIT_COUNT_REQUIRED')


def sealed_policy(audit):
    return {**{key: audit[key] for key in ('service', 'account', 'label', 'keychain', 'firstMatchKeychain',
            'snapshot', 'nativeSettings', 'itemCount', 'legacyItemCount')},
            **({'persistentReferenceSha256': audit['persistentReferenceSha256']} if 'persistentReferenceSha256' in audit else {}),
            'owner': audit['acl']['owner'],
            'entries': [row for row in audit['acl']['entries'] if row['authorizations'][0] != 'INTEGRITY']}


def validate_audit(audit, identities, original, config, sealed):
    if 'persistentReferenceSha256' in audit or 'businessPrerequisites' in config:
        need(isinstance(audit.get('persistentReferenceSha256'), str)
             and re.fullmatch('[a-f0-9]{64}', audit['persistentReferenceSha256']), 'PERSISTENT_ITEM_REFERENCE_REQUIRED')
    need(audit['passwordDataRead'] is False and audit['itemCount'] == 1 and audit['legacyItemCount'] == 0,
         'ONE_UNREAD_NATIVE_ITEM_REQUIRED')
    need(audit['service'] == 'MultiZen Safe Storage' and audit['account'] == 'MultiZen Key'
         and audit['label'] == config['label'] and audit['keychain']['path'] == config['keychainPath']
         and audit['firstMatchKeychain'] == audit['keychain'], 'EXACT_PRIVATE_ITEM_REQUIRED')
    selection = audit['snapshot']
    need(selection['dynamic'] == [] and selection['common'] == original['common'] and selection['system'] == original['system']
         and len(selection['user']) == 1 and selection['user'][0]['path'] == config['keychainPath']
         and selection['userDefault'] == selection['effectiveDefault'] == selection['user'][0]
         and selection['effective'] == selection['user'] + selection['common'], 'PRIVATE_SELECTION_CHANGED')
    settings = audit['nativeSettings']
    need(settings['noTimeout'] is True and settings['lockOnSleep'] is False and settings['exitCode'] == 0
         and re.fullmatch('[a-f0-9]{64}', settings['rawTextSha256']), 'NATIVE_SETTINGS_CHANGED')
    acl = audit['acl']
    def threshold(subject, owner=False):
        slots = subject['slots']; count = 1 if owner else 4
        need(subject['kind'] == 'THRESHOLD' and slots[1] == {'word': 1} and slots[2] == {'word': count}
             and len(slots) == count + 3, 'ACL_THRESHOLD_CHANGED')
        prompt = slots[-1]['list']
        need(prompt['kind'] == 'PROMPT' and len(prompt['slots']) == 3 and hex_data(prompt['slots'][1]['data'], 64)
             and hex_data(prompt['slots'][2]['data'], 4096), 'ACL_PROMPT_CHANGED')
        requirements = []
        for slot in slots[3:-1]:
            code = slot['list']
            need(code['kind'] == 'CODE_SIGNATURE' and len(code['slots']) == 5 and code['requirementValid'] is True
                 and code['signatureTypeSupported'] is True, 'ACL_CODE_REQUIREMENT_CHANGED')
            need(hex_data(code['slots'][2]['data'], 40) and len(code['slots'][2]['data']) == 40
                 and hex_data(code['slots'][3]['data'], 8192) and hex_data(code['slots'][4]['data']), 'ACL_CODE_BYTES_CHANGED')
            requirements.append(code['slots'][4]['data'])
        need(sorted(requirements) == ([] if owner else sorted(x['requirementHex'] for x in identities)), 'ACL_ALLOWLIST_CHANGED')
    need(acl['owner']['delegate'] is False and 2 <= len(acl['entries']) <= 3, 'ACL_OWNER_CHANGED')
    threshold(acl['owner']['subject'], True)
    decrypt = [x for x in acl['entries'] if x['authorizations'] == ['DECRYPT']]
    partition = [x for x in acl['entries'] if x['authorizations'] == ['PARTITION_ID']]
    need(len(decrypt) == len(partition) == 1, 'ACL_RIGHTS_CHANGED')
    threshold(decrypt[0]['subject'])
    part = partition[0]['subject']
    need(part['kind'] == 'PARTITION' and set(part['payload']) == {'Partitions'}
         and sorted(part['payload']['Partitions']) == sorted('cdhash:' + x['cdhash'] for x in identities), 'PARTITION_ALLOWLIST_CHANGED')
    for row in acl['entries']:
        need(row['delegate'] is False and len(row['authorizations']) == 1
             and row['authorizations'][0] in ('DECRYPT', 'PARTITION_ID', 'INTEGRITY'), 'ACL_RIGHTS_CHANGED')
        if row['authorizations'] == ['INTEGRITY']:
            need(row['subject']['kind'] == 'INTEGRITY' and hex_data(row['subject']['slots'][-1]['data'], 256), 'INTEGRITY_SUBJECT_CHANGED')
    need(sealed_policy(audit) == sealed, 'SEALED_POLICY_CHANGED')


def validate(root, proof, receipt, source, api, requirement=None):
    """Independently bind retained originals to the two existing requirements."""
    shape(proof)
    def read(value, parent=''):
        if isinstance(value, list): return [read(x, parent) for x in value]
        if isinstance(value, dict):
            if 'path' in value and 'sha256' in value:
                need(set(value) == {'path', 'sha256'}, 'EXACT_REFERENCE_REQUIRED')
                return api.referenced(root, value, as_json=parent != 'commandLogs')
            return {k: read(v, 'commandLogs' if parent == 'commandLogs' or k == 'commandLogs' else k) for k, v in value.items()}
        return value
    raw, hashes = read(proof), input_hashes(proof)
    gate, config, fixture, recovery = (raw[k] for k in ('gateReport', 'configFile', 'fixtureReport', 'recoveryReport'))
    env, ready, sealed, ids, original = (raw[k] for k in ('environmentReport', 'sealedReadyReport', 'sealedPolicyReport', 'identityReport', 'originalConfigurationReport'))
    expected = {'sourceCommit': receipt['candidate']['sourceCommit'], 'platformKey': receipt['platformKey'],
                'runId': receipt['run']['id'], 'runAttempt': receipt['run']['attempt']}
    def identity(document): need(all(document[k] == v for k, v in expected.items()), 'SOURCE_RUN_OR_TARGET_CHANGED')
    for document in (config['context'], gate, env, fixture, recovery): identity(document)
    need(expected['platformKey'] in ('darwin-arm64', 'darwin-x64'), 'NATIVE_MAC_REQUIRED')
    need(gate['kind'] == 'M6_MAC_PREPROVISIONED_BUSINESS_GATE' and gate['status'] == STATUS and gate['scenario'] == SCENARIO
         and gate['inputSha256'] == hashes and gate['recoveryVerified'] is True, 'EXACT_BUSINESS_GATE_REQUIRED')
    for document in (gate, fixture): need(all(document[k] is False for k in LIMITS), 'SCOPE_EXPANDED')
    need(all(gate[k] is False for k in ('installerSemverValidationComplete', 'minimumOsValidationComplete', 'publicationAuthorized')), 'GATE_SCOPE_EXPANDED')
    need(set(REQUIRED_SOURCES) <= set(config['sourceSha256']), 'REQUIRED_FIXTURE_SOURCES_MISSING')
    need(gate['stageCounts'] == {'roundtrip': 4, 'disabled': 3} and gate['auditCounts'] == {'roundtrip': 10, 'disabled': 8}, 'GATE_COUNTS_CHANGED')
    body = {k: v for k, v in config.items() if k != 'configSha256ForHooks'}
    normalized = hashlib.sha256(stable(body)).hexdigest()
    need(config['configSha256ForHooks'] == normalized == env['configSha256'] == gate['configSha256'] == ready['configSha256'], 'NORMALIZED_CONFIG_CHANGED')
    need(gate['configFileSha256'] == hashes['configFile'] and ready['sealedSha256'] == gate['sealedSha256'] == hashes['sealedPolicyReport']
         and ready['status'] == 'SEALED' and ready['scenario'] == SCENARIO, 'RAW_CONFIG_OR_SEAL_CHANGED')
    need(env['status'] == 'PASS_NATIVE_IDENTITY' and env['kind'] == 'M6_MAC_KEYCHAIN_FIXTURE_ENVIRONMENT'
         and env['sourceSha256'] == config['sourceSha256'] and env['receiptSha256'] == config['receiptSha256']
         and env['runDirectory'] == config['runDirectory'] and env['helper']['binarySha256'] == config['helperSha256']
         and env['pythonIdentity'] == config['pythonIdentity'], 'ENVIRONMENT_CONFIG_CHANGED')
    need(fixture['status'] == 'PASS_PREPROVISIONED_NATIVE_KEYCHAIN_BUSINESS' and fixture['mode'] == 'business'
         and fixture['scenario'] == SCENARIO and fixture['nativeFixtureExecuted'] is True
         and fixture['preprovisionedBeforeBusiness'] is True and fixture['policyUnchangedWhileSealed'] is True,
         'ORIGINAL_BUSINESS_FIXTURE_REQUIRED')
    need(fixture['identities'] == ids and fixture['originalKeychainConfiguration'] == original
         and [x['role'] for x in ids] == ['A', 'B', 'D'] and len({x['cdhash'] for x in ids}) == 3, 'ORIGINAL_IDENTITIES_REQUIRED')
    for row in ids:
        need(row['signatureValid'] is True and row['adHoc'] is True and row['identifier'] == 'com.multizen.desktop'
             and re.fullmatch('[a-f0-9]{40}', row['cdhash']) and row['requirementText'] == 'cdhash H"' + row['cdhash'] + '"'
             and hex_data(row['requirementHex']) and row['bundle'].startswith('/') and row['bundle'].endswith('.app')
             and hashlib.sha256(bytes.fromhex(row['requirementHex'])).hexdigest() == row['requirementSha256'], 'EXACT_SIGNED_CODE_IDENTITIES_REQUIRED')
    validate_audit(fixture['sealedAudit'], ids, original, config, sealed)
    need(raw['sealedAuditReport'] == fixture['sealedAudit'], 'ORIGINAL_SEALED_AUDIT_CHANGED')
    validate_audit(raw['finalAuditReport'], ids, original, config, sealed)
    probes = fixture['nativeGate']
    need(probes['status'] == 'PASS_NATIVE_FIXTURE_GATE' and [x['role'] for x in probes['probes']] == ['A', 'B', 'D', 'A'], 'NATIVE_PROBES_REQUIRED')
    for row in probes['probes']:
        need(row['status'] == 'PASS_REAL_SAFESTORAGE' and row['cleanup']['confirmed'] is True and row['requestCount'] == 1
             and row['mockKeychain'] is False and row['passwordStorePresent'] is False, 'REAL_NATIVE_STORAGE_REQUIRED')
    need(probes['denied']['status'] == 'PASS_UNAUTHORIZED_READ_DENIED' and probes['denied']['returnedBytes'] == 0, 'UNAUTHORIZED_READ_NOT_REFUSED')
    need(fixture['cleanupErrors'] == [] and all(fixture['cleanup'][k] is True for k in
         ('restoreVerified', 'privateKeychainDeletionVerified', 'allOwnedActorsStopped', 'guardianObservedCompletion'))
         and fixture['cleanup']['restoredConfiguration'] == original, 'FIXTURE_RESTORATION_UNCONFIRMED')
    guardian = fixture['guardianEvidence']
    need(guardian['status'] == 'PASS_INDEPENDENT_RESTORE_OBSERVATION' and guardian['cleanup']['restoreVerified'] is True
         and guardian['cleanup']['privateKeychainDeletionVerified'] is True and guardian['cleanup']['restoredConfiguration'] == original,
         'GUARDIAN_RESTORATION_UNCONFIRMED')
    need(recovery['kind'] == 'M6_MAC_KEYCHAIN_INDEPENDENT_RECOVERY' and recovery['status'] == 'PASS_INDEPENDENT_KEYCHAIN_RECOVERY'
         and recovery['fixtureStatusModified'] is False and recovery['recoveryInvoked'] is True and recovery['command']['exitCode'] == 0,
         'INDEPENDENT_RECOVERY_REQUIRED')
    need(all(recovery[k] is True for k in ('originalConfigurationVerified', 'privateKeychainAbsenceVerified', 'ownedActorsStoppedVerified', 'guardianStoppedVerified'))
         and all(recovery['cleanup'][k] is True for k in ('restoreVerified', 'privateKeychainDeletionVerified', 'allOwnedActorsStopped'))
         and not recovery['cleanup'].get('error') and recovery['cleanup']['restoredConfiguration'] == original, 'RECOVERY_UNCONFIRMED')
    need(recovery['environmentSha256'] == hashes['environmentReport'] and recovery['configSha256'] == normalized
         and recovery['helperSha256'] == config['helperSha256'] and recovery['runDirectory'] == config['runDirectory'], 'RECOVERY_BINDING_CHANGED')
    for field, actor in [('ownerObservation', ready['owner']), ('guardianObservation', ready['guardian']), ('guardianFinalObservation', ready['guardian'])]:
        seen = recovery[field]
        need(actor['uid'] == config['uid'] and actor['executable'] == config['pythonIdentity']['runtime']['path']
             and seen['pid'] == actor['pid'] and (seen['status'] == 'absent' or seen['status'] == 'running' and seen['start'] != actor['start']), 'ACTOR_NOT_RECLAIMED')
    for actor in recovery['actorObservations']:
        seen = actor['observation']
        need(seen['status'] == 'absent' or seen['status'] == 'running' and seen['start'] != actor['start'], 'BUSINESS_ACTOR_NOT_RECLAIMED')
    need(config['receiptSha256'] == hashes['admissionReports'], 'ADMISSION_BYTES_CHANGED')
    admission = raw['admissionReports']; a, b, d = (admission[k] for k in ('a', 'b', 'd'))
    identity(admission['aGate']); identity(d); identity(b) if 'runId' in b else None
    need(admission['aGate']['status'] == 'PASS_GENUINE_MAC_BASELINE_PREPARATION' and admission['aGate']['baselineBuildSha256'] == hashes['admissionReports']['a']
         and a['status'] == 'PASS_GENUINE_MAC_BASELINE_PACKAGE' and a['baselineSourceCommit'] == BASELINE
         and a['candidateB']['receiptSha256'] == hashes['admissionReports']['b'], 'GENUINE_BASELINE_BINDING_CHANGED')
    need(b['sourceCommit'] == expected['sourceCommit'] and b['platformKey'] == expected['platformKey']
         and all(b[k] == v for k, v in receipt['subject'].items())
         and receipt['candidateEvidence']['sha256'] == hashes['admissionReports']['b'], 'CANDIDATE_PACKAGE_CHANGED')
    need(d['status'] == 'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION' and d['source']['baseCommit'] == d['source']['soleParent'] == expected['sourceCommit']
         and d['source']['disabledCommit'] == d['disabledCommit'] != expected['sourceCommit'], 'DISABLED_SOURCE_CHANGED')
    need([row['role'] for row in config['bundles']] == ['A', 'B', 'D'], 'EXACT_BUNDLE_ROLES_REQUIRED')
    for row in config['bundles']:
        package = a['package'] if row['role'] == 'A' else d['baseBinding']['package'] if row['role'] == 'B' else d['package']
        need(row['inventorySha256'] == package['bundleInventorySha256'] and next(x for x in ids if x['role'] == row['role'])['bundle'] == row['bundle'], 'BUNDLE_IDENTITY_CHANGED')
    used, mappings = set(), [gate, env, fixture, recovery]
    need([x['name'] for x in fixture['business']] == ['roundtrip', 'disabled'], 'BOTH_ORIGINAL_BUSINESSES_REQUIRED')
    for name, stages in STAGES.items():
        business = raw['business'][name]; report = business['rawReport']; business_env = business['environmentReport']
        identity(report); identity(business_env); mappings += [report, business_env]
        need(report['result'] == ('PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP' if name == 'roundtrip' else 'PASS_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP')
             and report['cleanupErrors'] == [] and report['dataReusedWithoutReset'] is True and report['databaseEditedByHarness'] is False, 'BUSINESS_NOT_ACCEPTED')
        entry = next(x for x in fixture['business'] if x['name'] == name)
        need(entry['exitCode'] == 0 and entry['fixtureHooksVerified'] is True and entry['reportSha256'] == hashes['business'][name]['rawReport'], 'ORIGINAL_BUSINESS_RAW_CHANGED')
        requirement_name = 'data-roundtrip' if name == 'roundtrip' else 'platform-disabled'
        existing = receipt['requirements'].get(requirement_name)
        if requirement in (None, requirement_name):
            need(existing and existing['rawReport']['sha256'] == hashes['business'][name]['rawReport'], 'REQUIREMENT_SCENARIO_CHANGED')
        need(business_env['status'] == 'PASS_NATIVE_IDENTITY' and business_env['sourceSha256'] == report['sourceSha256'], 'BUSINESS_ENVIRONMENT_CHANGED')
        hook = report['keychainFixture']
        need(hook['scenario'] == SCENARIO and hook['configSha256'] == normalized and hook['preprovisionedBeforeBusiness'] is True
             and hook['sealedPolicyUnchanged'] is True and hook['expectedStages'] == stages and hook['sourceSha256'] == config['sourceSha256']
             and all(hook[k] is False for k in LIMITS), 'COMPLETE_BUSINESS_HOOKS_REQUIRED')
        names = ['before-business', *[p + s for s in stages for p in ('before:', 'after:')], 'after-business']
        need([x['name'] for x in hook['stageAudits']] == names, 'ORDERED_AUDITS_REQUIRED')
        for index, row in enumerate(hook['stageAudits']):
            path = row['auditReport']['path']
            need(row['status'] == 'PASS_READ_ONLY_SEALED_AUDIT' and row['configSha256'] == normalized and row['sealedSha256'] == ready['sealedSha256']
                 and row['auditReport']['sha256'] == hashes['auditReports'][name][index] and path not in used
                 and str(PurePosixPath(path).parent) == config['runDirectory']
                 and re.fullmatch(r'audit-hook-[1-9][0-9]*-[1-9][0-9]*\.json', PurePosixPath(path).name), 'ORIGINAL_AUDIT_BINDING_CHANGED')
            used.add(path); validate_audit(raw['auditReports'][name][index], ids, original, config, sealed)
        need([x['name'] for x in report['stages']] == stages, 'STAGE_SEQUENCE_CHANGED')
        first = report['stages'][0]
        roles = ['baseline', 'candidate', 'baseline', 'candidate'] if name == 'roundtrip' else ['B', 'D', 'B']
        need([x['packageRole'] for x in report['stages']] == roles, 'STAGE_ROLES_CHANGED')
        for index, stage in enumerate(report['stages']):
            need(stage['account'] == first['account'] and stage['account']['uid'] == stage['account']['euid'] == config['uid']
                 and stage['isolation']['userData'] == first['isolation']['userData'], 'ACCOUNT_OR_USERDATA_CHANGED')
            need(stage['ciphertext'] == business['ciphertextReports'][stage['name']] and stage['ciphertext']['status'] == 'PASS_READ_ONLY_CIPHERTEXT_SNAPSHOT'
                 and stage['ciphertext']['databaseUnchangedDuringRead'] is True and stage['ciphertext']['credentials'] == first['ciphertext']['credentials'], 'CIPHERTEXT_CHANGED')
            need(stage['packageUnchanged'] is True and stage['credentialReadbackAbsent'] is True and stage['cleanupErrors'] == [] and stage['pageErrors'] == []
                 and stage['isolation']['userDataVerified'] is True and stage['isolation']['sessionDataVerified'] is True and stage['isolation']['userProfilesReused'] is False,
                 'BUSINESS_STAGE_NOT_ISOLATED')
            for cleanup in ('applicationCleanup', 'runtimeCleanup', 'allApplicationActorsStopped'):
                need(stage[cleanup]['confirmed'] is True and stage[cleanup].get('forced') is not True, 'BUSINESS_STAGE_CLEANUP_UNCONFIRMED')
            need(stage['storage']['platform'] == 'darwin' and stage['storage']['available'] is True, 'REAL_STAGE_STORAGE_REQUIRED')
            if name == 'roundtrip':
                need(stage['package'] == report['inputs']['baseline' if index % 2 == 0 else 'candidate']['package']
                     and stage['runtimeStorageSwitches']['mockKeychain'] is False and stage['runtimeStorageSwitches']['passwordStorePresent'] is False,
                     'ROUNDTRIP_PACKAGE_OR_CRYPTO_CHANGED')
            else:
                need(stage['package'] == report['inputs'][roles[index]]['package'] and stage['cryptoOptions'] ==
                     {'passwordStore': False, 'mockKeychain': False, 'runAsNode': False, 'preparedRuntimeOverride': False}, 'DISABLED_PACKAGE_OR_CRYPTO_CHANGED')
        if name == 'roundtrip':
            need(report['environmentSha256'] == hashes['business'][name]['environmentReport']
                 and business_env['candidateReceiptSha256'] == hashes['admissionReports']['b']
                 and business_env['baselineBuildSha256'] == hashes['admissionReports']['a']
                 and business_env['macPreparationGateSha256'] == hashes['admissionReports']['aGate'], 'ROUNDTRIP_ADMISSION_CHANGED')
        else:
            dg = business['gateReport']; identity(dg); mappings.append(dg)
            if requirement in (None, requirement_name):
                need(existing['gateReport']['sha256'] == hashes['business'][name]['gateReport'] and existing['preparationReport']['sha256'] == hashes['admissionReports']['d'], 'DISABLED_REQUIREMENT_CHANGED')
            need(dg['environmentSha256'] == hashes['business'][name]['environmentReport'] and dg['preparationSha256'] == hashes['admissionReports']['d'], 'DISABLED_GATE_BINDING_CHANGED')
            need([x['name'] for x in business['commandLedger']] == COMMANDS and [x['name'] for x in d['steps']] == PREPARE_COMMANDS
                 and set(business['commandLogs']) == set(COMMANDS + PREPARE_COMMANDS), 'COMMAND_LEDGER_CHANGED')
            for row in business['commandLedger'] + d['steps']:
                need(row['status'] == 'PASS' and row['credentialEnvironmentAbsent'] is True and row['log']['sha256'] == hashes['business'][name]['commandLogs'][row['name']]
                     and row['log']['file'] == row['name'] + '.log', 'COMMAND_LOG_BINDING_CHANGED')
    accounts = [raw['business']['roundtrip']['rawReport']['stages'][1]['account'], raw['business']['disabled']['rawReport']['stages'][0]['account']]
    need(all(accounts[0][k] == accounts[1][k] for k in ('uid', 'euid', 'homeSha256', 'applicationName', 'appId')), 'BUSINESS_ACCOUNT_CHANGED')
    for document in mappings:
        need(document.get('sourceSha256'), 'SOURCE_BINDING_MISSING')
        api.CANONICAL.validate_checkout(document, source)
        need(all(gate['sourceSha256'].get(k) == v for k, v in document['sourceSha256'].items()), 'GATE_SOURCE_CLOSURE_CHANGED')
    runtime = api.MAC_KEYCHAIN_RUNTIME.validate(raw['business'], config, admission)
    return {'status': STATUS, 'scenario': SCENARIO, 'gateReportSha256': proof['gateReport']['sha256'], 'businessRuntime': runtime,
            'stageCounts': gate['stageCounts'], 'auditCounts': gate['auditCounts'], 'recoveryVerified': True,
            **{name: False for name in LIMITS}}
