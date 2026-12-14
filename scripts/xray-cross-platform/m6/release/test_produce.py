"""Source/retention rejection tests; optional real downloaded native adapters."""
import argparse
import copy
import hashlib
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

BASE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('tested_release_producer', BASE / 'produce.py')
P = importlib.util.module_from_spec(spec); spec.loader.exec_module(P)
REAL_REPOSITORY = REAL_EVIDENCE = None


class ProducerBoundaries(unittest.TestCase):
    def test_large_source_receipts_keep_exact_bytes_without_expanding_ordinary_report_limit(self):
        with tempfile.TemporaryDirectory(prefix='release-large-source-') as temporary:
            root = Path(temporary).resolve(); source = root / 'preparation.json'
            raw = json.dumps({'kind': 'M6_DECLARED_DISABLED_PACKAGE_PREPARATION', 'inventory': 'x' * (P.A.MAX_JSON + 1)}).encode()
            source.write_bytes(raw)
            producer = P.Producer.__new__(P.Producer); producer.output = root / 'bundle'; producer.output.mkdir(); producer.refs = {}
            with self.assertRaisesRegex(ValueError, 'BOUNDED_JSON_REQUIRED'):
                producer.keep(source, 'ordinary.json')
            ref = producer.keep(source, 'raw/platform-disabled/preparation.json', maximum=P.A.MAX_SOURCE_REPORT)
            self.assertEqual((producer.output / ref['path']).read_bytes(), raw)
            self.assertEqual(P.A.referenced(producer.output, ref, max_bytes=P.A.MAX_SOURCE_REPORT), json.loads(raw))
            with self.assertRaisesRegex(ValueError, 'BOUNDED_JSON_REQUIRED'):
                P.A.referenced(producer.output, ref)
            with self.assertRaisesRegex(ValueError, 'BOUNDED_JSON_REQUIRED'):
                producer.keep(source, ref['path'])
            changed = dict(ref, sha256='0' * 64)
            with self.assertRaisesRegex(ValueError, 'EVIDENCE_BYTES_CHANGED'):
                P.A.referenced(producer.output, changed, max_bytes=P.A.MAX_SOURCE_REPORT)
            source.write_bytes(b' ' * (P.A.MAX_SOURCE_REPORT + 1))
            with self.assertRaisesRegex(ValueError, 'BOUNDED_JSON_REQUIRED'):
                producer.keep(source, 'oversized.json', maximum=P.A.MAX_SOURCE_REPORT)

    def test_git_objects_are_canonical_across_checkout_endings_and_never_follow_head(self):
        for object_format in ('sha1', 'sha256'):
            with self.subTest(object_format=object_format), tempfile.TemporaryDirectory(prefix='release-source-contract-') as temporary:
                repository = Path(temporary)
                def git(*args): return P.C.git(repository, *args)
                git('init', '--object-format=' + object_format)
                git('config', 'user.name', 'Release fixture'); git('config', 'user.email', 'fixture@example.invalid')
                git('config', 'core.autocrlf', 'false')
                (repository / 'apps/desktop').mkdir(parents=True)
                (repository / 'package.json').write_bytes(b'{"packageManager":"yarn@4.5.0"}\n')
                (repository / 'apps/desktop/package.json').write_bytes(b'{"version":"0.4.6"}\n')
                (repository / 'yarn.lock').write_bytes(b'fixture\nlock\n')
                git('add', '.'); git('commit', '-m', 'synthetic canonical source fixture')
                commit = git('rev-parse', 'HEAD').decode().strip(); before = git('for-each-ref')
                manifest, inputs = P.C.source_manifest(repository, commit)
                self.assertEqual(manifest['gitObjectFormat'], object_format)
                self.assertEqual(inputs['yarn.lock'], b'fixture\nlock\n')
                (repository / 'yarn.lock').write_bytes(b'uncommitted checkout differs')
                self.assertEqual(P.C.source_manifest(repository, commit), (manifest, inputs))
                env = {'platformKey': 'win32-x64', 'sourceCommit': commit, 'sourceSha256': {'yarn.lock': hashlib.sha256(b'fixture\r\nlock\r\n').hexdigest()}}
                self.assertEqual(P.C.validate_checkout(env, manifest)['files'][0]['representation'], 'CRLF-checkout')
                with self.assertRaisesRegex(ValueError, 'NATIVE_SOURCE_BYTES_DIFFER'): P.C.validate_checkout({**env, 'platformKey': 'linux-x64'}, manifest)
                with self.assertRaisesRegex(ValueError, 'UNCOMMITTED_NATIVE_SOURCE'): P.C.validate_checkout({**env, 'sourceSha256': {'unknown.py': 'a' * 64}}, manifest)
                self.assertEqual(git('for-each-ref'), before)

    def test_unbounded_symbolic_git_input_is_rejected_before_running_git(self):
        for value in ('HEAD', 'main', '--help', 'a' * 63, 'a' * 40 + ':yarn.lock'):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, 'FULL_SOURCE_OBJECT_REQUIRED'):
                P.C.source_manifest(Path('/unopened'), value)

    def test_copy_retains_exact_bytes_and_rejects_changed_hash_size_or_existing_destination(self):
        with tempfile.TemporaryDirectory(prefix='release-retention-contract-') as temporary:
            root = Path(temporary); source = root / 'tested.exe'; data = b'synthetic tested package bytes\0' * 1000
            source.write_bytes(data); checksum = hashlib.sha256(data).hexdigest(); destination = root / 'retained.exe'
            self.assertEqual(P.stable_copy(source, destination, checksum), checksum)
            self.assertEqual(destination.read_bytes(), data); self.assertEqual(source.read_bytes(), data)
            with self.assertRaises(FileExistsError): P.stable_copy(source, destination, checksum)
            with self.assertRaisesRegex(ValueError, 'UNTESTED_DISTRIBUTION_BYTES'): P.stable_copy(source, root / 'wrong.exe', 'f' * 64)
            with self.assertRaisesRegex(ValueError, 'INPUT_SIZE_INVALID'): P.stable_copy(source, root / 'large.exe', checksum, limit=10)
            self.assertFalse((root / 'large.exe').exists())

    def test_native_job_metadata_binds_attempt_source_workflow_and_exact_job_not_conclusion(self):
        commit = 'a' * 64; env = {'sourceCommit': commit, 'runId': '123', 'runAttempt': '2'}
        run = {'id': 123, 'run_attempt': 2, 'head_sha': commit, 'repository': {'full_name': 'ice-juice/MultiZen_i18n'},
            'path': '.github/workflows/xray-linux-product.yml', 'conclusion': 'failure'}
        job = {'id': 456, 'run_id': 123, 'run_attempt': 2, 'head_sha': commit, 'name': 'M5 UNPACKED + APPIMAGE linux-arm64', 'runner_name': 'owned-hosted-runner'}
        self.assertEqual(P.validate_api(run, job, env, 'linux-arm64')['jobId'], 456)
        reusable = {**run, 'path': '.github/workflows/release.yml', 'referenced_workflows': [
            {'path': 'ice-juice/MultiZen_i18n/.github/workflows/xray-linux-product.yml@main', 'sha': commit}]}
        called_job = {**job, 'name': 'native-linux / ' + job['name']}
        self.assertEqual(P.validate_api(reusable, called_job, env, 'linux-arm64')['invocation']['kind'], 'reusable')
        foreign = copy.deepcopy(reusable); foreign['referenced_workflows'][0]['sha'] = 'f' * 64
        with self.assertRaisesRegex(ValueError, 'EXACT_REUSABLE_WORKFLOW_SOURCE_REQUIRED'): P.validate_api(foreign, called_job, env, 'linux-arm64')
        for part, field, bad in [('run','run_attempt',1),('run','head_sha','b'*64),('run','path','.github/workflows/release.yml'),
            ('job','run_id',124),('job','name','different job linux-arm64'),('job','runner_name','')]:
            first, second = copy.deepcopy(run), copy.deepcopy(job); (first if part == 'run' else second)[field] = bad
            with self.subTest(part=part, field=field), self.assertRaises(ValueError): P.validate_api(first, second, env, 'linux-arm64')

    def test_output_directory_cannot_overwrite_an_existing_native_bundle(self):
        with tempfile.TemporaryDirectory(prefix='release-new-bundle-') as temporary:
            with self.assertRaisesRegex(ValueError, 'NEW_RELEASE_BUNDLE_REQUIRED'):
                P.Producer(temporary, temporary, temporary, 'win32-x64')


