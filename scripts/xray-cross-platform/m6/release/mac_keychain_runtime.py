"""Pure independent oracles for the original Mac ABAB and BDB runtime reports.

No I/O, subprocess, native API, aggregate import or supplied gate verdict is used.
ABAB binds immutable packages to admitted identities; its raw format contains no
per-stage signature observation. BDB additionally requires its original before
and after ad-hoc signature observations.
"""
import math
import re

ROUNDTRIP = ['A-create-unsupported', 'B-enable-and-save', 'A-unsupported-rollback', 'B-restore-and-authenticate']
DISABLED = ['B-create', 'D-disabled', 'B-restored']
ROUTES = ['xray', 'chain', 'app', 'ordinary']
BASELINE = '6ff86bcc19811531477c9e3edd3fbfb38cb40ca69e7bfe8b93ae56d6250a06ee'
DISABLED_CODE = 'XRAY_PLATFORM_DISABLED'
SHA = re.compile(r'[a-f0-9]{64}')
RUNTIME = {'electron': '33.4.11', 'modules': '130'}
FINGERPRINT = ('executableSha256', 'appAsarSha256', 'runtimeManifestSha256', 'coreSha256', 'hostSha256', 'packagedSqliteSha256')


def need(value, code):
    if not value:
        raise ValueError('MAC_KEYCHAIN_RUNTIME_' + code)


def integer(value, minimum=0):
    return type(value) is int and value >= minimum


def finite(value, minimum):
    return type(value) in (float, int) and math.isfinite(value) and value >= minimum


def keyed(rows, code):
    need(isinstance(rows, list) and all(isinstance(row.get('id'), str) and row['id'] for row in rows), code)
    result = {row['id']: row for row in rows}
    need(len(result) == len(rows), code)
    return result


def route(row, supported, disabled=False):
    need(row['kind'] in ROUTES, 'UNKNOWN_ROUTE')
    for field in ('controlledGeoHits', 'xrayPeerRequests', 'authenticatedExitRequests'):
        need(integer(row[field]), 'NONINTEGER_TRAFFIC_COUNTER')
    if supported or row['kind'] == 'ordinary':
        need((row['outcome'] == 'success' if disabled else row['ok'] is True)
             and row['geoIp'] == '192.0.2.44' and row['stale'] is False and row['controlledGeoHits'] > 0,
             'AUTHENTICATED_ROUTE_NOT_SUCCESSFUL')
        need((row['xrayPeerRequests'] > 0) == (row['kind'] != 'ordinary')
             and (row['authenticatedExitRequests'] > 0) == (row['kind'] in ('ordinary', 'chain')), 'TRAFFIC_PATH_CHANGED')
    else:
        need((row['outcome'] == 'explicit-refusal' if disabled else row['ok'] is False)
             and row['errorCode'] == (DISABLED_CODE if disabled else 'XRAY_NOT_READY'), 'PRECISE_ROUTE_REFUSAL_REQUIRED')
        need(finite(row['observationMs' if disabled else 'postRejectionObservationMs'], 250)
             and all(row[field] == 0 for field in ('controlledGeoHits', 'xrayPeerRequests', 'authenticatedExitRequests')),
             'REFUSED_ROUTE_EMITTED_TRAFFIC_OR_WINDOW_UNKNOWN')


def common(stage, first, config, ciphertext):
    need(stage['account'] == first['account'] and integer(stage['account']['uid'], 1)
         and stage['account']['uid'] == stage['account']['euid'] == config['uid']
         and stage['account']['applicationName'] == 'MultiZen' and stage['account']['appId'] == 'com.multizen.desktop'
         and SHA.fullmatch(stage['account']['homeSha256']), 'ACCOUNT_CHANGED')
    need(stage['runtime'] == RUNTIME and stage['packageUnchanged'] is True and stage['credentialReadbackAbsent'] is True,
         'EMBEDDED_RUNTIME_OR_PAYLOAD_CHANGED')
    isolation = stage['isolation']
    need(isolation['userData'] and isolation['userData'] == first['isolation']['userData']
         and isolation['userDataVerified'] is True and isolation['sessionDataVerified'] is True
         and isolation['userProfilesReused'] is False, 'OWNED_USERDATA_CHANGED')
    need(stage['pageErrors'] == stage['cleanupErrors'] == [], 'STAGE_ERRORS')
    for field in ('applicationCleanup', 'runtimeCleanup', 'allApplicationActorsStopped'):
        need(stage[field]['confirmed'] is True and stage[field].get('forced') is not True, 'STAGE_CLEANUP_UNKNOWN')
    snapshot = stage['ciphertext']
    need(snapshot == ciphertext and snapshot['status'] == 'PASS_READ_ONLY_CIPHERTEXT_SNAPSHOT'
         and snapshot['databaseUnchangedDuringRead'] is True and snapshot['decryptionExecuted'] is False
         and len(snapshot['credentials']) == 2 and snapshot['credentials'] == first['ciphertext']['credentials'],
         'ORIGINAL_CIPHERTEXT_CHANGED')
    credentials = keyed(snapshot['credentials'], 'EXACT_CREDENTIAL_ROWS_REQUIRED')
    need({row['protocol'] for row in credentials.values()} == {'vless', 'socks5'}, 'EXACT_CREDENTIAL_PROTOCOLS_REQUIRED')
    need(all(integer(row['bytes'], 16) and SHA.fullmatch(row['ciphertextSha256']) for row in credentials.values()), 'CIPHERTEXT_DIGEST_REQUIRED')


