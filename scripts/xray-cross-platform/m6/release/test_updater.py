"""Tiny synthetic evidence tests. No native qualification, network or Git writes."""
import copy
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('tested_packaged_updater', HERE / 'updater.py')
U = importlib.util.module_from_spec(spec)
spec.loader.exec_module(U)


def sha(raw):
    return hashlib.sha256(raw if isinstance(raw, bytes) else raw.encode()).hexdigest()


class Fixture:
    """Fixture provenance is synthetic; only the adapter source hashes are real."""
    def __init__(self, root, target='win32-x64', source_names=(), mutate=None, *, context=None,
                 source=None, source_map=None, subject=None, prefix='', version='0.4.7'):
        self.root, self.values, self.mutate, self.prefix = Path(root), {}, mutate, prefix
        self.context = context or {'sourceCommit': 'a' * 64, 'platformKey': target, 'runId': '12345', 'runAttempt': '2'}
        self.source_map = source_map or {name: sha(name) for name in (*source_names, U.CHECKER, 'apps/desktop/package.json', 'yarn.lock')}
        files = {**self.source_map, **{'scripts/xray-cross-platform/m6/release/' + name: U.digest(HERE / name)
                                     for name in ('canonical.py', 'updater.py', 'installer.py')}}
        self.source = source or {'sourceCommit': self.context['sourceCommit'], 'files': files, 'windowsCrlfSha256': {}}
        source_ref = self.put('source.json', self.source)
        subject = subject or {name: sha(name) for name in U.FINGERPRINT_FIELDS}
        self.candidate = {**subject, 'sourceCommit': self.context['sourceCommit'], 'platformKey': target}
        self.configuration = {'provider': 'github', 'owner': 'ice-juice', 'repo': 'MultiZen_i18n',
                              'updaterCacheDirName': '@multizendesktop-updater', 'releaseType': 'draft'}
        yaml = b'provider: github\nowner: ice-juice\nrepo: MultiZen_i18n\nupdaterCacheDirName: \'@multizendesktop-updater\'\nreleaseType: draft\n'
        config_ref = self.put('app-update.yml', yaml)
        self.inspection = {'status': 'PASS_PACKAGED_UPDATER_CONFIGURATION', 'sha256': sha(yaml), 'bytes': len(yaml),
                           'configuration': self.configuration, 'automaticUpdateExecuted': False}
        inspection_ref = self.put('updater-inspection.json', self.inspection)
        self.candidate['updaterConfigSha256'] = sha(yaml)
        self.product_gate = {**self.context, 'status': U.PRODUCT_STATUS[target], 'checks': [{'name': 'synthetic product', 'passed': True}]}
        product_ref = self.put('product-gate.json', self.product_gate)
        self.proof = {'configurationFile': config_ref, 'inspectionReport': inspection_ref, 'productGateReport': product_ref,
                      'packageEntryReport': self.put('entry.json', {'status': 'PASS_PACKAGE_ENTRY', 'target': target, 'publish': 'never'})}
        self.receipt = {'platformKey': target, 'run': {'id': self.context['runId'], 'attempt': self.context['runAttempt']},
                        'candidate': {'sourceCommit': self.context['sourceCommit'], 'version': version,
                                      'toolchain': {'electronBuilder': '25.1.8'}, 'canonicalSourceManifestSha256': source_ref['sha256']},
                        'subject': subject, 'sourceManifest': source_ref, 'candidateEvidence': self.put('candidate.json', self.candidate),
                        'environmentEvidence': self.put('environment.json', {**self.context, 'status': 'PASS_NATIVE_IDENTITY', 'sourceSha256': self.source_map}),
                        'distributionTrust': {'packageEvidence': self.put('package.json', {**self.context, 'status': 'VERIFIED_PACKAGE_RESOURCES'})},
                        'packagedUpdater': self.proof}

    def put(self, name, value):
        if self.mutate:
            self.mutate(name, value)
        raw = value if isinstance(value, bytes) else (json.dumps(value, sort_keys=True, ensure_ascii=False) + '\n').encode()
        relative = str(Path(self.prefix, name).as_posix())
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)
        self.values[name] = copy.deepcopy(value)
        return {'path': relative, 'sha256': sha(raw)}

    def validate(self):
        return U.validate(self.root, self.proof, self.receipt, self.source)