class RealNativeArtifacts(unittest.TestCase):
    def test_actual_windows_mac_and_both_mounted_linux_reports_remain_incomplete_without_bytes_and_api_records(self):
        if REAL_REPOSITORY is None or REAL_EVIDENCE is None: self.skipTest('explicit original evidence/Git paths not supplied')
        cases = [('win32-x64', 'm4/product-ci-runs/47142913114', 'm6/roundtrip-ci-runs/47142913114', True),
                 ('darwin-x64', 'm4/product-ci-runs/47142913114', None, False),
                 ('linux-arm64', 'm5/product-ci-runs/47149816497', None, False),
                 ('linux-x64', 'm5/product-ci-runs/47149816497-attempt-2', None, False)]
        with tempfile.TemporaryDirectory(prefix='release-real-native-adapters-') as temporary:
            for target, reports, roundtrip, has_roundtrip in cases:
                with self.subTest(target=target):
                    output = Path(temporary) / target
                    originals = {path: P.A.digest(path) for folder in [REAL_EVIDENCE / reports / target,
                        *([REAL_EVIDENCE / roundtrip / target] if roundtrip else [])] for path in folder.rglob('*.json')}
                    value = P.Producer(REAL_REPOSITORY, REAL_EVIDENCE / reports / target, output, target,
                        roundtrip=REAL_EVIDENCE / roundtrip / target if roundtrip else None).execute()
                    self.assertEqual(value['status'], 'INCOMPLETE_NATIVE_RELEASE_RECEIPT')
                    self.assertEqual(value['artifacts'], [])
                    self.assertFalse(value['publicationAuthorized'])
                    self.assertEqual(value['minimumMacOS']['target'], '13')
                    self.assertIn('native-job-provenance', [row['stage'] for row in value['blockers']])
                    # Historical PASS reports prove their original scope only.
                    # They lack the newly mandatory raw updater/manual evidence;
                    # do not invent a modern PASS or rewrite those old reports.
                    self.assertNotIn('packagedUpdaterValidation', value)
                    self.assertIn('producer', [row['stage'] for row in value['blockers']])
                    self.assertEqual({path: P.A.digest(path) for path in originals}, originals)
                    for source_path, digest in originals.items():
                        if source_path.parent == REAL_EVIDENCE / reports / target and source_path.name in ('environment.json', 'candidate.json', 'toolchain.json'):
                            kept = output / 'raw/product' / source_path.name
                            if kept.exists(): self.assertEqual(P.A.digest(kept), digest)