def roundtrip(report, config, admission, ciphertext):
    need(report['result'] == 'PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP' and report['cleanupErrors'] == []
         and report['dataReusedWithoutReset'] is True and report['databaseEditedByHarness'] is False
         and report['dataResetBetweenStages'] is False, 'ROUNDTRIP_NOT_ACCEPTED')
    stages = report['stages']
    need([row['name'] for row in stages] == ROUNDTRIP
         and [row['packageRole'] for row in stages] == ['baseline', 'candidate', 'baseline', 'candidate'], 'EXACT_ABAB_REQUIRED')
    a, b = report['inputs']['baseline'], report['inputs']['candidate']
    need(a['sourceCommit'] == BASELINE and b['sourceCommit'] == config['context']['sourceCommit']
         and a['package'] == admission['a']['package'], 'GENUINE_ADMITTED_A_REQUIRED')
    for key in FINGERPRINT:
        need(b['package'][key] == admission['b'][key], 'ADMITTED_B_FINGERPRINT_CHANGED')
    for key in ('mainSha256', 'bundleInventorySha256', 'version'):
        need(b['package'][key] == admission['d']['baseBinding']['package'][key], 'ADMITTED_B_CODE_CHANGED')
    need(a['package']['appAsarSha256'] != b['package']['appAsarSha256'] and a['package']['mainSha256'] != b['package']['mainSha256'], 'DISTINCT_A_B_CODE_REQUIRED')
    first, configured = stages[0], stages[1]
    initial, saved = first['savedState']['stable'], configured['savedState']['stable']
    need(initial['nodes'] == saved['nodes'] and initial['proxies'] == saved['proxies']
         and initial['instances'] == [{**row, 'enabled': False} for row in saved['instances']], 'INITIAL_SAVED_CREDENTIALS_CHANGED')
    need(len(initial['profiles']) == 1 and len(saved['profiles']) == 4
         and initial['profiles'][0] == next((row for row in saved['profiles'] if row['id'] == initial['profiles'][0]['id']), None), 'PRESERVED_ORDINARY_PROFILE_REQUIRED')
    peers = set()
    for index, stage in enumerate(stages):
        common(stage, first, config, ciphertext[stage['name']])
        supported = index % 2 == 1
        need(stage['result'] == 'PASS_POSIX_APPLICATION_STAGE'
             and stage['package'] == (b if supported else a)['package'], 'ROUNDTRIP_STAGE_PACKAGE_OR_RESULT_CHANGED')
        storage = stage['storage']
        need(storage['available'] is True and storage['platform'] == 'darwin' and storage['status'] == 'OBSERVED'
             and storage['requestCount'] == 1 and storage['outcome'] == 'returned', 'SINGLE_REAL_STORAGE_PROBE_REQUIRED')
        arguments = stage['launchArguments']['args']
        need(isinstance(arguments, list) and 3 <= len(arguments) <= 256, 'ACTUAL_LAUNCH_ARGUMENTS_REQUIRED')
        for argument in arguments:
            need(isinstance(argument, str) and len(argument) <= 8192 and '\0' not in argument
                 and all(argument != '--' + switch and not argument.startswith('--' + switch + '=')
                         for switch in ('password-store', 'use-mock-keychain')), 'CRYPTO_LAUNCH_BYPASS')
        need(stage['runtimeStorageSwitches'] == {'mockKeychain': False, 'passwordStorePresent': False, 'passwordStoreValue': ''}, 'CRYPTO_RUNTIME_BYPASS')
        stable = stage['savedState']['stable']
        need(len(stable['nodes']) == len(stable['proxies']) == 1 and len(stable['instances']) == 2
             and sum(row['enabled'] is True for row in stable['instances']) == (0 if index == 0 else 1), 'PRESERVED_ENABLED_INTENT_REQUIRED')
        for method in ('xray.saveNode', 'network.create'):
            need(sum(row['name'] == 'ipc-' + method for row in stage['steps']) == (1 if index == 0 else 0), 'CREDENTIAL_REPLACEMENT_CALL')
        if index >= 2:
            need(stage['savedState'] == configured['savedState'], 'SAVED_STATE_OR_REFERENCES_CHANGED')
        need(stage['preflight']['ok'] is supported, 'EXACT_PREFLIGHT_REQUIRED')
        if supported:
            need({'core', 'host', 'guardian'} <= {row['kind'] for row in stage['runtimeRoles']}
                 and isinstance(stage['generation'], str) and stage['generation'], 'REAL_B_RUNTIME_REQUIRED')
        else:
            need(stage['preflight']['errorCode'] == stage['unsupportedEnable']['errorCode'] == 'XRAY_PLATFORM_UNSUPPORTED'
                 and stage['unsupportedEnable']['ok'] is False and stage['runtimeRoles'] == []
                 and len(stage['unsupportedObservations']) >= 3 and all(row['runtimeRoles'] == [] for row in stage['unsupportedObservations']),
                 'UNSUPPORTED_A_OWNED_A_RUNTIME')
        need([row['kind'] for row in stage['requests']] == (['ordinary'] if index == 0 else ROUTES), 'EXACT_ABAB_ROUTES_REQUIRED')
        for row in stage['requests']: route(row, supported)
        witness = stage['independentAfter']
        need(len(witness['roles']) == 1 and witness['roles'][0]['observation']['status'] == 'same-running'
             and witness['sentinel']['payloadBytes'] == 1024, 'INDEPENDENT_ABAB_WITNESS_CHANGED')
        peer = witness['roles'][0]
        need(integer(peer['pid'], 2) and re.fullmatch(r'[1-9][0-9]*', peer['start']), 'EXACT_PEER_IDENTITY_REQUIRED')
        peers.add((peer['pid'], peer['start']))
    need(len(peers) == 1 and stages[1]['generation'] != stages[3]['generation'], 'PEER_OR_COLD_GENERATION_REUSED')
    return {'stages': 4, 'publicRouteProbes': 13, 'realAuthenticatedSuccesses': 10, 'unsupportedRouteRefusals': 3}


