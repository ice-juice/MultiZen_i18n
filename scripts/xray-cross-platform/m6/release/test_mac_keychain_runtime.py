"""Independent raw runtime oracles, with coherently rehashed synthetic wrappers."""
import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('tested_mac_business_runtime', HERE / 'mac_keychain_runtime.py')
R = importlib.util.module_from_spec(spec)
spec.loader.exec_module(R)


def input_hashes(value, depth=0):
    if isinstance(value, list): return [input_hashes(x, depth + 1) for x in value]
    if isinstance(value, dict):
        if 'path' in value and 'sha256' in value: return value['sha256']
        return {k: input_hashes(v, depth + 1) for k, v in value.items() if depth or k != 'gateReport'}
    return value


class OriginalRuntimeOracles(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.template = tempfile.TemporaryDirectory(prefix='mac-original-runtime-template-')
        pinned = HERE.parents[1] / 'm0/platform-acceptance/.runtime/node-v22.23.5-win-x64/node.exe'
        node = os.environ.get('XRAY_TEST_NODE') or (str(pinned) if pinned.is_file() else shutil.which('node'))
        if not node: raise RuntimeError('Installed Node is required for the shared synthetic fixture')
        subprocess.run([node, str(HERE.parent / 'compatibility/posix/keychain-business-test-fixture.mjs'),
                        '--output', cls.template.name], check=True, capture_output=True, timeout=30)

    @classmethod
    def tearDownClass(cls): cls.template.cleanup()

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='mac-original-runtime-case-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        shutil.copytree(self.template.name, self.root, dirs_exist_ok=True)
        self.proof = json.loads((self.root / 'proof.json').read_text())

    def read(self, reference):
        raw = (self.root / reference['path']).read_bytes()
        self.assertEqual(hashlib.sha256(raw).hexdigest(), reference['sha256'])
        return json.loads(raw)

    def rewrite(self, reference, value):
        raw = (json.dumps(value, ensure_ascii=False, sort_keys=True) + '\n').encode()
        (self.root / reference['path']).write_bytes(raw)
        reference['sha256'] = hashlib.sha256(raw).hexdigest()

    def resolved(self, value, logs=False):
        if isinstance(value, list): return [self.resolved(x, logs) for x in value]
        if isinstance(value, dict):
            if 'path' in value and 'sha256' in value:
                raw = (self.root / value['path']).read_bytes()
                self.assertEqual(hashlib.sha256(raw).hexdigest(), value['sha256'])
                return raw if logs else json.loads(raw)
            return {key: self.resolved(item, logs or key == 'commandLogs') for key, item in value.items()}
        return value

    def validate(self):
        raw = self.resolved(self.proof)
        self.assertEqual(raw['gateReport']['inputSha256'], input_hashes(self.proof))
        return R.validate(raw['business'], raw['configFile'], raw['admissionReports'])

    def mutate_report_and_rehash(self, business, mutation):
        reference = self.proof['business'][business]['rawReport']
        raw = self.read(reference); mutation(raw); self.rewrite(reference, raw)
        fixture = self.read(self.proof['fixtureReport'])
        next(row for row in fixture['business'] if row['name'] == business)['reportSha256'] = reference['sha256']
        self.rewrite(self.proof['fixtureReport'], fixture)
        gate = self.read(self.proof['gateReport']); gate['inputSha256'] = input_hashes(self.proof)
        self.rewrite(self.proof['gateReport'], gate)

    def rejected(self, name, mutation, code):
        self.mutate_report_and_rehash(name, mutation)
        with self.assertRaisesRegex(ValueError, code): self.validate()

    def test_complete_original_reports_require_25_public_probes_and_19_real_successes(self):
        result = self.validate()
        self.assertEqual(result['status'], 'PASS_ORIGINAL_MAC_BUSINESS_RUNTIME')
        self.assertEqual(result['roundtrip'], {'stages': 4, 'publicRouteProbes': 13, 'realAuthenticatedSuccesses': 10, 'unsupportedRouteRefusals': 3})
        self.assertEqual(result['disabled'], {'stages': 3, 'publicRouteProbes': 12, 'realAuthenticatedSuccesses': 9, 'explicitPolicyRefusals': 3})

    def test_real_account_schema_allows_abab_product_name_extra_without_weakening_identity(self):
        self.mutate_report_and_rehash('roundtrip', lambda r: [stage['account'].update(productName='MultiZen') for stage in r['stages']])
        self.validate()
        self.rejected('roundtrip', lambda r: [stage['account'].update(homeSha256='f' * 64) for stage in r['stages']], 'BUSINESS_ACCOUNT_CHANGED')

    def test_rehashed_abab_zero_peer_traffic_is_not_repaired_by_the_gate_pass(self):
        self.rejected('roundtrip', lambda r: r['stages'][3]['requests'][0].update(xrayPeerRequests=0), 'TRAFFIC_PATH_CHANGED')

    def test_rehashed_bdb_signature_failure_is_not_repaired_by_the_gate_pass(self):
        self.rejected('disabled', lambda r: r['stages'][2]['signatureAfter'].update(status='FAIL'), 'NATIVE_SIGNATURE_CHANGED')

    def test_disabled_generic_refusal_and_hidden_traffic_fail_after_complete_rehash(self):
        self.rejected('disabled', lambda r: r['stages'][1]['requests'][0].update(errorCode='TIMEOUT'), 'PRECISE_ROUTE_REFUSAL')

    def test_abab_refusal_needs_observation_window_and_no_origin_traffic(self):
        self.rejected('roundtrip', lambda r: r['stages'][2]['requests'][0].update(controlledGeoHits=1), 'REFUSED_ROUTE_EMITTED_TRAFFIC')

    def test_successful_ordinary_control_requires_authenticated_exit(self):
        self.rejected('disabled', lambda r: r['stages'][1]['requests'][3].update(authenticatedExitRequests=0), 'TRAFFIC_PATH_CHANGED')

    def test_stage_failure_cannot_hide_under_successful_outer_runtime(self):
        self.rejected('roundtrip', lambda r: r['stages'][3].update(result='FAIL'), 'ROUNDTRIP_STAGE_PACKAGE_OR_RESULT')

    def test_original_enabled_intent_and_references_survive_rollback(self):
        self.rejected('roundtrip', lambda r: r['stages'][2]['savedState']['references'][1].update(references=[]), 'SAVED_STATE_OR_REFERENCES_CHANGED')

    def test_no_credential_replacement_calls_after_first_creation(self):
        self.rejected('roundtrip', lambda r: r['stages'][3]['steps'].append({'name': 'ipc-xray.saveNode'}), 'CREDENTIAL_REPLACEMENT_CALL')

    def test_no_mock_keychain_or_forced_password_store_in_original_launch(self):
        self.rejected('roundtrip', lambda r: r['stages'][2]['launchArguments']['args'].append('--use-mock-keychain'), 'CRYPTO_LAUNCH_BYPASS')

    def test_disabled_retry_and_backend_substitution_are_rejected(self):
        self.rejected('disabled', lambda r: r['stages'][1]['storageProbe'].update(attempts=2), 'EXACT_NATIVE_CRYPTO_PROBE')

    def test_disabled_actor_creation_and_unconfirmed_cleanup_are_rejected(self):
        self.rejected('disabled', lambda r: r['stages'][1]['runtimeRoles'].append({'kind': 'host'}), 'DISABLED_RUNTIME_CHILDREN_EXIST')

    def test_forced_cleanup_is_not_confirmed_normal_closure(self):
        self.rejected('roundtrip', lambda r: r['stages'][1]['runtimeCleanup'].update(forced=True), 'STAGE_CLEANUP_UNKNOWN')

    def test_independent_peer_replacement_and_reused_generation_are_rejected(self):
        self.rejected('disabled', lambda r: r['stages'][2]['independentAfter']['roles'][0].update(start='999'), 'INDEPENDENT_PEER_REPLACED')

    def test_saved_policy_refusal_cannot_enable_the_disabled_instance(self):
        self.rejected('disabled', lambda r: r['stages'][1]['enableRefusalState'].update(enabled=True), 'REFUSED_ENABLE_CHANGED_SAVED_INTENT')

    def test_changed_embedded_runtime_or_cpu_architecture_are_rejected(self):
        self.rejected('disabled', lambda r: r['stages'][0].update(nativeApplicationArchitecture='arm64'), 'NATIVE_STAGE_ARCHITECTURE_CHANGED')

    def test_boolean_is_not_a_network_request_count(self):
        self.rejected('disabled', lambda r: r['stages'][0]['requests'][0].update(xrayPeerRequests=True), 'NONINTEGER_TRAFFIC_COUNTER')


if __name__ == '__main__': unittest.main()
