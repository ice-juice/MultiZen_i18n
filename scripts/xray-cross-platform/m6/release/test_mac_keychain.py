"""Retained raw graph tests. Only a pure JS fixture is executed; no native APIs."""
import copy
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('mac_proof_aggregate', HERE / 'aggregate.py')
A = importlib.util.module_from_spec(spec); spec.loader.exec_module(A)
M = A.MAC_KEYCHAIN


class MacKeychainProof(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.template = tempfile.TemporaryDirectory(prefix='m6-keychain-synthetic-')
        node = os.environ.get('XRAY_TEST_NODE') or shutil.which('node')
        if not node: raise RuntimeError('Node is required for the shared synthetic proof fixture')
        subprocess.run([node, str(HERE.parent / 'compatibility/posix/keychain-business-test-fixture.mjs'),
                        '--output', cls.template.name], check=True, capture_output=True, timeout=30)

    @classmethod
    def tearDownClass(cls): cls.template.cleanup()

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='m6-keychain-adapter-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        shutil.copytree(self.template.name, self.root, dirs_exist_ok=True)
        self.proof = json.loads((self.root / 'proof.json').read_text())
        config = self.read(self.proof['configFile']); context = config['context']
        candidate = self.read(self.proof['admissionReports']['b'])
        self.receipt = {'platformKey': context['platformKey'], 'candidate': {'sourceCommit': context['sourceCommit']},
            'candidateEvidence': self.proof['admissionReports']['b'],
            'subject': {key: candidate[key] for key in A.CONTRACT['fingerprintFields']},
            'run': {'id': context['runId'], 'attempt': context['runAttempt']}, 'requirements': {}, 'macKeychain': self.proof}
        for name, requirement in [('roundtrip', 'data-roundtrip'), ('disabled', 'platform-disabled')]:
            self.receipt['requirements'][requirement] = {'rawReport': self.proof['business'][name]['rawReport']}
        self.receipt['requirements']['platform-disabled'].update(gateReport=self.proof['business']['disabled']['gateReport'],
                                                               preparationReport=self.proof['admissionReports']['d'])
        self.source = {'sourceCommit': context['sourceCommit'], 'files': config['sourceSha256']}

    def read(self, ref): return A.referenced(self.root, ref)

    def rewrite(self, ref, value):
        (self.root / ref['path']).write_bytes((json.dumps(value, ensure_ascii=False) + '\n').encode())
        ref['sha256'] = A.digest(self.root / ref['path'])

    def rewrap(self):
        gate = self.read(self.proof['gateReport']); gate['inputSha256'] = M.input_hashes(self.proof)
        self.rewrite(self.proof['gateReport'], gate)

    def validate(self): return M.validate(self.root, self.proof, self.receipt, self.source, A)

    def test_complete_named_scenario(self):
        result = self.validate()
        self.assertEqual(result['scenario'], M.SCENARIO)
        self.assertFalse(result['existingLoginItemUpgradeCovered'])

    def test_fixture_fail_cannot_be_repaired_by_successful_recovery(self):
        value = self.read(self.proof['fixtureReport']); value['status'] = 'FAIL'
        self.rewrite(self.proof['fixtureReport'], value); self.rewrap()
        with self.assertRaisesRegex(ValueError, 'ORIGINAL_BUSINESS_FIXTURE'): self.validate()

    def test_gate_only_cannot_be_business(self):
        value = self.read(self.proof['fixtureReport']); value['mode'] = 'gate'
        self.rewrite(self.proof['fixtureReport'], value); self.rewrap()
        with self.assertRaisesRegex(ValueError, 'ORIGINAL_BUSINESS_FIXTURE'): self.validate()

    def test_unknown_recovery_rejected_after_rehash(self):
        value = self.read(self.proof['recoveryReport']); value['cleanup']['allOwnedActorsStopped'] = False
        self.rewrite(self.proof['recoveryReport'], value); self.rewrap()
        with self.assertRaisesRegex(ValueError, 'RECOVERY_UNCONFIRMED'): self.validate()

    def test_cross_run_and_cross_arch_rejected(self):
        for field, value in [('runId', '9876'), ('platformKey', 'darwin-arm64')]:
            with self.subTest(field=field):
                original = self.read(self.proof['recoveryReport']); changed = copy.deepcopy(original); changed[field] = value
                self.rewrite(self.proof['recoveryReport'], changed); self.rewrap()
                with self.assertRaisesRegex(ValueError, 'SOURCE_RUN_OR_TARGET'): self.validate()
                self.rewrite(self.proof['recoveryReport'], original); self.rewrap()

    def test_raw_replacement_and_rehashed_wrapper_do_not_pass(self):
        ref = self.proof['business']['roundtrip']['rawReport']; value = self.read(ref)
        value['stages'][2]['account']['uid'] += 1
        self.rewrite(ref, value)
        fixture = self.read(self.proof['fixtureReport']); fixture['business'][0]['reportSha256'] = ref['sha256']
        self.rewrite(self.proof['fixtureReport'], fixture); self.rewrap()
        with self.assertRaisesRegex(ValueError, 'ACCOUNT_OR_USERDATA'): self.validate()

    def test_missing_or_duplicate_audits_rejected(self):
        self.proof['auditReports']['roundtrip'].pop(); self.rewrap()
        with self.assertRaisesRegex(ValueError, 'EXACT_AUDIT_COUNT'): self.validate()

    def test_original_audit_tampering_rejected(self):
        ref = self.proof['auditReports']['disabled'][0]
        value = self.read(ref); value['passwordDataRead'] = True
        self.rewrite(ref, value); self.rewrap()
        with self.assertRaisesRegex(ValueError, 'ORIGINAL_AUDIT_BINDING'): self.validate()

    def test_config_file_and_normalized_digest_are_distinct(self):
        config = self.read(self.proof['configFile'])
        self.assertNotEqual(self.proof['configFile']['sha256'], config['configSha256ForHooks'])
        config['uid'] += 1; self.rewrite(self.proof['configFile'], config); self.rewrap()
        with self.assertRaisesRegex(ValueError, 'NORMALIZED_CONFIG_CHANGED'): self.validate()

    def test_ordinary_login_report_cannot_satisfy_named_requirement(self):
        self.receipt['requirements']['data-roundtrip']['rawReport'] = {'path': 'old.json', 'sha256': '0' * 64}
        with self.assertRaisesRegex(ValueError, 'REQUIREMENT_SCENARIO_CHANGED'): self.validate()

    def test_omitted_source_binding_rejected(self):
        self.source['files'] = {}
        with self.assertRaisesRegex(ValueError, 'UNCOMMITTED_NATIVE_SOURCE'): self.validate()

    def test_actor_with_original_start_is_not_reclaimed(self):
        value = self.read(self.proof['recoveryReport']); ready = self.read(self.proof['sealedReadyReport'])
        value['ownerObservation'] = {**ready['owner'], 'status': 'running'}
        self.rewrite(self.proof['recoveryReport'], value); self.rewrap()
        with self.assertRaisesRegex(ValueError, 'ACTOR_NOT_RECLAIMED'): self.validate()

    def test_original_candidate_file_is_bound_beyond_payload_fields(self):
        self.receipt['candidateEvidence'] = {'path': 'same-payload-other-candidate.json', 'sha256': '0' * 64}
        with self.assertRaisesRegex(ValueError, 'CANDIDATE_PACKAGE_CHANGED'): self.validate()

    def test_invalid_cssm_bytes_fail_even_with_recomputed_sealed_policy(self):
        config = self.read(self.proof['configFile']); ids = self.read(self.proof['identityReport'])
        original = self.read(self.proof['originalConfigurationReport'])
        audit = self.read(self.proof['sealedAuditReport'])
        mutations = [
            lambda x: x['acl']['owner']['subject']['slots'][-1]['list']['slots'][1].update(data='0'),
            lambda x: x['acl']['owner']['subject']['slots'][-1]['list']['slots'][2].update(data=''),
            lambda x: x['acl']['entries'][0]['subject']['slots'][3]['list']['slots'][2].update(data='00'),
            lambda x: x['acl']['entries'][0]['subject']['slots'][3]['list']['slots'][3].update(data='zz'),
        ]
        for mutate in mutations:
            broken = copy.deepcopy(audit); mutate(broken)
            with self.subTest(mutation=mutations.index(mutate)), self.assertRaisesRegex(ValueError, 'ACL_'):
                M.validate_audit(broken, ids, original, config, M.sealed_policy(broken))


if __name__ == '__main__': unittest.main()
