"""Synthetic ZIP/receipt regression tests; no network or native applications."""
import copy
import hashlib
import json
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
import zipfile

SOURCE = Path(__file__).resolve().parent / 'm0-import-artifacts.py'
SHA = 'a' * 64
SOURCES = {'scripts/xray-cross-platform/fixture-verifier.mjs': 'b' * 64}
PREFIXES = {'m6-linux-disabled-preparation': 'xray-m6-linux-disabled-preparation',
            'm6-installer-semver': 'xray-m6-installer-roundtrip', 'm6-keychain-compile': 'xray-m6-keychain-compile',
            'm6-keychain-fixture': 'xray-m6-keychain-fixture', 'm6-linux-baseline': 'xray-m6-linux-baseline'}
GROUPS = {'m6-linux-disabled-preparation': 'm6/linux-disabled-preparation-ci-runs',
          'm6-installer-semver': 'm6/installer-semver-ci-runs', 'm6-keychain-compile': 'm6/keychain-compile-ci-runs',
          'm6-keychain-fixture': 'm6/keychain-fixture-ci-runs', 'm6-linux-baseline': 'm6/linux-baseline-ci-runs'}


def encoded(value): return value if isinstance(value, bytes) else json.dumps(value, sort_keys=True).encode()
def digest(value): return hashlib.sha256(value).hexdigest()


