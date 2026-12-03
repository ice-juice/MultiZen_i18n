"""Synthetic evidence and tiny byte files only. No product, build or network."""
import copy
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

BASE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('release_evidence_aggregator', BASE / 'aggregate.py')
A = importlib.util.module_from_spec(spec); spec.loader.exec_module(A)


class ReleaseEvidence(unittest.TestCase):
    def put(self, name, value):
        path = self.root / name; path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(value if isinstance(value, bytes) else json.dumps(value, sort_keys=True).encode())
        return {'path': name, 'sha256': A.digest(path)}

    def read(self, ref): return json.loads((self.root / ref['path']).read_text())
    def rewrite(self, ref, value): ref.update(self.put(ref['path'], value))

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='multizen-release-contract-'); self.root = Path(self.temp.name).resolve()
        source_sha = 'a' * 64
        self.source = self.put('source-manifest.json', {'sourceCommit': source_sha, 'files': {'apps/desktop/scripts/test-network-app.mjs': 'b' * 64,
            '.github/workflows/xray-product.yml': 'b' * 64, '.github/workflows/xray-linux-product.yml': 'b' * 64,
            **{'scripts/xray-cross-platform/m6/release/' + name: 'b' * 64 for name in ('produce.py','canonical.py','aggregate.py','contract.json')}}})
        self.lock = self.put('yarn.lock', b'owned synthetic lock bytes')
        self.common = {'sourceCommit': source_sha, 'gitObjectFormat': 'sha256', 'version': '0.4.7-fixture.1',
                       'toolchain': A.CONTRACT['toolchain'], 'canonicalSourceManifestSha256': self.source['sha256'], 'lockfileSha256': self.lock['sha256']}
        self.manifest = {'schemaVersion': 1, 'kind': 'XRAY_RELEASE_CANDIDATE', 'candidate': self.common,
                         'sourceManifest': self.source, 'lockfile': self.lock, 'targets': {}}
        for index, (key, contract) in enumerate(A.CONTRACT['targets'].items()):
            subject = {name: hashlib.sha256((key + name).encode()).hexdigest() for name in A.CONTRACT['fingerprintFields']}
            run = {'workflow': contract['workflow'], 'id': str(1000 + index), 'attempt': '1', 'job': A.native_job_name(key), 'jobId': 2000 + index}
            native = {'system': contract['system'], 'machine': contract['machine'], 'osVersion': 'fixture OS version', 'emulated': False}
            environment = {**native, 'osRelease': native['osVersion'], 'sourceCommit': source_sha, 'platformKey': key, 'runId': run['id'], 'runAttempt': '1',
                'node': {'version': 'v22.23.5', 'platform': key.split('-')[0], 'arch': key.split('-')[1], 'abi': '127'},
                'sourceSha256': {'apps/desktop/scripts/test-network-app.mjs': 'b' * 64}}
            receipt = {'kind': 'XRAY_NATIVE_RELEASE_RECEIPT', 'status': 'PASS_NATIVE_RELEASE_RECEIPT', 'platformKey': key, 'candidate': self.common, 'subject': subject, 'run': run, 'native': native,
                'producer': {'sourceSha256': {name: 'b' * 64 for name in ('produce.py','canonical.py','aggregate.py','contract.json')}},
                'environmentEvidence': self.put(key + '/environment.json', environment),
                'runEvidence': self.put(key + '/api-run.json', {'id': int(run['id']), 'run_attempt': 1, 'head_sha': source_sha,
                    'conclusion': 'success', 'path': contract['workflow'], 'repository': {'full_name': A.CONTRACT['repository']}}),
                'jobEvidence': self.put(key + '/api-job.json', {'id': run['jobId'], 'run_id': int(run['id']), 'run_attempt': 1,
                    'head_sha': source_sha, 'name': run['job'], 'runner_name': 'synthetic-runner'}),
                'toolchainEvidence': self.put(key + '/toolchain.json', {'buildNode': '22.23.5', 'yarn': '4.5.0', 'electronBuilder': '25.1.8',
                    'electron': '33.4.11', 'requiredElectronAbi': '130', 'sqlite': '11.10.0'}),
                'candidateEvidence': self.put(key + '/candidate.json', {'sourceCommit': source_sha, 'platformKey': key, **subject, 'executable': 'candidate/product'}),
                'distributionTrust': {'mode': 'adhoc' if key.startswith('darwin') else 'unsigned', 'developerIdNotarized': False, 'authenticodeTrusted': False},
                'artifacts': [], 'requirements': {}}
            hashes = {}
            for role in contract['artifactRoles']:
                artifact = self.put(key + '/MultiZen-' + key + '.' + role, (key + role + ' synthetic archive').encode())
                artifact.update(role=role, name=Path(artifact['path']).name, bytes=(self.root / artifact['path']).stat().st_size, payload=subject)
                receipt['artifacts'].append(artifact); hashes[role] = artifact['sha256']
            installed = {'sourceCommit': source_sha, 'platformKey': key, 'status': contract['installationStatus'], 'cleanupErrors': []}
            if key.startswith('darwin'):
                installed.update(artifactSha256=hashes, installed={role: {'executable': 'installed/' + role + '/product'} for role in hashes})
            elif key.startswith('linux'):
                installed.update(artifactSha256=hashes['appimage'], mountIdentity={'mountpoint': '<repo>/owned/.mount_fixture'})
            else: installed.update(installed={'installerSha256': hashes['nsis'], 'executable': 'installed/nsis/product'})
            for requirement in A.CONTRACT['requirements']:
                field, expected = A.requirement_status(contract, requirement)
                raw = {field: expected, 'sourceCommit': source_sha, 'platformKey': key, 'runId': run['id'], 'runAttempt': '1',
                       'checks': [{'passed': True}], 'cleanupErrors': [], 'sourceSha256': environment['sourceSha256']}
                if requirement == 'installation': raw = installed
                if requirement == 'runtime' and key.startswith('linux'):
                    raw.update(mountedTwoBrowserAcceptance=True, artifactSha256=hashes['appimage'], ordinaryMatrixPassed=True, sharedMatrixPassed=True)
                proof = {'status': 'PASS', 'sourceCommit': source_sha, 'run': run, 'subject': subject, 'artifactSha256': hashes, 'cleanupConfirmed': True}
                if requirement == 'data-roundtrip':
                    b_package = {('manifestSha256' if name == 'runtimeManifestSha256' and key == 'win32-x64' else name): value for name, value in subject.items()}
                    b_package['mainSha256'] = 'c' * 64
                    b_package['version'] = self.common['version']
                    raw.update(dataReusedWithoutReset=True, databaseEditedByHarness=False, dataResetBetweenStages=False,
                        inputs={'baseline': {'package': {'appAsarSha256': 'd' * 64, 'mainSha256': 'e' * 64}, 'provenance': {'sourceCommit': '1' * 40}},
                                'candidate': {'package': b_package, 'provenance': {'sourceCommit': source_sha}}})
                    proof['scenario'] = contract['roundTripScenario']
                if requirement == 'platform-disabled':
                    prepared = {'status': 'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION', 'source': {'status': contract.get('disabledSourceStatus', 'PASS_DECLARED_DISABLED_SOURCE'),
                        'baseCommit': source_sha, 'soleParent': source_sha, 'disabledCommit': 'e' * 64,
                        'policy': {'path': 'apps/desktop/src/main/xray/XrayReleasePolicy.ts', 'disabledPlatforms': [key], 'beforeSha256': 'b' * 64, 'afterSha256': 'c' * 64}}}
                    proof['preparationReport'] = self.put(key + '/disabled-preparation.json', prepared)
                    b_package = {('manifestSha256' if name == 'runtimeManifestSha256' and key == 'win32-x64' else name): value for name, value in subject.items()}
                    raw.update(environmentOverrideUsed=False, databaseEditedByHarness=False, secretEditingCalled=False,
                        cryptoBackendChanged=False, keychainOrAclModified=False,
                        dataReusedWithoutReset=True, dataResetBetweenStages=False, sourceGuardsVerified=True, disabledCommit='e' * 64,
                        preparationSha256=proof['preparationReport']['sha256'], inputs={'B': {'package': b_package}},
                        stages=[{'packageRole': role, 'package': b_package if role == 'B' else {'disabled': True}} for role in ('B','D','B')])
                    proof['scenario'] = 'B-D-B'
                proof['rawReport'] = self.put(key + '/' + requirement + '.json', raw)
                if requirement in ('data-roundtrip', 'platform-disabled'):
                    if key == 'win32-x64' or requirement == 'platform-disabled':
                        gate = {'status': expected, 'sourceCommit': source_sha, 'platformKey': key, 'runId': run['id'], 'runAttempt': '1',
                            'checks': [{'passed': True}], 'fixtureReclamation': {'confirmed': True},
                            'sourceSha256': environment['sourceSha256'],
                            'roundtripSha256' if requirement == 'data-roundtrip' else 'runtimeSha256': proof['rawReport']['sha256']}
                        if requirement == 'platform-disabled' and key.startswith('darwin-'):
                            gate.update(kind='M6_SAME_JOB_MAC_DISABLED_POLICY_ROUNDTRIP_GATE', disabledCommit=raw['disabledCommit'])
                        proof['gateReport'] = self.put(key + '/' + requirement + '-gate.json', gate)
                    else: proof['gateReport'] = dict(proof['rawReport'])
                if requirement == 'runtime':
                    proof['startupReport'] = self.put(key + '/startup.json', {'status': 'PASS_PACKAGED_MULTIZEN_SMOKE', 'executableSha256': subject['executableSha256'],
                        'checks': [{'passed': True}, {'passed': True, 'runtime': {'packaged': True, 'electron': '33.4.11', 'abi': '130', 'platformKey': key}}, {'passed': True}]})
                    proof['matrices'] = {}
                    for kind, count in A.CONTRACT['runtimeMatrixChecks'].items():
                        exe = ('installed/' + ('dmg' if kind == 'ordinary' else 'zip') + '/product') if key.startswith('darwin') else '<repo>/owned/.mount_fixture/product' if key.startswith('linux') else 'installed/nsis/product'
                        cleanup = {'confirmed': True, 'roles': [{'observation': {'status': 'missing'}, 'port': 50000, 'portBindable': True}]}
                        matrix = {'result': 'PASS', 'platformKey': key, 'packaged': True, 'checks': ['case-' + str(n) for n in range(count)],
                            'appVersion': self.common['version'],
                            'cleanupErrors': [], 'pageErrors': [], 'candidate': subject, 'applicationExecutable': exe,
                            'sourceSha256': {'scripts/test-network-app.mjs': 'b' * 64},
                            'isolation': {'userDataVerified': True, 'sessionDataVerified': True, 'userProfilesReused': False},
                            'browserProcesses': [{'engine': name} for name in ('cloakbrowser', 'camoufox')],
                            **{name: cleanup for name in ('applicationCleanup', 'productCleanup', 'browserCleanup')}}
                        proof['matrices'][kind] = self.put(key + '/' + kind + '.json', matrix)
                receipt['requirements'][requirement] = proof
            if key.startswith('linux'):
                proof = receipt['requirements']['runtime']; raw = self.read(proof['rawReport'])
                raw.update(cleanupConfirmed=True, policyCleanupConfirmed=True, taskRunId='owned-fixture',
                    mountIdentity=installed['mountIdentity'], suites={})
                for kind, suite, count, launches in [('ordinary','product',22,2),('shared','shared',9,1)]:
                    raw['suites'][suite] = {'status': 'PASS', 'checks': count, 'applicationLaunches': launches,
                        'sha256': proof['matrices'][kind]['sha256'], 'cleanup': {'confirmed': True, 'forced': False}}
                self.rewrite(proof['rawReport'], raw)
                installed.update(appImageDualBrowserAcceptance=True, matrixReport={'sha256': proof['rawReport']['sha256']}, taskRunId='owned-fixture')
                self.rewrite(receipt['requirements']['installation']['rawReport'], installed)
                proof = receipt['requirements']['data-roundtrip']; raw = self.read(proof['rawReport'])
                raw.update(sessionId='desktop-fixture', taskRunId='roundtrip-fixture',
                    privateSessionClosure='DEFERRED_TO_M5_OUTER_GATE', fixtureCleanup={'confirmed': True},
                    stages=[{'packageRole': role, 'result': 'PASS_LINUX_APPLICATION_STAGE'}
                            for role in ('baseline', 'candidate', 'baseline', 'candidate')],
                    acceptance={'stageCount': 4, 'authenticatedRequestCount': 10, 'unsupportedRouteRefusals': 3})
                self.rewrite(proof['rawReport'], raw)
                controller = {name: raw[name] for name in ('platformKey', 'sourceCommit', 'runId', 'runAttempt', 'sessionId', 'taskRunId', 'sourceSha256')}
                controller.update(status='PASS_M6_LINUX_CONTROLLER', harnessExitCode=0, harnessStopped=True,
                    fixtureCleanupConfirmed=True, policyCleanupConfirmed=True, inputsAndSourcesUnchanged=True,
                    cleanupErrors=[], privateSessionClosure='DEFERRED_TO_M5_OUTER_GATE')
                proof['controllerReport'] = self.put(key + '/controller.json', controller)
                proof['sessionContextReport'] = self.put(key + '/session-context.json',
                    {'sessionId': raw['sessionId'], 'status': 'READY_PRIVATE_DESKTOP_SESSION'})
                session = {'status': 'PASS_PRIVATE_DESKTOP_WRAPPER', 'sessionId': raw['sessionId'],
                    'sessionContextSha256': proof['sessionContextReport']['sha256'], 'outerLauncherExitCode': 0,
                    'privateDbusSession': True, 'privateXdgKeyring': True, 'secretServiceOwnerConfirmed': True,
                    'forcedPasswordStore': False, 'sandboxBypassed': False, 'globalPolicyChanged': False,
                    'userKeyringOpened': False, 'policyBefore': {'fixture': 1}, 'policyAfter': {'fixture': 1},
                    'cleanup': {'keyringStopped': True, 'forced': False}}
                proof['privateSessionReport'] = self.put(key + '/private-session.json', session)
                product_proof = receipt['requirements']['product']; product = self.read(product_proof['rawReport'])
                product.update(privateSessionSha256=proof['privateSessionReport']['sha256'], sameSourceAfterSession=True)
                self.rewrite(product_proof['rawReport'], product)
                gate = {name: raw[name] for name in ('platformKey', 'sourceCommit', 'runId', 'runAttempt', 'sessionId', 'sourceSha256')}
                gate.update(kind='M6_LINUX_SAME_SESSION_ROUNDTRIP_GATE', status=contract['roundTripResult'],
                    roundtripSha256=proof['rawReport']['sha256'], controllerSha256=proof['controllerReport']['sha256'],
                    checks=[{'passed': True}], fixtureReclamation={'confirmed': True}, policyCleanupConfirmed=True,
                    inputsAndSourcesUnchanged=True, cleanupErrors=[])
                proof['gateReport'] = self.put(key + '/roundtrip-gate.json', gate)
            self.manifest['targets'][key] = self.put(key + '/receipt.json', receipt)

    def tearDown(self): self.temp.cleanup()
    def target(self, key='win32-x64'): return self.read(self.manifest['targets'][key])
    def save_target(self, receipt): self.rewrite(self.manifest['targets'][receipt['platformKey']], receipt)
    def report(self): return A.aggregate(self.root, self.manifest)
    def assert_blocked(self, contains):
        report = self.report(); self.assertFalse(report['fiveTargetCandidateReady']); self.assertIn(contains, json.dumps(report)); return report

    def test_complete_synthetic_bundle_passes_binding_but_never_minimum_os_or_publication(self):
        report = self.report(); self.assertTrue(report['fiveTargetCandidateReady'], report)
        self.assertFalse(report['minimumOsValidationComplete']); self.assertFalse(report['publicationAuthorized'])
        self.assertEqual(report['minimumMacOS']['target'], '13'); self.assertEqual(len(report['platforms']), 5)

    def test_linux_roundtrip_needs_original_controller_hash(self):
        target = self.target('linux-arm64'); proof = target['requirements']['data-roundtrip']
        controller = self.read(proof['controllerReport']); controller['harnessStopped'] = False
        self.rewrite(proof['controllerReport'], controller); self.save_target(target)
        self.assert_blocked('LINUX_ROUNDTRIP_CONTROLLER_BINDING_REQUIRED')

    def test_linux_roundtrip_inner_pass_cannot_replace_normal_outer_session_close(self):
        target = self.target('linux-arm64'); proof = target['requirements']['data-roundtrip']
        session = self.read(proof['privateSessionReport']); session['cleanup']['forced'] = True
        self.rewrite(proof['privateSessionReport'], session)
        product_proof = target['requirements']['product']; product = self.read(product_proof['rawReport'])
        product['privateSessionSha256'] = proof['privateSessionReport']['sha256']
        self.rewrite(product_proof['rawReport'], product); self.save_target(target)
        self.assert_blocked('LINUX_ROUNDTRIP_NORMAL_OUTER_CLOSURE_REQUIRED')

    def test_linux_roundtrip_rejects_another_session_or_missing_stages(self):
        target = self.target('linux-x64'); proof = target['requirements']['data-roundtrip']
        raw = self.read(proof['rawReport']); raw['sessionId'] = 'another-session'
        self.rewrite(proof['rawReport'], raw); gate = self.read(proof['gateReport'])
        gate['roundtripSha256'] = proof['rawReport']['sha256']; self.rewrite(proof['gateReport'], gate); self.save_target(target)
        self.assert_blocked('LINUX_ROUNDTRIP_SAME_SESSION_REQUIRED')
        raw['sessionId'] = gate['sessionId']; raw['stages'].pop()
        self.rewrite(proof['rawReport'], raw); gate['roundtripSha256'] = proof['rawReport']['sha256']
        self.rewrite(proof['gateReport'], gate); self.save_target(target)
        self.assert_blocked('LINUX_FOUR_STAGE_ACCEPTANCE_REQUIRED')

    def test_missing_linux_arm_target_blocks_complete_candidate(self):
        self.manifest['targets'].pop('linux-arm64'); self.assertEqual(len(self.assert_blocked('ALL_FIVE_TARGETS_REQUIRED')['platforms']), 5)

    def test_invalid_manifest_and_duplicate_json_keys_fail_closed(self):
        report = A.aggregate(self.root, [])
        self.assertFalse(report['fiveTargetCandidateReady']); self.assertEqual(len(report['platforms']), 5)
        reference = self.put('duplicate.json', b'{"status":"FAIL","status":"PASS"}')
        with self.assertRaisesRegex(ValueError, 'DUPLICATE_JSON_KEY'): A.referenced(self.root, reference)

    def test_same_name_rebuilt_package_is_detected_from_actual_bytes(self):
        target = self.target(); path = self.root / target['artifacts'][0]['path']; path.write_bytes(path.read_bytes() + b'changed')
        self.assert_blocked('EVIDENCE_BYTES_CHANGED')

    def test_another_commit_or_toolchain_cannot_reuse_native_pass(self):
        target = self.target(); target['candidate']['sourceCommit'] = 'f' * 64; self.save_target(target)
        self.assert_blocked('SOURCE_TOOLCHAIN_OR_VERSION_MISMATCH')

    def test_actual_node24_is_rejected_even_if_receipt_claims_pinned_tools(self):
        target = self.target(); env = self.read(target['environmentEvidence']); env['node']['version'] = 'v24.0.0'
        self.rewrite(target['environmentEvidence'], env); self.save_target(target); self.assert_blocked('ACTUAL_NODE_TOOLCHAIN_MISMATCH')

    def test_real_product_version_must_match_release_candidate(self):
        target = self.target(); ref = target['requirements']['runtime']['matrices']['ordinary']; raw = self.read(ref)
        raw['appVersion'] = '0.0.1'; self.rewrite(ref, raw); self.save_target(target); self.assert_blocked('RAW_BROWSER_MATRIX_INCOMPLETE')

    def test_duplicate_public_asset_names_cannot_silently_replace_another_arch(self):
        arm = self.target('linux-arm64'); other = self.target('linux-x64')['artifacts'][0]['name']
        asset = arm['artifacts'][0]; current = self.root / asset['path']; new = self.root / 'linux-arm64' / other
        new.write_bytes(current.read_bytes()); asset['path'] = new.relative_to(self.root).as_posix(); asset['name'] = other
        self.save_target(arm); self.assert_blocked('PUBLIC_ASSET_NAME_COLLISION')

    def test_api_run_identity_must_match_native_evidence(self):
        target = self.target(); record = self.read(target['runEvidence']); record['head_sha'] = 'f' * 64
        self.rewrite(target['runEvidence'], record); self.save_target(target); self.assert_blocked('ACTUAL_GITHUB_RUN_MISMATCH')

    def test_green_workflow_and_self_declared_pass_cannot_replace_failed_raw_gate(self):
        target = self.target(); proof = target['requirements']['product']; raw = self.read(proof['rawReport']); raw['status'] = 'FAIL'
        self.rewrite(proof['rawReport'], raw); self.save_target(target); self.assert_blocked('RAW_PRODUCT_GATE_NOT_PASSED')

    def test_mounted_smoke_is_not_mounted_two_browser_acceptance(self):
        target = self.target('linux-arm64'); proof = target['requirements']['runtime']; raw = self.read(proof['rawReport']); raw['status'] = 'PASS_APPIMAGE_MOUNTED_SMOKE'
        self.rewrite(proof['rawReport'], raw); self.save_target(target); self.assert_blocked('RAW_PRODUCT_GATE_NOT_PASSED:runtime')

    def test_missing_concrete_browser_matrix_blocks_runtime_even_with_gate_pass(self):
        target = self.target(); target['requirements']['runtime']['matrices'].pop('shared'); self.save_target(target)
        self.assert_blocked('BOTH_REAL_BROWSER_MATRICES_REQUIRED')

    def test_real_matrix_unknown_cleanup_or_wrong_installed_path_is_rejected(self):
        target = self.target(); ref = target['requirements']['runtime']['matrices']['ordinary']; raw = self.read(ref)
        raw['browserCleanup']['roles'][0]['observation']['status'] = 'unknown'; self.rewrite(ref, raw); self.save_target(target)
        self.assert_blocked('OBSERVED_RUNTIME_CLEANUP_REQUIRED')
        raw['browserCleanup']['roles'][0]['observation']['status'] = 'missing'; raw['applicationExecutable'] = 'another/product'
        self.rewrite(ref, raw); self.save_target(target); self.assert_blocked('MATRIX_DID_NOT_RUN_INSTALLED_CANDIDATE')

    def test_baseline_preparation_does_not_count_as_compatibility(self):
        target = self.target(); ref = target['requirements']['data-roundtrip']['rawReport']; raw = self.read(ref)
        raw['result'] = 'PASS_BASELINE_SOURCE_PACKAGE_PREPARATION'; self.rewrite(ref, raw); self.save_target(target)
        self.assert_blocked('RAW_PRODUCT_GATE_NOT_PASSED:data-roundtrip')

    def test_compatibility_must_use_this_B_in_this_native_job(self):
        target = self.target(); proof = target['requirements']['data-roundtrip']; proof['run']['id'] = '9999'
        self.save_target(target); self.assert_blocked('REQUIREMENT_USES_ANOTHER_BUILD:data-roundtrip')

    def test_metadata_only_baseline_and_environment_disabled_shortcuts_are_rejected(self):
        target = self.target(); ref = target['requirements']['data-roundtrip']['rawReport']; raw = self.read(ref)
        raw['inputs']['baseline']['package']['mainSha256'] = raw['inputs']['candidate']['package']['mainSha256']
        self.rewrite(ref, raw); self.save_target(target); self.assert_blocked('GENUINE_DISTINCT_BASELINE_REQUIRED')
        target = self.target('linux-x64'); ref = target['requirements']['platform-disabled']['rawReport']; raw = self.read(ref)
        raw['environmentOverrideUsed'] = True; self.rewrite(ref, raw); self.save_target(target); self.assert_blocked('REAL_DISABLED_POLICY_VARIANT_REQUIRED')

    def test_not_run_requirement_remains_a_specific_blocker(self):
        target = self.target(); target['requirements']['platform-disabled'] = {'status': 'NOT_RUN'}; self.save_target(target)
        self.assert_blocked('REQUIREMENT_NOT_PASSED:platform-disabled')

    def test_posix_roundtrip_uses_the_actual_runtime_manifest_field(self):
        target = self.target('darwin-x64'); proof = target['requirements']['data-roundtrip']; raw = self.read(proof['rawReport'])
        package = raw['inputs']['candidate']['package']
        package['manifestSha256'] = package.pop('runtimeManifestSha256')
        self.rewrite(proof['rawReport'], raw); self.save_target(target)
        self.assert_blocked('COMPATIBILITY_CANDIDATE_DIFFERS')

    def test_mac_disabled_requires_its_independent_gate_and_unchanged_crypto_backend(self):
        target = self.target('darwin-arm64'); proof = target['requirements']['platform-disabled']; gate = self.read(proof['gateReport'])
        gate['kind'] = 'M6_DECLARED_MAC_DISABLED_PACKAGE_PREPARATION'
        self.rewrite(proof['gateReport'], gate); self.save_target(target)
        self.assert_blocked('MAC_DISABLED_POLICY_GATE_REQUIRED')
        gate['kind'] = 'M6_SAME_JOB_MAC_DISABLED_POLICY_ROUNDTRIP_GATE'
        raw = self.read(proof['rawReport']); raw['keychainOrAclModified'] = True
        self.rewrite(proof['rawReport'], raw); gate['runtimeSha256'] = proof['rawReport']['sha256']
        self.rewrite(proof['gateReport'], gate); self.save_target(target)
        self.assert_blocked('MAC_DISABLED_POLICY_GATE_REQUIRED')

    def test_artifact_escape_and_unconfigured_trust_claims_are_rejected(self):
        target = self.target(); target['artifacts'][0]['path'] = '../outside.exe'; self.save_target(target); self.assert_blocked('BUNDLE_PATH_ESCAPE')
        target = self.target('darwin-arm64'); target['distributionTrust']['developerIdNotarized'] = True; self.save_target(target)
        self.assert_blocked('CURRENT_DISTRIBUTION_TRUST_SCOPE_CHANGED')


if __name__ == '__main__': unittest.main(verbosity=2)
