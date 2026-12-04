"""Offline original-graph replay and coherent tamper rejection; no native claims."""
import copy
import importlib.util
import json
from pathlib import Path
import plistlib
import shutil
import unittest

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('closure_integration_fixture', HERE / 'test_aggregate.py')
F = importlib.util.module_from_spec(spec); spec.loader.exec_module(F)
A, K = F.A, F.A.MAC_KEYCHAIN_CLOSURE
spec = importlib.util.spec_from_file_location('closure_retention_producer', HERE / 'produce.py')
P = importlib.util.module_from_spec(spec); spec.loader.exec_module(P)


class RetainedK3(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fixture = F.ReleaseEvidence(); cls.fixture.setUp()

    @classmethod
    def tearDownClass(cls): cls.fixture.tearDown()

    def setUp(self):
        self.root = self.fixture.root
        self.receipt = self.fixture.target('darwin-x64')
        self.source = self.fixture.read(self.fixture.source)
        self.proof = self.receipt['macKeychainClosure']; self.saved = set()

    def rewrite(self, reference, value):
        path = self.root / reference['path']
        if path not in self.saved:
            original = path.read_bytes(); self.addCleanup(path.write_bytes, original); self.saved.add(path)
        path.write_bytes(value if isinstance(value, bytes) else (json.dumps(value, sort_keys=True) + '\n').encode())
        reference['sha256'] = A.digest(path)

    def validate(self): return K.validate(self.root, self.proof, self.receipt, self.source, A)

    def closure(self): return self.fixture.read(self.proof['files']['closure.json'])

    def test_both_architectures_replay_complete_originals(self):
        for target in K.TARGETS:
            receipt = self.fixture.target(target)
            result = K.validate(self.root, receipt['macKeychainClosure'], receipt, self.source, A)
            self.assertEqual(result['status'], K.STATUS)
            self.assertEqual((result['archiveCount'], result['identityOriginalCount']), (10, 18))
            self.assertFalse(result['publicationAuthorized'])

    def test_new_canonical_source_cannot_drop_sidecar_or_downgrade_flag(self):
        self.receipt.pop('macKeychainClosure')
        self.assertTrue(K.required(self.receipt, self.source))
        result = A.validate_target(self.root, 'darwin-x64', self.receipt, self.receipt['candidate'], set(), self.source)
        self.assertEqual(result['status'], 'BLOCKED')
        self.assertIn('mac-keychain-closure', result['blockedRequirements'])
        historical = copy.deepcopy(self.source); historical['files'].pop(K.ENTRY)
        self.assertFalse(K.required(self.receipt, historical))

    def test_missing_archive_or_creation_original_is_rejected(self):
        for name in ('archives/KF04-owner-and-guardian-darwin-arm64.zip', 'identity/keychain-03-partition-complete.plist'):
            original = self.proof['files'].pop(name)
            with self.assertRaisesRegex(ValueError, 'COMPLETE_FIXED_ORIGINALS_REQUIRED'): self.validate()
            self.proof['files'][name] = original

    def test_other_run_or_attempt_cannot_be_rehashed_into_closure(self):
        closure = self.closure(); closure['runAttempt'] = '99'
        self.rewrite(self.proof['files']['closure.json'], closure)
        with self.assertRaisesRegex(ValueError, 'SOURCE_RUN_ATTEMPT_TARGET_CHANGED'): self.validate()

    def test_original_api_failure_is_rejected_after_outer_hashes_are_repaired(self):
        ref = self.proof['files']['admission.json']; admission = self.fixture.read(ref)
        admission['apiLedger']['/repos/ice-juice/MultiZen_i18n/actions/runs/201']['conclusion'] = 'failure'
        self.rewrite(ref, admission)
        closure = self.closure(); closure['admissionSha256'] = ref['sha256']
        self.rewrite(self.proof['files']['closure.json'], closure)
        with self.assertRaisesRegex(ValueError, 'K3_ORIGINAL_FAULT_RUN_NOT_SUCCESS'): self.validate()

    def test_creation_semantic_failure_survives_coherent_outer_rehash(self):
        name = 'keychain-03-partition-complete.plist'; ref = self.proof['files']['identity/' + name]
        value = plistlib.loads((self.root / ref['path']).read_bytes()); value['semanticChecksPassed'] = False
        self.rewrite(ref, plistlib.dumps(value))
        closure = self.closure(); closure['identityOriginals'][name] = ref['sha256']
        self.rewrite(self.proof['files']['closure.json'], closure)
        with self.assertRaisesRegex(ValueError, 'OFFLINE_REPLAY_REJECTED'): self.validate()

    def test_old_business_reference_cannot_point_to_another_graph(self):
        self.receipt['macKeychain']['configFile'] = copy.deepcopy(self.receipt['macKeychain']['fixtureReport'])
        with self.assertRaisesRegex(ValueError, 'BUSINESS_PROOF_REFERENCE_CHANGED'): self.validate()

    def test_fixed_validator_implementation_must_match_canonical_source(self):
        self.source['files'][K.ENTRY] = 'f' * 64
        with self.assertRaisesRegex(ValueError, 'VALIDATOR_SOURCE_CHANGED'): K.implementation_sources(self.source, A)

    def test_producer_retains_identical_originals_and_replays_after_relocation(self):
        output = self.root / 'k3-producer-retention'
        self.addCleanup(lambda: shutil.rmtree(output) if output.exists() else None)
        producer = P.Producer.__new__(P.Producer)
        producer.output, producer.refs = output, {}
        producer.mac_keychain = (self.root / self.proof['businessProof']['path']).parent
        producer.mac_keychain_closure = (self.root / self.proof['files']['closure.json']['path']).parent
        output.mkdir()
        receipt = copy.deepcopy(self.receipt)
        receipt['macKeychain'] = producer.mac_keychain_proof()
        receipt['macKeychainClosure'] = producer.mac_keychain_closure_proof()
        for name, ref in receipt['macKeychainClosure']['files'].items():
            self.assertEqual((output / ref['path']).read_bytes(), (self.root / self.proof['files'][name]['path']).read_bytes())
        self.assertEqual(K.validate(output, receipt['macKeychainClosure'], receipt, self.source, A)['status'], K.STATUS)

    def test_sealed_item_reference_is_preserved_and_must_be_sha256(self):
        audit = self.fixture.read(self.receipt['macKeychain']['sealedAuditReport'])
        self.assertEqual(A.MAC_KEYCHAIN.sealed_policy(audit)['persistentReferenceSha256'], audit['persistentReferenceSha256'])
        audit['persistentReferenceSha256'] = 'not-a-digest'
        with self.assertRaisesRegex(ValueError, 'PERSISTENT_ITEM_REFERENCE_REQUIRED'):
            A.MAC_KEYCHAIN.validate_audit(audit, [], {}, {}, {})


if __name__ == '__main__': unittest.main()