class CollectionBoundaries(unittest.TestCase):
    def setUp(self):
        fixture_spec = importlib.util.spec_from_file_location('release_collection_fixture', BASE / 'test_aggregate.py')
        fixture_module = importlib.util.module_from_spec(fixture_spec); fixture_spec.loader.exec_module(fixture_module)
        self.fixture = fixture_module.ReleaseEvidence(); self.fixture.setUp()
        assembly_spec = importlib.util.spec_from_file_location('tested_release_collection', BASE / 'assemble.py')
        self.assembly = importlib.util.module_from_spec(assembly_spec); assembly_spec.loader.exec_module(self.assembly)
        self.inputs = {}
        for target in P.A.CONTRACT['targets']:
            receipt = self.fixture.target(target)
            receipt.update(sourceManifest=self.fixture.source, lockfile=self.fixture.lock)
            folder = self.fixture.root / 'native-bundles' / target; folder.mkdir(parents=True)
            seen = set()
            def retain(value):
                if isinstance(value, dict):
                    if 'path' in value and 'sha256' in value:
                        if value['path'] not in seen:
                            P.stable_copy(P.A.referenced(self.fixture.root, value, as_json=False), folder / value['path'], value['sha256'])
                            seen.add(value['path'])
                    else:
                        for item in value.values(): retain(item)
                elif isinstance(value, list):
                    for item in value: retain(item)
            retain(receipt); (folder / 'receipt.json').write_bytes(json.dumps(receipt).encode()); self.inputs[target] = folder

    def tearDown(self): self.fixture.tearDown()

    def test_five_bundles_keep_all_seven_asset_bytes_and_original_reports_through_aggregation(self):
        output = self.fixture.root / 'assembled'; result = self.assembly.assemble(self.inputs, output)
        self.assertTrue(result['fiveTargetCandidateReady'], result)
        self.assertFalse(result['publicationAuthorized']); self.assertFalse(result['minimumOsValidationComplete'])
        manifest = P.read(output / 'candidate.json'); count = 0
        for target, reference in manifest['targets'].items():
            receipt = P.A.referenced(output, reference); original = P.read(self.inputs[target] / 'receipt.json')
            for asset, source in zip(receipt['artifacts'], original['artifacts']):
                self.assertEqual((output / asset['path']).read_bytes(), (self.inputs[target] / source['path']).read_bytes()); count += 1
            for name in P.A.requirement_names(target):
                self.assertEqual((output / receipt['requirements'][name]['rawReport']['path']).read_bytes(),
                    (self.inputs[target] / original['requirements'][name]['rawReport']['path']).read_bytes())
            if target.startswith('darwin-'):
                def compare_keychain_references(actual, expected):
                    if isinstance(expected, dict):
                        if set(expected) == {'path', 'sha256'}:
                            self.assertEqual(actual['sha256'], expected['sha256'])
                            self.assertEqual((output / actual['path']).read_bytes(), (self.inputs[target] / expected['path']).read_bytes())
                        else:
                            self.assertEqual(set(actual), set(expected))
                            for name in expected: compare_keychain_references(actual[name], expected[name])
                    elif isinstance(expected, list):
                        self.assertEqual(len(actual), len(expected))
                        for first, second in zip(actual, expected): compare_keychain_references(first, second)
                    else: self.assertEqual(actual, expected)
                compare_keychain_references(receipt['macKeychain'], original['macKeychain'])
        self.assertEqual(count, 7)

    def test_different_source_or_changed_native_archive_cannot_be_collected_as_a_ready_candidate(self):
        folder = self.inputs['linux-arm64']; receipt = P.read(folder / 'receipt.json')
        receipt['candidate']['sourceCommit'] = 'f' * 64; (folder / 'receipt.json').write_bytes(json.dumps(receipt).encode())
        result = self.assembly.assemble(self.inputs, self.fixture.root / 'mixed-source')
        self.assertFalse(result['fiveTargetCandidateReady']); self.assertIn('SOURCE_TOOLCHAIN_OR_VERSION_MISMATCH', json.dumps(result))
        artifact = folder / receipt['artifacts'][0]['path']; artifact.write_bytes(b'changed after native retention')
        result = self.assembly.assemble(self.inputs, self.fixture.root / 'changed-asset')
        self.assertFalse(result['fiveTargetCandidateReady']); self.assertIn('EVIDENCE_BYTES_CHANGED', json.dumps(result))

    def test_missing_source_manifest_preserves_original_collection_failure(self):
        targets = list(self.inputs)
        for count in (1, len(targets)):
            for target in targets[:count]:
                path = self.inputs[target] / 'receipt.json'; receipt = P.read(path)
                receipt.pop('sourceManifest', None); path.write_bytes(json.dumps(receipt).encode())
            result = self.assembly.assemble(self.inputs, self.fixture.root / ('missing-source-' + str(count)))
            self.assertFalse(result['fiveTargetCandidateReady'])
            self.assertEqual(len(result['collectionFailures']), count)
            self.assertTrue(all(row['reason'] == "'sourceManifest'" for row in result['collectionFailures']))
            self.assertTrue((self.fixture.root / ('missing-source-' + str(count)) / 'aggregate.json').is_file())

    def producer_fixture(self, large_manifest=False):
        """Real local Git source objects and the complete reusable native graph."""
        repository = self.fixture.root / 'producer-repository'; repository.mkdir()
        def git(*arguments): return P.C.git(repository, *arguments)
        git('init', '--object-format=sha256')
        git('config', 'user.name', 'Synthetic native fixture'); git('config', 'user.email', 'fixture@example.invalid')
        git('config', 'core.autocrlf', 'false')
        names = {*self.fixture.read(self.fixture.source)['files'], 'package.json'}
        for name in names:
            destination = repository / name; destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(BASE.parents[3] / name, destination)
        (repository / 'package.json').write_bytes(b'{"packageManager":"yarn@4.5.0"}\n')
        (repository / 'apps/desktop/package.json').write_bytes(b'{"name":"@multizen/desktop","version":"0.4.7"}\n')
        git('add', '.')
        if large_manifest:
            # Real Git blobs/tree entries exercise the full producer graph without
            # creating thousands of unrelated worktree files for the fixture.
            blob = subprocess.check_output(['git', '-C', str(repository), 'hash-object', '-w', '--stdin'],
                input=b'Synthetic retained source\n', timeout=60).decode().strip()
            rows = ''.join(f'100644 {blob}\tretained/evidence/{index}/' + 'x' * 80 + '.json\0' for index in range(23318))
            subprocess.run(['git', '-C', str(repository), 'update-index', '-z', '--index-info'],
                input=rows.encode(), check=True, timeout=60, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        git('commit', '-m', 'Independent synthetic release source')
        commit = git('rev-parse', 'HEAD').decode().strip()
        manifest, inputs = P.C.source_manifest(repository, commit)
        fixture = type(self.fixture)(); fixture.source_override = manifest; fixture.lock_override = inputs['yarn.lock']
        fixture.setUp(); self.addCleanup(fixture.tearDown)
        receipt = fixture.target(); root = fixture.root
        reports = root / 'producer-input'; reports.mkdir()
        def retain(reference, name, base=reports):
            source = P.A.referenced(root, reference, as_json=False)
            P.stable_copy(source, base / name, reference['sha256'])
        for key, name in [('environmentEvidence','environment.json'), ('candidateEvidence','candidate.json'), ('toolchainEvidence','toolchain.json')]:
            retain(receipt[key], name)
        runtime = receipt['requirements']['runtime']
        for reference, name in [(receipt['requirements']['product']['rawReport'], 'gate.json'), (runtime['startupReport'], 'product-smoke.json'),
            (runtime['matrices']['ordinary'], 'product/product.json'), (runtime['matrices']['shared'], 'shared/shared.json'),
            (receipt['requirements']['installation']['rawReport'], 'windows-installation/evidence.json'),
            (receipt['packagedUpdater']['packageEntryReport'], 'package/entry-receipt.json'),
            (receipt['distributionTrust']['packageEvidence'], 'package/package-receipt.json'),
            (receipt['packagedUpdater']['configurationFile'], 'package/app-update.yml'),
            (receipt['packagedUpdater']['inspectionReport'], 'package/updater-config.json')]:
            retain(reference, name)
        roundtrip, disabled, installer = (root / name for name in ('rt-input', 'd-input', 'installer-input'))
        for key, folder, raw_name in [('data-roundtrip',roundtrip,'roundtrip.json'), ('platform-disabled',disabled,'runtime.json')]:
            proof = receipt['requirements'][key]
            retain(proof['rawReport'], raw_name, folder); retain(proof['gateReport'], 'gate.json', folder)
            if key == 'platform-disabled': retain(proof['preparationReport'], 'preparation.json', folder)
        proof = receipt['requirements']['installer-semver']
        for field, name in {'gateReport':'gate.json', 'rawReport':'runtime.json', 'preparationReport':'preparation.json',
            'environmentReport':'environment.json', 'finalSessionReport':'final-session.json', 'admissionReport':'admission.json',
            'baselineBuildReport':'a-source-build.json'}.items(): retain(proof[field], name, installer)
        for role, name in [('A','a-input.json'), ('B','b-immutable-input.json')]: retain(proof['inputs'][role], name, installer)
        for role, name in [('A','a-source'), ('B','b-source'), ('oldBefore','old-a-before'), ('oldAfter','old-a-after')]:
            retain(proof['inventories'][role], name + '-inventory.json', installer)
        for stage, reference in proof['ciphertextReports'].items(): retain(reference, stage + '-ciphertext.json', installer)
        retain(proof['originalBaselineBuildReport'], 'scripts/xray-cross-platform/m6/compatibility/evidence/windows-baseline/baseline-build.json', repository)
        candidate = fixture.read(receipt['candidateEvidence'])
        retain(proof['builderConfigurationFile'], candidate['nsisInstaller']['config'], repository)
        return fixture, repository, reports, roundtrip, disabled, installer, receipt

    def test_producer_revalidates_full_manual_cycle_before_retaining_exact_normal_nsis(self):
        fixture, repository, reports, roundtrip, disabled, installer, receipt = self.producer_fixture(large_manifest=True)
        output = fixture.root / 'produced-complete'
        result = P.Producer(repository, reports, output, 'win32-x64',
            {'nsis': fixture.root / receipt['artifacts'][0]['path']}, fixture.root / receipt['runEvidence']['path'],
            fixture.root / receipt['jobEvidence']['path'], roundtrip, disabled, installer_roundtrip=installer).execute()
        self.assertEqual(result['status'], 'PASS_NATIVE_RELEASE_RECEIPT', result['blockers'])
        self.assertGreater((output / result['sourceManifest']['path']).stat().st_size, P.A.MAX_JSON)
        self.assertEqual(len(result['artifacts']), 1)
        self.assertEqual((output / result['artifacts'][0]['path']).read_bytes(), (fixture.root / receipt['artifacts'][0]['path']).read_bytes())
        self.assertTrue(all(result['requirements'][name]['status'] == 'PASS' for name in P.A.requirement_names('win32-x64')))
        self.assertEqual(result['requirements']['installer-semver']['preRetentionValidation']['status'], 'PASS_WINDOWS_MANUAL_NSIS_RAW_EVIDENCE')
        self.assertFalse(result['packagedUpdaterValidation']['automaticUpdateValidationComplete'])

    def test_missing_updater_or_unrestored_manual_installer_never_copies_the_nsis(self):
        fixture, repository, reports, roundtrip, disabled, installer, receipt = self.producer_fixture()
        artifact = fixture.root / receipt['artifacts'][0]['path']; original_sha = P.A.digest(artifact)
        for mode in ('updater-missing', 'installer-missing', 'ciphertext-missing', 'B-not-restored', 'disabled-missing'):
            with self.subTest(mode=mode):
                copied_reports, copied_installer = fixture.root / (mode + '-reports'), fixture.root / (mode + '-installer')
                shutil.copytree(reports, copied_reports); shutil.copytree(installer, copied_installer)
                if mode == 'updater-missing': (copied_reports / 'package/app-update.yml').unlink()
                if mode == 'ciphertext-missing': (copied_installer / 'B-restored-ciphertext.json').unlink()
                if mode == 'B-not-restored':
                    raw = P.read(copied_installer / 'runtime.json'); raw['installationFinal']['originalBRestored'] = False
                    (copied_installer / 'runtime.json').write_bytes(json.dumps(raw).encode())
                    gate = P.read(copied_installer / 'gate.json'); checksum = P.A.digest(copied_installer / 'runtime.json')
                    gate['runtimeSha256'] = checksum; gate['runtime']['sha256'] = checksum
                    (copied_installer / 'gate.json').write_bytes(json.dumps(gate).encode())
                output = fixture.root / ('produced-' + mode)
                result = P.Producer(repository, copied_reports, output, 'win32-x64', {'nsis': artifact},
                    fixture.root / receipt['runEvidence']['path'], fixture.root / receipt['jobEvidence']['path'],
                    roundtrip, disabled if mode != 'disabled-missing' else None,
                    installer_roundtrip=copied_installer if mode != 'installer-missing' else None).execute()
                self.assertEqual(result['status'], 'INCOMPLETE_NATIVE_RELEASE_RECEIPT')
                self.assertEqual(result['artifacts'], [], result['blockers'])
                self.assertFalse(list(output.rglob('*.exe')))
                self.assertEqual(P.A.digest(artifact), original_sha)
                if mode != 'updater-missing':
                    self.assertIn('installer-before-retention', [row['stage'] for row in result['blockers']])
                if mode == 'B-not-restored': self.assertIn('INDEPENDENT_FINAL_INSTALLED_B_CHECK_REQUIRED', json.dumps(result['blockers']))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument('--source-repository', type=Path); parser.add_argument('--evidence-root', type=Path)
    args, remaining = parser.parse_known_args(); REAL_REPOSITORY, REAL_EVIDENCE = args.source_repository, args.evidence_root
    unittest.main(argv=['test_produce.py', *remaining], verbosity=2)