def saved_disabled(saved, ids):
    need([row['kind'] for row in ids['profiles']] == ROUTES and len({row['id'] for row in ids['profiles']}) == 4, 'FOUR_ROUTE_PROFILES_REQUIRED')
    nodes, proxies, instances, profiles, refs = (keyed(saved[name], 'UNIQUE_SAVED_IDS_REQUIRED') for name in ('nodes', 'proxies', 'instances', 'profiles', 'references'))
    need(nodes[ids['nodeId']]['hasAuth'] is True and proxies[ids['proxyId']]['hasAuth'] is True, 'AUTHENTICATED_SAVED_NODES_REQUIRED')
    need(instances[ids['enabledId']]['enabled'] is True and instances[ids['disabledId']]['enabled'] is False
         and all(instances[key]['proxyId'] == ids['nodeId'] for key in (ids['enabledId'], ids['disabledId'])), 'SAVED_ENABLED_INTENT_CHANGED')
    need(saved['settings']['appProxyMode'] == 'xray' and saved['settings']['appXrayInstanceId'] == ids['enabledId'], 'SAVED_APP_SELECTION_CHANGED')
    networks = {'xray': {'version': 1, 'mode': 'xray', 'instanceId': ids['enabledId']},
        'chain': {'version': 1, 'mode': 'chain', 'upstream': {'source': 'xray', 'instanceId': ids['enabledId']}, 'exitProxyId': ids['proxyId']},
        'app': {'version': 1, 'mode': 'app'}, 'ordinary': {'version': 1, 'mode': 'profile', 'proxyId': ids['proxyId']}}
    for row in ids['profiles']: need(profiles[row['id']]['network'] == networks[row['kind']], 'SAVED_ROUTE_REFERENCE_CHANGED')
    need(sorted(row['id'] for row in refs[ids['enabledId']]['references']) == sorted(row['id'] for row in ids['profiles'] if row['kind'] in ('xray', 'chain')),
         'CONSUMER_REFERENCES_CHANGED')


