"""Synthetic Linux D release bindings only; no build, application or native claim.

Field shapes follow disabled-linux/{prepare-linux,run-linux,runtime-contract}.mjs,
disabled-linux/ci.py and m5/{run-linux-ci,linux/desktop-session}.py. These minimal
fixtures exercise the release adapter, not the complete business runtime oracle.
"""
import copy
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

BASE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location('linux_disabled_release_adapter', BASE / 'aggregate.py')
A = importlib.util.module_from_spec(SPEC); SPEC.loader.exec_module(A)


class LinuxDisabledRelease(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='linux-d-release-fixture-')
        self.addCleanup(temporary.cleanup); self.root = Path(temporary.name).resolve()
        self.make()

    def put(self, name, value):
        path = self.root / name; path.parent.mkdir(parents=True, exist_ok=True)
        data = (json.dumps(value, sort_keys=True) + '\n').encode(); path.write_bytes(data)
        return {'path': name, 'sha256': hashlib.sha256(data).hexdigest()}

    def make(self, target='linux-x64'):
        self.target = target; source = 'b' * 64; disabled = 'd' * 64
        self.session_id = 'desktop-' + '1' * 32
        task = '1b917aeb-e384-4ac2-9e23-a6954445e269'
        self.frozen = {'scripts/xray-cross-platform/m6/compatibility/disabled-linux/run-linux.mjs': 'f' * 64,
                       'scripts/xray-cross-platform/m6/compatibility/disabled-linux/ci.py': 'e' * 64,
                       'scripts/xray-cross-platform/m5/run-linux-ci.py': 'a' * 64}
        self.source = {'sourceCommit': source, 'files': copy.deepcopy(self.frozen)}
        self.run = {'workflow': '.github/workflows/xray-linux-product.yml', 'id': '12345', 'attempt': '1',
                    'job': 'M5 UNPACKED + APPIMAGE ' + target}
        self.subject = {name: hashlib.sha256((target + name).encode()).hexdigest() for name in A.CONTRACT['fingerprintFields']}
        self.artifacts = {'appimage': 'c' * 64}
        self.receipt = {'platformKey': target, 'candidate': {'sourceCommit': source, 'version': '0.4.7'},
                        'run': self.run, 'subject': self.subject, 'requirements': {}}
        self.proof = {'status': 'PASS', 'sourceCommit': source, 'run': self.run, 'subject': self.subject,
                      'artifactSha256': self.artifacts, 'cleanupConfirmed': True, 'scenario': 'B-D-B'}
        identity = {'platformKey': target, 'sourceCommit': source, 'runId': self.run['id'], 'runAttempt': self.run['attempt']}
        inner = {**identity, 'sessionId': self.session_id, 'sourceSha256': copy.deepcopy(self.frozen),
                 'privateSessionClosure': 'DEFERRED_TO_M5_OUTER_GATE', 'cleanupErrors': []}
        prepared_hash = '8' * 64
        self.docs = {
            'preparation': {**identity, 'kind': 'M6_DECLARED_LINUX_DISABLED_PACKAGE_PREPARATION',
                'status': 'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION', 'disabledCommit': disabled,
                'source': {'kind': 'M6_DECLARED_LINUX_DISABLED_SOURCE', 'status': 'PASS_DECLARED_LINUX_DISABLED_SOURCE',
                    'target': target, 'baseCommit': source, 'soleParent': source, 'disabledCommit': disabled,
                    'policy': {'path': 'apps/desktop/src/main/xray/XrayReleasePolicy.ts', 'disabledPlatforms': [target],
                               'beforeSha256': '4' * 64, 'afterSha256': '5' * 64}},
                'sourceSha256': copy.deepcopy(self.frozen), 'm5PreparedRuntimeSha256': prepared_hash,
                'candidateBPackage': 'NOT_REQUIRED_BEFORE_M5_SESSION', 'compatibilityResult': 'NOT_EXECUTED',
                'runtimeResult': 'NOT_EXECUTED', 'sessionBound': False, 'guiApplicationLaunched': False,
                'cryptoAvailabilityTested': False},
            'context': {'status': 'READY_PRIVATE_DESKTOP_SESSION', 'sessionId': self.session_id,
                        'preparedProofSha256': prepared_hash, 'dbusAddressSha256': '9' * 64, 'display': ':99'},
            'session': {'status': 'PASS_PRIVATE_DESKTOP_WRAPPER', 'sessionId': self.session_id, 'outerLauncherExitCode': 0,
                'privateDbusSession': True, 'privateXdgKeyring': True, 'secretServiceOwnerConfirmed': True,
                'forcedPasswordStore': False, 'sandboxBypassed': False, 'globalPolicyChanged': False, 'userKeyringOpened': False,
                'policyBefore': {'apparmorEnabled': {'status': 'present', 'value': 'Y'}},
                'policyAfter': {'apparmorEnabled': {'status': 'present', 'value': 'Y'}},
                'cleanup': {'keyringPid': 4100, 'keyringStopped': True, 'forced': False}},
            'runtime': {**copy.deepcopy(inner), 'result': 'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP',
                'disabledCommit': disabled, 'taskRunId': task, 'databaseEditedByHarness': False, 'secretEditingCalled': False,
                'environmentOverrideUsed': False, 'dataReusedWithoutReset': True, 'dataResetBetweenStages': False,
                'sourceGuardsVerified': True, 'fixtureReclamation': {'confirmed': True},
                'browserEnginesLaunched': False, 'installerSemverUpgradeTested': False,
                'validation': {'status': 'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP', 'stages': 3, 'publicRouteProbes': 12,
                               'realAuthenticatedSuccesses': 9, 'explicitPolicyRefusals': 3},
                'packageInventories': {'before': {'B': '6' * 64, 'D': '7' * 64}, 'after': {'B': '6' * 64, 'D': '7' * 64}}},
            'controller': {**copy.deepcopy(inner), 'kind': 'M6_LINUX_DISABLED_CONTROLLER', 'status': 'PASS_M6_LINUX_CONTROLLER',
                'disabledCommit': disabled, 'taskRunId': task, 'scenario': 'B-D-B', 'harnessExitCode': 0, 'harnessStopped': True,
                'fixtureCleanupConfirmed': True, 'policyCleanupConfirmed': True, 'inputsAndSourcesUnchanged': True,
                'actorOrder': {'status': 'PASS_LOGICAL_ACTOR_LEASE_ORDER', 'current': None,
                    'completed': [{'stage': name, 'role': role, 'cleanup': {'confirmed': True}}
                                  for name, role in [('B-create', 'candidate'), ('D-disabled', 'baseline'), ('B-restored', 'candidate')]]}},
            'gate': {**copy.deepcopy(inner), 'kind': 'M6_SAME_SESSION_LINUX_DISABLED_POLICY_ROUNDTRIP_GATE',
                'status': 'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP', 'disabledCommit': disabled,
                'checks': [{'name': 'fixed B-D-B with complete cleanup', 'passed': True}],
                'fixtureReclamation': {'confirmed': True}, 'policyCleanupConfirmed': True, 'inputsAndSourcesUnchanged': True},
            'product': {**identity, 'status': 'PASS_M5_LINUX_UNPACKED_PRODUCT', 'sessionId': self.session_id,
                'sameSourceAfterSession': True, 'preparedRuntimeSha256': prepared_hash,
                'm6DisabledRequested': True, 'm6DisabledPolicyRoundtripAcceptance': True,
                'checks': [{'name': 'complete D evidence and normally closed same private session', 'passed': True}]}}
        b = {**self.subject, 'mainSha256': '1' * 64, 'manifestSourceCommit': source, 'version': '0.4.7'}
        d = {**b, 'mainSha256': '2' * 64, 'manifestSourceCommit': disabled}
        self.docs['runtime']['inputs'] = {'B': {'sourceCommit': source, 'package': b}, 'D': {'sourceCommit': disabled, 'package': d}}
        self.docs['runtime']['stages'] = [
            {'name': name, 'packageRole': role, 'package': copy.deepcopy(b if role == 'B' else d),
             'result': 'PASS_DISABLED_POLICY_STAGE', 'leaseReleaseStatus': 'CONFIRMED', 'leaseCleanup': {'confirmed': True},
             'allApplicationActorsStopped': {'confirmed': True}, 'runtimeCleanup': {'confirmed': True, 'forced': False},
             'account': {'uid': 1001, 'euid': 1001, 'homeSha256': '3' * 64,
                         'applicationName': '@multizen/desktop', 'appId': 'com.multizen.desktop', 'productName': 'MultiZen'},
             'session': {'sessionId': self.session_id, 'dbusAddressSha256': '9' * 64, 'display': ':99'},
             'storage': {'status': 'OBSERVED', 'available': True, 'platform': 'linux', 'backend': 'gnome_libsecret', 'requestCount': 1},
             'secretServiceOwnerSha256': 'a' * 64, 'linuxLaunch': {'status': 'PASS_LINUX_ELECTRON_LAUNCH'}}
            for name, role in [('B-create', 'B'), ('D-disabled', 'D'), ('B-restored', 'B')]]
        self.publish()

    def publish(self):
        """Rehash all dependent references so negative cases test semantics."""
        self.proof['preparationReport'] = self.put('preparation.json', self.docs['preparation'])
        self.proof['sessionContextReport'] = self.put('session-context.json', self.docs['context'])
        self.docs['session']['sessionContextSha256'] = self.proof['sessionContextReport']['sha256']
        self.proof['privateSessionReport'] = self.put('private-session.json', self.docs['session'])
        self.docs['runtime']['preparationSha256'] = self.proof['preparationReport']['sha256']
        self.proof['rawReport'] = self.put('m6-disabled/runtime.json', self.docs['runtime'])
        self.proof['controllerReport'] = self.put('m6-disabled/controller.json', self.docs['controller'])
        for field, reference in [('runtimeSha256', 'rawReport'), ('controllerSha256', 'controllerReport'), ('preparationSha256', 'preparationReport')]:
            self.docs['gate'][field] = self.proof[reference]['sha256']
        self.proof['gateReport'] = self.put('m6-disabled/gate.json', self.docs['gate'])
        self.docs['product']['privateSessionSha256'] = self.proof['privateSessionReport']['sha256']
        for part, reference in [('Runtime', 'rawReport'), ('Controller', 'controllerReport'), ('Gate', 'gateReport'), ('Preparation', 'preparationReport')]:
            self.docs['product']['m6Disabled' + part + 'Sha256'] = self.proof[reference]['sha256']
        self.publish_product()

    def publish_product(self):
        self.receipt['requirements']['product'] = {'rawReport': self.put('m5-gate.json', self.docs['product'])}

    def validate(self):
        return A.validate_requirement(self.root, 'platform-disabled', self.proof, self.receipt,
                                      A.CONTRACT['targets'][self.target], self.artifacts, self.source)

    def reject(self, change, reason):
        self.make(); change(self.docs); self.publish()
        with self.assertRaisesRegex(ValueError, reason): self.validate()

    def test_real_field_shapes_pass_for_both_linux_targets(self):
        for target in ('linux-x64', 'linux-arm64'):
            with self.subTest(target=target):
                self.make(target); result = self.validate(); self.assertEqual(result['status'], 'PASS')
                self.assertEqual(result['rawReportSha256'], self.proof['rawReport']['sha256'])

    def test_all_four_outer_d_hashes_are_required_including_gate_hash(self):
        for part in ('Runtime', 'Controller', 'Gate', 'Preparation'):
            with self.subTest(part=part):
                self.make(); del self.docs['product']['m6Disabled' + part + 'Sha256']; self.publish_product()
                with self.assertRaisesRegex(ValueError, 'LINUX_DISABLED_OUTER_ACCEPTANCE_HASH_BINDING_REQUIRED'): self.validate()

    def test_actual_original_bytes_cannot_be_replaced_after_reference_freeze(self):
        for reference in ('rawReport', 'controllerReport', 'gateReport', 'preparationReport', 'privateSessionReport', 'sessionContextReport'):
            with self.subTest(reference=reference):
                self.make(); (self.root / self.proof[reference]['path']).write_text('{}', encoding='utf-8')
                with self.assertRaisesRegex(ValueError, 'EVIDENCE_BYTES_CHANGED'): self.validate()

    def test_gate_must_bind_original_runtime_and_controller(self):
        for field, reason in [('runtimeSha256', 'COMPATIBILITY_RAW_HASH_OR_CLEANUP_CHANGED'),
                              ('controllerSha256', 'LINUX_ROUNDTRIP_CONTROLLER_BINDING_REQUIRED')]:
            with self.subTest(field=field):
                self.make(); self.docs['gate'][field] = '0' * 64
                self.proof['gateReport'] = self.put('m6-disabled/gate.json', self.docs['gate'])
                self.docs['product']['m6DisabledGateSha256'] = self.proof['gateReport']['sha256']; self.publish_product()
                with self.assertRaisesRegex(ValueError, reason): self.validate()

    def test_changed_session_is_rejected_in_each_original_and_each_stage(self):
        for document in ('runtime', 'controller', 'gate', 'session', 'context'):
            with self.subTest(document=document):
                self.reject(lambda docs: docs[document].update(sessionId='desktop-' + '2' * 32),
                            'LINUX_ROUNDTRIP_(SAME_SESSION|OUTER_HASH_BINDING)_REQUIRED')
        self.reject(lambda docs: docs['runtime']['stages'][1]['session'].update(sessionId='foreign'),
                    'LINUX_DISABLED_SAME_REAL_KEYRING_ACCOUNT_REQUIRED')

    def test_unknown_exit_forced_keyring_and_changed_global_policy_are_rejected(self):
        for field, value in [('outerLauncherExitCode', None), ('status', 'FAIL_PRIVATE_DESKTOP_CLEANUP'),
                             ('cleanup', {'keyringStopped': True, 'forced': True}),
                             ('cleanup', {'keyringStopped': False, 'forced': False}), ('policyAfter', {'changed': True}),
                             ('privateDbusSession', False), ('secretServiceOwnerConfirmed', False)]:
            with self.subTest(field=field, value=value):
                self.reject(lambda docs: docs['session'].update({field: value}), 'LINUX_ROUNDTRIP_NORMAL_OUTER_CLOSURE_REQUIRED')

    def test_each_inner_cleanup_error_is_rejected_even_with_pass_status(self):
        for name in ('runtime', 'controller', 'gate'):
            with self.subTest(document=name):
                self.reject(lambda docs: docs[name].update(cleanupErrors=['cleanup unknown']), 'CLEANUP')
        for field, value in [('harnessExitCode', None), ('harnessStopped', False), ('fixtureCleanupConfirmed', False),
                             ('policyCleanupConfirmed', False), ('inputsAndSourcesUnchanged', False),
                             ('forcedHarnessCleanup', True), ('forcedActorCleanup', [{'pid': 4101}])]:
            with self.subTest(field=field):
                self.reject(lambda docs: docs['controller'].update({field: value}), 'LINUX_ROUNDTRIP_CONTROLLER_CLEANUP_REQUIRED')

    def test_missing_raw_stage_and_incomplete_or_reordered_controller_never_pass(self):
        self.reject(lambda docs: docs['runtime']['stages'].pop(), 'COMPLETE_DISABLED_CYCLE_REQUIRED')
        self.reject(lambda docs: docs['controller']['actorOrder']['completed'].pop(), 'LINUX_DISABLED_THREE_STAGE_CONTROLLER_REQUIRED')
        self.reject(lambda docs: docs['controller']['actorOrder']['completed'].reverse(), 'LINUX_DISABLED_THREE_STAGE_CONTROLLER_REQUIRED')
        self.reject(lambda docs: docs['controller']['actorOrder'].pop('current'), 'LINUX_DISABLED_THREE_STAGE_CONTROLLER_REQUIRED')

    def test_pending_lease_and_incomplete_actor_or_runtime_cleanup_are_rejected(self):
        for field, value in [('leaseReleaseStatus', 'PENDING_CONTROLLER_ACK'), ('leaseCleanup', {'confirmed': False}),
                             ('allApplicationActorsStopped', {'confirmed': False}), ('runtimeCleanup', {'confirmed': False}),
                             ('runtimeCleanup', {'confirmed': True, 'forced': True})]:
            with self.subTest(field=field, value=value):
                self.reject(lambda docs: docs['runtime']['stages'][1].update({field: value}), 'LINUX_DISABLED_STAGE_OR_LEASE_CLEANUP_REQUIRED')

    def test_package_inventory_must_bind_both_unchanged_directories(self):
        for inventory in ({}, {'before': {}, 'after': {}}, {'before': {'B': '6' * 64}, 'after': {'B': '6' * 64}},
                          {'before': {'B': 'short', 'D': '7' * 64}, 'after': {'B': 'short', 'D': '7' * 64}},
                          {'before': {'B': '6' * 64, 'D': '7' * 64}, 'after': {'B': '6' * 64, 'D': '0' * 64}}):
            with self.subTest(inventory=inventory):
                self.reject(lambda docs: docs['runtime'].update(packageInventories=inventory), 'LINUX_DISABLED_COMPLETE_UNCHANGED_INVENTORIES_REQUIRED')

    def test_d_source_must_be_the_exact_single_policy_child_of_current_b(self):
        for field, value in [('status', 'PASS_DECLARED_DISABLED_SOURCE'), ('baseCommit', '0' * 64),
                             ('soleParent', '0' * 64), ('disabledCommit', 'e' * 64)]:
            with self.subTest(field=field):
                self.reject(lambda docs: docs['preparation']['source'].update({field: value}), 'REAL_DISABLED_POLICY_VARIANT_REQUIRED')
        for field, value in [('path', 'apps/desktop/package.json'), ('disabledPlatforms', ['linux-arm64']), ('afterSha256', '4' * 64)]:
            with self.subTest(policy=field):
                self.reject(lambda docs: docs['preparation']['source']['policy'].update({field: value}), 'REAL_DISABLED_POLICY_VARIANT_REQUIRED')
        for document in ('gate', 'controller'):
            with self.subTest(document=document):
                self.reject(lambda docs: docs[document].update(disabledCommit='e' * 64), 'LINUX_DISABLED_THREE_STAGE_CONTROLLER_REQUIRED')

    def test_source_snapshots_must_match_the_frozen_committed_verifier(self):
        for document in ('runtime', 'controller', 'gate'):
            with self.subTest(document=document):
                self.reject(lambda docs: docs[document].update(sourceSha256={next(iter(self.frozen)): '0' * 64}), 'NATIVE_SOURCE_BYTES_DIFFER')

    def test_preparation_cannot_claim_runtime_or_a_different_private_runtime(self):
        for field, value in [('m5PreparedRuntimeSha256', '0' * 64), ('candidateBPackage', 'REQUIRED'), ('runtimeResult', 'PASS'),
                             ('compatibilityResult', 'PASS'), ('sessionBound', True), ('guiApplicationLaunched', True)]:
            with self.subTest(field=field):
                self.reject(lambda docs: docs['preparation'].update({field: value}), 'LINUX_DISABLED_PRE_SESSION_PREPARATION_REQUIRED')

    def test_business_count_summary_cannot_drop_refusals_or_real_authenticated_successes(self):
        for field, value in [('stages', 2), ('publicRouteProbes', 11), ('realAuthenticatedSuccesses', 8), ('explicitPolicyRefusals', 2)]:
            with self.subTest(field=field):
                self.reject(lambda docs: docs['runtime']['validation'].update({field: value}), 'LINUX_DISABLED_NATIVE_BUSINESS_RESULT_REQUIRED')

    def test_same_ordinary_account_and_real_keyring_backend_are_required(self):
        self.reject(lambda docs: docs['runtime']['stages'][0]['account'].update(uid=0, euid=0), 'LINUX_DISABLED_ORDINARY_ACCOUNT_REQUIRED')
        for field, value in [('account', {'uid': 1002, 'euid': 1002}),
                             ('storage', {'platform': 'linux', 'available': True, 'backend': 'basic_text'}),
                             ('storage', {'platform': 'linux', 'available': False, 'backend': 'gnome_libsecret'}),
                             ('secretServiceOwnerSha256', '0' * 64), ('linuxLaunch', {'status': 'FAIL'})]:
            with self.subTest(field=field):
                self.reject(lambda docs: docs['runtime']['stages'][1].update({field: value}), 'LINUX_DISABLED_SAME_REAL_KEYRING_ACCOUNT_REQUIRED')


if __name__ == '__main__': unittest.main(verbosity=2)