class UpdaterTests(unittest.TestCase):
    def test_complete_source_manifest_passes_the_real_binding_without_widening_runtime_reports(self):
        with tempfile.TemporaryDirectory() as root:
            f = Fixture(root)
            f.source['files'].update({f'retained/evidence/{i}/' + 'x' * 80 + '.json': sha(str(i)) for i in range(23318)})
            reference = f.put('source.json', f.source)
            f.receipt['sourceManifest'] = reference
            f.receipt['candidate']['canonicalSourceManifestSha256'] = reference['sha256']
            self.assertGreater((Path(root) / 'source.json').stat().st_size, U.MAX_JSON)
            with self.assertRaisesRegex(ValueError, 'RAW_REFERENCE_SIZE_LIMIT:source.json'):
                U.referenced(root, reference)
            self.assertEqual(f.validate()['status'], 'PASS_PACKAGED_UPDATER_CONFIGURATION')
            f.receipt['environmentEvidence'] = reference
            with self.assertRaisesRegex(ValueError, 'RAW_REFERENCE_SIZE_LIMIT:source.json'):
                f.validate()
            with (Path(root) / 'source.json').open('ab') as stream: stream.write(b' ')
            with self.assertRaisesRegex(ValueError, 'RAW_REFERENCE_BYTES_CHANGED'):
                U.referenced(root, reference, limit=U.MAX_SOURCE_MANIFEST)
            (Path(root) / 'source.json').write_bytes(b' ' * (U.MAX_SOURCE_MANIFEST + 1))
            with self.assertRaisesRegex(ValueError, 'RAW_REFERENCE_SIZE_LIMIT:source.json'):
                U.referenced(root, reference, limit=U.MAX_SOURCE_MANIFEST)

    def test_all_targets_only_qualify_packaged_configuration(self):
        for target in U.PRODUCT_STATUS:
            with self.subTest(target=target), tempfile.TemporaryDirectory() as root:
                f = Fixture(root, target)
                result = f.validate()
                self.assertEqual(result['status'], 'PASS_PACKAGED_UPDATER_CONFIGURATION')
                for key in ('automaticUpdateExecuted', 'automaticUpdateValidationComplete', 'installerSemverValidationComplete', 'publicationAuthorized'):
                    self.assertIs(result[key], False)

    def test_raw_yaml_must_agree_with_native_inspection(self):
        with tempfile.TemporaryDirectory() as root:
            f = Fixture(root)
            report = f.inspection
            report['configuration'] = {**report['configuration'], 'channel': 'latest'}
            f.proof['inspectionReport'] = f.put('updater-inspection.json', report)
            with self.assertRaisesRegex(ValueError, 'RAW_PARSE_DIFFERS'):
                f.validate()

    def test_raw_bytes_cannot_change_under_an_existing_reference(self):
        with tempfile.TemporaryDirectory() as root:
            f = Fixture(root)
            (Path(root) / 'app-update.yml').write_bytes(b'provider: evil\n')
            with self.assertRaisesRegex(ValueError, 'BYTES_CHANGED'):
                f.validate()

    def test_wrong_repository_publisher_cache_and_automatic_claim_are_rejected(self):
        for key, value in [('provider', 'generic'), ('owner', 'other'), ('repo', 'other'), ('updaterCacheDirName', 'other'),
                           ('publisherName', 'unsigned fixture'), ('token', 'not-a-real-token'), ('channel', 'beta'), ('releaseType', 'prerelease')]:
            with self.subTest(key=key), tempfile.TemporaryDirectory() as root:
                f = Fixture(root)
                f.inspection['configuration'][key] = value
                f.proof['inspectionReport'] = f.put('updater-inspection.json', f.inspection)
                with self.assertRaises(ValueError):
                    f.validate()
        with tempfile.TemporaryDirectory() as root:
            f = Fixture(root)
            f.inspection['automaticUpdateExecuted'] = True
            f.proof['inspectionReport'] = f.put('updater-inspection.json', f.inspection)
            with self.assertRaisesRegex(ValueError, 'INSPECTION_NOT_ACCEPTED'):
                f.validate()

    def test_yaml_duplicate_alias_tag_complex_and_oversize_inputs_are_rejected(self):
        suffixes = [b'provider: github\n', b'extra: *anchor\n', b'extra: !!str github\n', b'extra: [github]\n', b'  extra: nested\n']
        with tempfile.TemporaryDirectory() as root:
            f = Fixture(root)
            valid = (Path(root) / 'app-update.yml').read_bytes()
            self.assertEqual(U.parse_configuration(valid), f.configuration)
            for raw in [*(valid + suffix for suffix in suffixes), b'x' * 32769]:
                with self.subTest(raw=raw[-40:]), self.assertRaises(ValueError):
                    U.parse_configuration(raw)

    def test_changed_native_context_source_fingerprint_and_entry_are_rejected(self):
        changes = [('environment.json', 'runId', '7'), ('candidate.json', 'appAsarSha256', 'f' * 64),
                   ('entry.json', 'publish', 'always'), ('product-gate.json', 'status', 'FAIL'), ('package.json', 'sourceCommit', 'b' * 64)]
        for filename, key, value in changes:
            with self.subTest(file=filename), tempfile.TemporaryDirectory() as root:
                f = Fixture(root, mutate=lambda name, data: data.update({key: value}) if name == filename else None)
                with self.assertRaises(ValueError):
                    f.validate()
        with tempfile.TemporaryDirectory() as root:
            f = Fixture(root)
            f.source['files']['scripts/xray-cross-platform/m6/release/updater.py'] = 'f' * 64
            f.receipt['sourceManifest'] = f.put('source.json', f.source)
            f.receipt['candidate']['canonicalSourceManifestSha256'] = f.receipt['sourceManifest']['sha256']
            with self.assertRaisesRegex(ValueError, 'NATIVE_SOURCE_BYTES_DIFFER'):
                f.validate()
            f.receipt['subject']['updaterConfigSha256'] = f.candidate['updaterConfigSha256']
            with self.assertRaisesRegex(ValueError, 'SIX_FIELD'):
                f.validate()

    def test_raw_reference_rejects_escape_duplicate_json_and_hardlinks(self):
        with tempfile.TemporaryDirectory() as root:
            f = Fixture(root)
            for name in ('../outside', 'C:/outside', '/outside', 'a\\b', './source.json'):
                with self.subTest(name=name), self.assertRaises(ValueError):
                    U.referenced(root, {'path': name, 'sha256': 'a' * 64})
            reference = f.put('duplicate.json', b'{"status": "PASS", "status": "FAIL"}')
            with self.assertRaisesRegex(ValueError, 'DUPLICATE_JSON'):
                U.referenced(root, reference)
            link = Path(root) / 'hardlink.json'
            link.hardlink_to(Path(root) / 'source.json')
            with self.assertRaisesRegex(ValueError, 'REGULAR_FILE'):
                U.referenced(root, f.receipt['sourceManifest'])


if __name__ == '__main__':
    unittest.main()