def disabled(report, config, admission, ciphertext):
    need(report['kind'] == 'M6_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP' and report['result'] == 'PASS_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP'
         and report['dataReusedWithoutReset'] is True and report['databaseEditedByHarness'] is False and report['secretEditingCalled'] is False
         and report['cryptoBackendChanged'] is False and report['keychainOrAclModified'] is False and report['sourceGuardsVerified'] is True
         and report['cleanupErrors'] == [], 'DISABLED_RUNTIME_NOT_ACCEPTED')
    for field in ('developerIdTrusted', 'notarizationTested', 'installerSemverUpgradeTested'):
        need(report[field] is False, 'DISABLED_SCOPE_EXPANDED')
    stages = report['stages']
    need([row['name'] for row in stages] == DISABLED and [row['packageRole'] for row in stages] == ['B', 'D', 'B'], 'EXACT_BDB_REQUIRED')
    before, off, after = stages
    need(before['package'] == after['package'] == admission['d']['baseBinding']['package'] == report['inputs']['B']['package']
         and off['package'] == admission['d']['package'] == report['inputs']['D']['package'], 'ADMITTED_B_D_PACKAGE_CHANGED')
    need(before['package']['manifestSourceCommit'] == report['sourceCommit'] == config['context']['sourceCommit']
         and off['package']['manifestSourceCommit'] == report['disabledCommit'] == admission['d']['disabledCommit']
         and report['disabledCommit'] != report['sourceCommit'] and before['package']['mainSha256'] != off['package']['mainSha256'], 'DISTINCT_POLICY_D_REQUIRED')
    saved_disabled(before['savedState'], report['fixtureIds'])
    need(isinstance(before['generation'], str) and before['generation'] and isinstance(after['generation'], str) and after['generation']
         and before['generation'] != after['generation'] and off['generation'] is None, 'DISABLED_COLD_GENERATIONS_REQUIRED')
    need(len(report['fixtureProcesses']) == 1, 'ONE_INDEPENDENT_PEER_REQUIRED')
    peer = report['fixtureProcesses'][0]
    need(integer(peer['pid'], 2) and integer(peer['port'], 1) and peer['stopped'] is True
         and peer['credentialInArgvOrEnv'] is False and peer['credentialInOutput'] is False, 'PEER_CLEANUP_OR_SECRET_BOUNDARY_CHANGED')
    need(report['fixtureReclamation']['confirmed'] is True and report['fixtureReclamation']['roles'][0]['port'] == peer['port']
         and report['fixtureReclamation']['roles'][0]['portBindable'] is True, 'PEER_PORT_NOT_RECLAIMED')
    need(report['packageInventories']['before'] == report['packageInventories']['after'], 'COMPLETE_PACKAGE_INVENTORY_CHANGED')
    starts = set()
    for stage in stages:
        common(stage, before, config, ciphertext[stage['name']])
        is_disabled = stage['packageRole'] == 'D'
        need(stage['result'] == 'PASS_DISABLED_POLICY_STAGE' and stage['savedState'] == before['savedState'], 'DISABLED_STAGE_RESULT_OR_STATE_CHANGED')
        need(stage['package']['platformKey'] == report['platformKey'] == config['context']['platformKey']
             and stage['nativeApplicationArchitecture'] == report['platformKey'][7:], 'NATIVE_STAGE_ARCHITECTURE_CHANGED')
        need(stage['cryptoOptions'] == {'passwordStore': False, 'mockKeychain': False, 'runAsNode': False, 'preparedRuntimeOverride': False}
             and stage['storage'] == {'available': True, 'platform': 'darwin'}
             and stage['storageProbe'] == {'status': 'AVAILABLE', 'attempts': 1, 'completed': True}, 'EXACT_NATIVE_CRYPTO_PROBE_REQUIRED')
        steps = [row['name'] for row in stage['steps']]
        need(steps.count('safeStorage-availability') == 1 and 'identity-account-options' in steps
             and steps.index('identity-account-options') < steps.index('safeStorage-availability'), 'CRYPTO_PROBE_ORDER_OR_RETRY_CHANGED')
        need(stage['signatureBefore'] == stage['signatureAfter'] and stage['signatureAfter']['status'] == 'PASS_MAC_ADHOC_SIGNATURE', 'NATIVE_SIGNATURE_CHANGED')
        need(any(row['kind'] == 'product-main' and integer(row['pid'], 2) and re.fullmatch(r'[1-9][0-9]*', row['start']) for row in stage['applicationActors']),
             'REAL_PRODUCT_MAIN_REQUIRED')
        need(stage['capabilities']['availability'] == ('disabled' if is_disabled else 'supported'), 'DECLARED_PLATFORM_CAPABILITY_CHANGED')
        if is_disabled:
            need(stage['capabilities']['reasonCode'] == DISABLED_CODE and stage['preflight']['ok'] is stage['enableAttempt']['ok'] is False
                 and stage['preflight']['errorCode'] == stage['enableAttempt']['errorCode'] == DISABLED_CODE, 'DECLARED_POLICY_REFUSAL_REQUIRED')
            need(stage['enableRefusalState'] == {'id': report['fixtureIds']['disabledId'], 'enabled': False, 'status': 'failed', 'errorCode': DISABLED_CODE,
                 'pid': None, 'port': None, 'generation': None, 'consumers': []}, 'REFUSED_ENABLE_CHANGED_SAVED_INTENT')
            need(stage['restoredState']['enabled'] is True and stage['restoredState']['status'] == 'failed' and stage['restoredState']['errorCode'] == DISABLED_CODE
                 and stage['runtimeRoles'] == [] and [row['phase'] for row in stage['runtimeAbsence']] == ['before-requests', 'after-requests']
                 and all(row['mainIdentityVerified'] is True and row['ownedRuntimeChildren'] == [] for row in stage['runtimeAbsence']), 'DISABLED_RUNTIME_CHILDREN_EXIST')
        else:
            need(stage['preflight']['ok'] is True and stage['preflight']['value']['integrity'] is True and stage['preflight']['value']['storage'] is True
                 and {'host', 'guardian'} <= {row['kind'] for row in stage['runtimeRoles']}
                 and any(row['kind'] == 'core' and integer(row['port'], 1) for row in stage['runtimeRoles']), 'REAL_ENABLED_RUNTIME_REQUIRED')
        need([row['kind'] for row in stage['requests']] == ROUTES, 'EXACT_BDB_ROUTES_REQUIRED')
        for row in stage['requests']: route(row, not is_disabled, disabled=True)
        for witness in (stage['independentBefore'], stage['independentAfter']):
            need(len(witness['roles']) == 1 and witness['sentinel']['payloadBytes'] == 1024, 'INDEPENDENT_BDB_WITNESS_CHANGED')
            role = witness['roles'][0]
            need(role['kind'] == 'independent-vless-peer' and role['observation']['status'] == 'same-running'
                 and role['pid'] == peer['pid'] and role['port'] == peer['port'] and role['parentPid'] == witness['sentinel']['ownerPid']
                 and re.fullmatch(r'[1-9][0-9]*', role['start']), 'EXACT_INDEPENDENT_BDB_PEER_REQUIRED')
            starts.add(role['start'])
    need(len(starts) == 1, 'INDEPENDENT_PEER_REPLACED')
    return {'stages': 3, 'publicRouteProbes': 12, 'realAuthenticatedSuccesses': 9, 'explicitPolicyRefusals': 3}


def validate(raw_business, config, admission):
    need(set(raw_business) == {'roundtrip', 'disabled'}, 'BOTH_ORIGINAL_BUSINESSES_REQUIRED')
    results = {}
    for name, oracle in [('roundtrip', roundtrip), ('disabled', disabled)]:
        item = raw_business[name]
        for key in ('sourceCommit', 'platformKey', 'runId', 'runAttempt'):
            need(item['rawReport'][key] == config['context'][key], 'BUSINESS_CONTEXT_CHANGED')
        results[name] = oracle(item['rawReport'], config, admission, item['ciphertextReports'])
    left = raw_business['roundtrip']['rawReport']['stages'][1]['account']
    right = raw_business['disabled']['rawReport']['stages'][0]['account']
    need(all(left[key] == right[key] for key in ('uid', 'euid', 'homeSha256', 'applicationName', 'appId')), 'BUSINESS_ACCOUNT_CHANGED')
    return {'status': 'PASS_ORIGINAL_MAC_BUSINESS_RUNTIME', **results}