class ArtifactImport(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='xray-import-fixture-'); self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve(); self.script = self.root / 'm0-import-artifacts.py'
        self.script.write_bytes(SOURCE.read_bytes()); self.downloads = self.root / 'downloads'; self.downloads.mkdir()

    def fixture(self, phase, target=None):
        target = target or ('win32-x64' if phase == 'm6-installer-semver' else 'darwin-arm64' if phase.startswith('m6-keychain') else 'linux-x64')
        identity = {'sourceCommit': SHA, 'platformKey': target, 'runId': '123', 'runAttempt': '1'}
        common = {**identity, 'sourceSha256': copy.deepcopy(SOURCES)}
        if phase == 'm6-linux-disabled-preparation':
            files = {'environment.json': {**common, 'kind': 'M6_LINUX_D_PRE_SESSION_CONTEXT'},
                'preparation.json': {**common, 'kind': 'M6_DECLARED_LINUX_DISABLED_PACKAGE_PREPARATION',
                    'status': 'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION', 'disabledCommit': 'd' * 64,
                    'runtimeResult': 'NOT_EXECUTED', 'compatibilityResult': 'NOT_EXECUTED',
                    'sessionBound': False, 'guiApplicationLaunched': False}}
        elif phase == 'm6-installer-semver':
            env = {'kind': 'M6_WINDOWS_INSTALLER_ENVIRONMENT', 'sourceSha256': copy.deepcopy(SOURCES),
                   'context': {'GITHUB_SHA': SHA, 'GITHUB_RUN_ID': '123', 'GITHUB_RUN_ATTEMPT': '1'}}
            files = {'environment.json': env, 'gate.json': {**common, 'kind': 'M6_WINDOWS_INSTALLER_SEMVER_GATE',
                'status': 'PASS_WINDOWS_MANUAL_NSIS_SEMVER_ROUNDTRIP', 'environmentSha256': digest(encoded(env)),
                'originalBRestored': True, 'automaticUpdateExecuted': False, 'otherPlatformsAccepted': False,
                'publicationAuthorized': False, 'acceptance': {'method': 'NSIS_PER_USER_MANUAL'}}}
        elif phase == 'm6-keychain-compile':
            files = {'compile.json': {**common, 'kind': 'M6_MAC_KEYCHAIN_COMPILE_INSPECT_ONLY',
                'status': 'PASS_NATIVE_KEYCHAIN_COMPILE_INSPECT_ONLY', 'keychainCreated': False,
                'keychainConfigurationChanged': False, 'keychainItemsRead': False}}
        elif phase == 'm6-keychain-fixture':
            env = {**common, 'kind': 'M6_MAC_KEYCHAIN_FIXTURE_ENVIRONMENT', 'status': 'PASS_NATIVE_IDENTITY'}
            files = {'environment.json': env,
                # The actual Python executor replaces the early kind with this
                # scenario/mode pair; do not invent a kind on completed reports.
                'fixture.json': {**common, 'scenario': 'm6-macos-preprovisioned-private-keychain-v1', 'mode': 'gate',
                    'status': 'PASS_PREPROVISIONED_NATIVE_KEYCHAIN_GATE', 'nativeGate': {'status': 'PASS_NATIVE_FIXTURE_GATE'}},
                'recovery.json': {**common, 'kind': 'M6_MAC_KEYCHAIN_INDEPENDENT_RECOVERY',
                    'status': 'PASS_INDEPENDENT_KEYCHAIN_RECOVERY', 'environmentSha256': digest(encoded(env))}}
        else:
            files = {'environment.json': common, 'baseline-build.json': {**common,
                'kind': 'M6_GENUINE_LINUX_BASELINE_SOURCE_BUILD', 'status': 'PASS_GENUINE_LINUX_BASELINE_PREPARATION',
                'compatibilityResult': 'NOT_EXECUTED', 'applicationLaunched': False, 'safeStorageVerified': False}}
        return target, files

    def invoke(self, phase, files, target=None, receipt_changes=None, extra_entries=()):
        target = target or self.fixture(phase)[0]
        archive = self.downloads / (PREFIXES[phase] + '-' + target + '-1.zip')
        with zipfile.ZipFile(archive, 'w') as bundle:
            for name, value in files.items(): bundle.writestr(name, encoded(value))
            for entry, value in extra_entries: bundle.writestr(entry, encoded(value))
        receipt = {'phase': phase, 'runId': 123, 'runAttempt': 1, 'sourceCommit': SHA,
                   'artifacts': [{'platform': target, 'sha256': digest(archive.read_bytes())}]}
        receipt.update(receipt_changes or {})
        path = self.root / 'receipt.json'; path.write_bytes(encoded(receipt))
        result = subprocess.run([sys.executable, '-B', str(self.script), '--receipt', str(path), '--downloads', str(self.downloads)],
                                capture_output=True, text=True, timeout=15)
        destination = self.root / 'evidence' / GROUPS[phase] / '123-attempt-1'
        return result, destination

    def imported(self, phase, files=None, target=None):
        if files is None: target, files = self.fixture(phase, target)
        result, directory = self.invoke(phase, files, target)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads((directory / 'verified-downloads.json').read_text()), directory

    def test_linux_d_only_records_preparation_on_both_architectures(self):
        phase = 'm6-linux-disabled-preparation'
        for target in ('linux-x64', 'linux-arm64'):
            with self.subTest(target=target):
                summary, _ = self.imported(phase, target=target); row = summary['artifacts'][0]
                self.assertEqual(row['gate'], 'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION')
                self.assertEqual(row['m6']['runtimeResult'], 'NOT_EXECUTED'); self.assertEqual(row['m6']['compatibilityResult'], 'NOT_EXECUTED')
                self.assertFalse(row['m6']['nativeAcceptance']); self.assertEqual(row['environment']['sourceSha256'], SOURCES)

    def test_d_cannot_promote_runtime_or_substitute_another_preparation_kind(self):
        phase = 'm6-linux-disabled-preparation'
        for change in ({'runtimeResult': 'PASS'}, {'sessionBound': True}, {'guiApplicationLaunched': True}):
            target, files = self.fixture(phase); files['preparation.json'].update(change)
            with self.subTest(change=change): self.assertNotEqual(self.invoke(phase, files, target)[0].returncode, 0)
        target, files = self.fixture(phase); files['preparation.json']['kind'] = 'M6_DECLARED_MAC_DISABLED_PACKAGE_PREPARATION'
        summary, _ = self.imported(phase, files, target)
        self.assertEqual(summary['artifacts'][0]['gate'], 'INCOMPLETE_MISSING_GATE')

    def test_installer_uses_actual_artifact_prefix_and_context_without_rewriting_bytes(self):
        phase = 'm6-installer-semver'; target, files = self.fixture(phase); files['diagnostic.log'] = b'\xff\x00\r\noriginal log\r\n'
        summary, directory = self.imported(phase, files, target); row = summary['artifacts'][0]
        self.assertEqual(row['gate'], 'PASS_WINDOWS_MANUAL_NSIS_SEMVER_ROUNDTRIP')
        self.assertTrue(row['artifact'].startswith('xray-m6-installer-roundtrip-'))
        self.assertEqual(row['environment']['sourceCommit'], SHA); self.assertEqual(row['environment']['platformKey'], target)
        self.assertEqual(row['environment']['sourceSha256'], SOURCES)
        for name, value in files.items(): self.assertEqual((directory / target / name).read_bytes(), encoded(value))

    def test_installer_missing_gate_stays_incomplete_despite_foreign_pass(self):
        phase = 'm6-installer-semver'; target, files = self.fixture(phase)
        files['gate.json']['kind'] = 'M6_SAME_JOB_APPLICATION_ROUNDTRIP_GATE'
        files['baseline/environment.json'] = {'sourceCommit': '0' * 64, 'platformKey': target}
        files['runtime.json'] = {'result': 'PASS_WINDOWS_MANUAL_NSIS_SEMVER_ROUNDTRIP'}
        summary, _ = self.imported(phase, files, target); row = summary['artifacts'][0]
        self.assertFalse(row['gatePresent']); self.assertEqual(row['gate'], 'INCOMPLETE_MISSING_GATE')
        self.assertEqual(row['m6']['compatibilityResult'], 'INCOMPLETE_MISSING_GATE')
        self.assertIsNone(row['m6']['acceptance'])

    def test_compile_only_artifact_supplies_source_identity_without_claiming_fixture(self):
        phase = 'm6-keychain-compile'
        for target in ('darwin-arm64', 'darwin-x64'):
            with self.subTest(target=target):
                summary, directory = self.imported(phase, target=target); row = summary['artifacts'][0]
                self.assertEqual(row['gate'], 'PASS_NATIVE_KEYCHAIN_COMPILE_INSPECT_ONLY')
                self.assertEqual(row['m6']['fixtureResult'], 'NOT_EXECUTED'); self.assertEqual(row['m6']['businessResult'], 'NOT_EXECUTED')
                self.assertEqual(row['environment']['sourceEvidence'], 'compile.json')
                self.assertFalse((directory / target / 'environment.json').exists())

    def test_completed_fixture_matches_real_scenario_shape_and_never_promotes_k2_to_k3(self):
        summary, _ = self.imported('m6-keychain-fixture'); row = summary['artifacts'][0]
        self.assertEqual(row['gate'], 'PASS_PREPROVISIONED_NATIVE_KEYCHAIN_GATE')
        self.assertEqual(row['m6']['recoveryResult'], 'PASS_INDEPENDENT_KEYCHAIN_RECOVERY')
        self.assertEqual(row['m6']['businessResult'], 'NOT_EXECUTED'); self.assertFalse(row['m6']['businessAcceptance'])

    def early_fixture(self):
        target, files = self.fixture('m6-keychain-fixture'); raw = files['fixture.json']
        raw.pop('scenario'); raw.pop('mode'); raw.pop('nativeGate')
        raw.update(kind='M6_MAC_PREPROVISIONED_KEYCHAIN_FIXTURE', status='FAIL', nativeFixtureExecuted=False)
        files.pop('environment.json'); files['recovery.json'] = {name: raw[name] for name in ('sourceCommit', 'platformKey', 'runId', 'runAttempt')}
        files['recovery.json'].update(kind='M6_MAC_KEYCHAIN_INDEPENDENT_RECOVERY', status='NOT_REQUIRED',
                                     reason='ENVIRONMENT_NOT_FOUND_BEFORE_LEASE_PREPARATION', leasePreparationEntered=False)
        return target, files

    def test_early_fixture_failure_is_bound_to_itself_without_fabricated_environment(self):
        target, files = self.early_fixture(); summary, directory = self.imported('m6-keychain-fixture', files, target)
        row = summary['artifacts'][0]; self.assertEqual(row['gate'], 'FAIL')
        self.assertEqual(row['environment']['sourceEvidence'], 'fixture.json'); self.assertEqual(row['environment']['sourceSha256'], SOURCES)
        self.assertEqual(row['m6']['recoveryResult'], 'NOT_REQUIRED'); self.assertFalse(row['m6']['businessAcceptance'])
        self.assertFalse((directory / target / 'environment.json').exists())
        self.assertEqual((directory / target / 'fixture.json').read_bytes(), encoded(files['fixture.json']))

    def test_early_fixture_missing_identity_or_source_is_refused(self):
        for field in ('sourceCommit', 'platformKey', 'runId', 'runAttempt', 'sourceSha256'):
            target, files = self.early_fixture(); files['fixture.json'].pop(field)
            with self.subTest(field=field): self.assertNotEqual(self.invoke('m6-keychain-fixture', files, target)[0].returncode, 0)

    def test_fixture_missing_recovery_cannot_remain_pass(self):
        target, files = self.fixture('m6-keychain-fixture'); files.pop('recovery.json')
        summary, _ = self.imported('m6-keychain-fixture', files, target)
        self.assertEqual(summary['artifacts'][0]['gate'], 'INCOMPLETE_MISSING_RECOVERY')

    def test_fixture_missing_native_gate_cannot_remain_pass(self):
        target, files = self.fixture('m6-keychain-fixture'); files['fixture.json'].pop('nativeGate')
        summary, _ = self.imported('m6-keychain-fixture', files, target)
        self.assertEqual(summary['artifacts'][0]['gate'], 'INCOMPLETE_MISSING_NATIVE_GATE')

    def test_fixture_missing_report_cannot_borrow_environment_or_unrelated_gate(self):
        target, files = self.fixture('m6-keychain-fixture'); files.pop('fixture.json')
        files['gate.json'] = {'status': 'PASS', 'kind': 'M6_SAME_JOB_MAC_BASELINE_GATE'}
        summary, _ = self.imported('m6-keychain-fixture', files, target)
        self.assertEqual(summary['artifacts'][0]['gate'], 'INCOMPLETE_MISSING_GATE')

    def test_foreign_recovery_identity_or_environment_hash_is_refused(self):
        for field, value in [('sourceCommit', '0' * 64), ('runId', '124'), ('runAttempt', '2'), ('environmentSha256', '0' * 64)]:
            target, files = self.fixture('m6-keychain-fixture'); files['recovery.json'][field] = value
            with self.subTest(field=field): self.assertNotEqual(self.invoke('m6-keychain-fixture', files, target)[0].returncode, 0)

    def test_wrong_candidate_run_attempt_or_source_snapshot_is_refused(self):
        for phase in ('m6-linux-disabled-preparation', 'm6-installer-semver', 'm6-keychain-compile', 'm6-keychain-fixture'):
            target, original = self.fixture(phase)
            name = {'m6-linux-disabled-preparation': 'preparation.json', 'm6-installer-semver': 'gate.json',
                    'm6-keychain-compile': 'compile.json', 'm6-keychain-fixture': 'fixture.json'}[phase]
            for field, value in [('sourceCommit', '0' * 64), ('runId', '124'), ('runAttempt', '2'), ('sourceSha256', {})]:
                files = copy.deepcopy(original); files[name][field] = value
                with self.subTest(phase=phase, field=field): self.assertNotEqual(self.invoke(phase, files, target)[0].returncode, 0)

    def test_digest_mismatch_and_wrong_platform_are_refused_before_extraction(self):
        phase = 'm6-installer-semver'; target, files = self.fixture(phase)
        result, directory = self.invoke(phase, files, target, {'artifacts': [{'platform': target, 'sha256': '0' * 64}]})
        self.assertNotEqual(result.returncode, 0); self.assertFalse(directory.exists())
        result, directory = self.invoke(phase, files, 'linux-x64')
        self.assertNotEqual(result.returncode, 0); self.assertFalse(directory.exists())

    def test_ambiguous_own_gates_and_unbound_source_paths_are_refused(self):
        phase = 'm6-installer-semver'; target, files = self.fixture(phase)
        files['another/gate.json'] = copy.deepcopy(files['gate.json'])
        self.assertNotEqual(self.invoke(phase, files, target)[0].returncode, 0)
        for source in ({'../outside': 'a' * 64}, {'C:/outside': 'a' * 64}, {'code.mjs': 'not-a-hash'}):
            target, files = self.fixture('m6-keychain-compile'); files['compile.json']['sourceSha256'] = source
            self.assertNotEqual(self.invoke('m6-keychain-compile', files, target)[0].returncode, 0)

    def test_archive_traversal_case_alias_and_symlink_regressions(self):
        phase = 'm6-installer-semver'; target, files = self.fixture(phase)
        symlink = zipfile.ZipInfo('link'); symlink.create_system = 3; symlink.external_attr = (stat.S_IFLNK | 0o777) << 16
        for entry in ('../outside', '/absolute', 'ENVIRONMENT.JSON', symlink):
            with self.subTest(entry=str(entry)):
                result, directory = self.invoke(phase, files, target, extra_entries=[(entry, b'untrusted')])
                self.assertNotEqual(result.returncode, 0); self.assertFalse(directory.exists())

    def test_identical_reimport_is_safe_but_different_extracted_bytes_are_not_overwritten(self):
        phase = 'm6-installer-semver'; target, files = self.fixture(phase)
        self.imported(phase, files, target); self.imported(phase, files, target)
        files['extra.log'] = b'first'; self.imported(phase, files, target)
        files['extra.log'] = b'changed'
        result, directory = self.invoke(phase, files, target)
        self.assertNotEqual(result.returncode, 0); self.assertEqual((directory / target / 'extra.log').read_bytes(), b'first')

    def test_existing_linux_baseline_phase_keeps_its_original_preparation_result(self):
        summary, _ = self.imported('m6-linux-baseline'); row = summary['artifacts'][0]
        self.assertEqual(row['gate'], 'PASS_GENUINE_LINUX_BASELINE_PREPARATION')
        self.assertEqual(row['m6']['compatibilityResult'], 'NOT_EXECUTED')


if __name__ == '__main__': unittest.main(verbosity=2)
