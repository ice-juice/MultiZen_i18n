"""Existing synthetic release fixture, tiny tool inputs and fake HTTP only."""
import base64
import copy
import gzip
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import urllib.error
import zipfile
import zlib
from contextlib import redirect_stdout

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import metadata as M
import publish as P
import transport as T

_spec = importlib.util.spec_from_file_location('existing_release_test_fixture', HERE.parent / 'release/test_aggregate.py')
F = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(F)


def blockmap(data):
    return {'version': '2', 'files': [{'name': 'file', 'offset': 0, 'sizes': [len(data)],
        'checksums': [base64.b64encode(hashlib.blake2b(data, digest_size=18).digest()).decode()]}]}


def appimage(data):
    compressor = zlib.compressobj(wbits=-15)
    raw = compressor.compress(M.canonical(blockmap(data))) + compressor.flush()
    return data + raw + struct.pack('>I', len(raw))


def fake_map(source, destination, node):
    measured = M.hashes(source); raw = gzip.compress(M.canonical(blockmap(source.read_bytes())), mtime=0)
    destination.write_bytes(raw)
    return {'tool': 'app-builder-bin', 'version': '5.0.0-alpha.10', 'builderSha256': 'b' * 64,
        'sourceSha256': measured['sha256'], 'sourceSha512': measured['sha512'], 'sourceBytes': measured['bytes'],
        'sha256': hashlib.sha256(raw).hexdigest(), 'bytes': len(raw)}


class Fixture(unittest.TestCase):
    def setUp(self):
        self.fixture = F.ReleaseEvidence(); self.fixture.run_id_override = '5000'
        self.fixture.setUp(); self.addCleanup(self.fixture.tearDown)
        self.root = self.fixture.root; self.manifest = self.fixture.manifest; self.date = '2026-12-04T00:00:00+00:00'

    def derived(self):
        for target in ('linux-x64', 'linux-arm64'):
            value = self.fixture.target(target); row = value['artifacts'][0]; path = self.root / row['path']
            path.write_bytes(appimage(path.read_bytes())); row.update(sha256=M.A.digest(path), bytes=path.stat().st_size)
            self.fixture.save_target(value)
        assets = M.derive(self.root, self.manifest, self.date, make_map=fake_map)
        return {'tag': 'v0.4.7', 'version': '0.4.7', 'sourceCommit': 'a' * 64, 'assets': assets}


class MetadataTests(Fixture):
    def test_four_channels_seven_payloads_three_maps_and_both_mac_architectures(self):
        plan = self.derived(); rows = plan['assets']
        self.assertEqual(len(rows), 14)
        self.assertEqual(sum(row['kind'] == 'payload' for row in rows), 7)
        self.assertEqual(sum(row['kind'] == 'blockmap' for row in rows), 3)
        M.verify_derived(self.root, rows, self.manifest['candidate']['version'], self.date)
        mac = M.read(self.root / 'publish/latest-mac.yml')
        self.assertEqual([row['url'] for row in mac['files'][:2]], ['MultiZen-mac-x64.zip', 'MultiZen-mac-arm64.zip'])
        self.assertEqual(len(mac['files']), 4)
        for name in ('latest-linux.yml', 'latest-linux-arm64.yml'):
            self.assertGreater(M.read(self.root / 'publish' / name)['files'][0]['blockMapSize'], 0)

    def test_external_map_chunk_forgery_fails_even_when_all_wrapper_hashes_are_rewritten(self):
        rows = self.derived()['assets']; row = next(item for item in rows if item['kind'] == 'blockmap')
        path = self.root / row['path']; value = json.loads(gzip.decompress(path.read_bytes()))
        value['files'][0]['checksums'][0] = base64.b64encode(b'X' * 18).decode()
        path.write_bytes(gzip.compress(M.canonical(value), mtime=0)); row.update(M.hashes(path))
        row['derivation'].update(sha256=row['sha256'], bytes=row['bytes'])
        with self.assertRaisesRegex(ValueError, 'CHUNK_DOES_NOT_MATCH'):
            M.verify_derived(self.root, rows, self.manifest['candidate']['version'], self.date)

    def test_channel_wrong_digest_cannot_be_approved_by_rehashing_the_yaml(self):
        rows = self.derived()['assets']; row = next(item for item in rows if item['name'] == 'latest.yml')
        path = self.root / row['path']; value = M.read(path); value['files'][0]['sha512'] = 'wrong'
        path.write_bytes(M.canonical(value)); row.update(M.hashes(path))
        with self.assertRaisesRegex(ValueError, 'CHANNEL_BYTES_DO_NOT_DESCRIBE'):
            M.verify_derived(self.root, rows, self.manifest['candidate']['version'], self.date)

    def test_public_payload_cannot_hide_from_receipt_checks_by_changing_kind_or_arch(self):
        rows = self.derived()['assets']; row = next(item for item in rows if item['kind'] == 'payload')
        row['kind'] = 'unchecked'
        with self.assertRaisesRegex(ValueError, 'PUBLIC_ASSET_ROLE_CHANGED'):
            M.verify_derived(self.root, rows, self.manifest['candidate']['version'], self.date)
        row['kind'] = 'payload'; row['target'] = 'other-arch'
        with self.assertRaisesRegex(ValueError, 'PUBLIC_PAYLOAD_TARGET_ROLE_CHANGED'):
            M.verify_derived(self.root, rows, self.manifest['candidate']['version'], self.date)

    def test_appimage_missing_truncated_wrong_checksum_and_wrong_trailer_fail(self):
        path = self.root / 'embedded.AppImage'
        for data in (b'bad', b'data' + struct.pack('>I', 1000), appimage(b'body')[:-1], b'xxxx' + appimage(b'body')[4:]):
            path.write_bytes(data)
            with self.assertRaises((ValueError, zlib.error, json.JSONDecodeError)): M.embedded_map(path)

    def test_source_mutation_during_derivation_fails(self):
        for target in ('linux-x64', 'linux-arm64'):
            value = self.fixture.target(target); row = value['artifacts'][0]; path = self.root / row['path']
            path.write_bytes(appimage(path.read_bytes())); row.update(sha256=M.A.digest(path), bytes=path.stat().st_size); self.fixture.save_target(value)
        def corrupt(source, destination, node):
            result = fake_map(source, destination, node); source.write_bytes(source.read_bytes() + b'changed'); return result
        with self.assertRaisesRegex(ValueError, 'DERIVATION_CHANGED_ACCEPTED_PAYLOAD'):
            M.derive(self.root, self.manifest, self.date, make_map=corrupt)


class GateTests(Fixture):
    def test_existing_five_target_fixture_pass_never_grants_publication_or_minimum_os(self):
        scope = self.fixture.report(); self.assertTrue(scope['fiveTargetCandidateReady'])
        P.require_scope(scope, 'plan')
        with self.assertRaisesRegex(ValueError, 'EXPLICIT_DRAFT_AUTHORIZATION'): P.require_scope(scope, 'draft')
        P.require_scope(scope, 'draft', authorize_draft=True)
        self.assertFalse(scope['publicationAuthorized'])
        with self.assertRaisesRegex(ValueError, 'PROMOTION_BLOCKED'): P.require_scope(scope, 'promote', authorize_publish=True)
        self.assertEqual(P.promotion_blockers(scope), ['MINIMUM_OS_NOT_VALIDATED_INCLUDING_MACOS_13', 'INSTALLER_SEMVER_UPGRADE_NOT_VALIDATED'])

    def test_missing_native_gate_blocks_even_an_explicitly_authorized_draft(self):
        receipt = self.fixture.target(); raw = receipt['requirements']['platform-disabled']['rawReport']; value = self.fixture.read(raw)
        value['result'] = 'FAIL'; self.fixture.rewrite(raw, value); self.fixture.save_target(receipt)
        with self.assertRaisesRegex(ValueError, 'ALL_MANDATORY_GATES'):
            P.require_scope(self.fixture.report(), 'draft', authorize_draft=True)

    def test_exact_stable_version_binding_no_prerelease_guess_or_tag_creation(self):
        P.stable_tag('v0.4.6', '0.4.6')
        for tag, version in [('v0.4.7', '0.4.6'), ('v0.4.6-rc.1', '0.4.6-rc.1'), ('main', '0.4.6'), ('v01.2.3', '01.2.3')]:
            with self.assertRaises(ValueError): P.stable_tag(tag, version)

    def test_real_annotated_local_tag_committed_sources_date_and_existing_changelog_script(self):
        with tempfile.TemporaryDirectory(prefix='multizen-publisher-source-') as directory:
            repository = Path(directory); publisher = repository / 'scripts/xray-cross-platform/m6/publish'
            names = ['scripts/xray-cross-platform/m6/publish/' + file.name for file in HERE.iterdir()
                     if file.suffix in ('.py', '.mjs') and not file.name.startswith('test_')]
            names += ['scripts/xray-cross-platform/m6/release/' + name for name in ('aggregate.py', 'canonical.py', 'contract.json')]
            names += ['scripts/xray-cross-platform/m6/intake-native-artifacts.py', 'yarn.lock', 'package.json', 'apps/desktop/package.json',
                      'scripts/release-notes.sh', '.github/workflows/release.yml', '.github/workflows/xray-product.yml', '.github/workflows/xray-linux-product.yml']
            for name in names:
                target = repository / name; target.parent.mkdir(parents=True, exist_ok=True); data = (HERE.parents[3] / name).read_bytes()
                # The publisher runs on Ubuntu and executes the Git LF shell source.
                target.write_bytes(data.replace(b'\r\n', b'\n') if name.endswith('.sh') else data)
            package = repository / 'apps/desktop/package.json'; value = M.read(package); value['version'] = '0.4.7'; package.write_bytes(M.canonical(value))
            env = {key: value for key, value in os.environ.items() if not key.upper().startswith('GIT_')}
            env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='NUL' if os.name == 'nt' else '/dev/null',
                GIT_AUTHOR_NAME='Publisher fixture', GIT_AUTHOR_EMAIL='fixture@example.invalid',
                GIT_COMMITTER_NAME='Publisher fixture', GIT_COMMITTER_EMAIL='fixture@example.invalid')
            def git(*args):
                return subprocess.run(['git', '-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false',
                    '-c', 'core.hooksPath=' + str(repository / 'no-hooks'), *args], cwd=repository, env=env,
                    capture_output=True, check=True, timeout=20).stdout.decode().strip()
            git('init', '--quiet', '--object-format=sha256'); git('add', '--all'); git('commit', '--quiet', '-m', 'feat: publication source fixture')
            git('tag', '-a', 'v0.4.7', '-m', 'fixture'); commit = git('rev-parse', 'HEAD')
            with patch.object(P, 'HERE', publisher):
                try: result = P.local_identity(repository, 'v0.4.7', commit)
                except subprocess.CalledProcessError as error: self.fail(error.stderr.decode(errors='replace')[:2000])
                self.assertEqual(result['sourceCommit'], commit); self.assertEqual(result['version'], '0.4.7')
                self.assertIn('publication source fixture', result['releaseNotes'])
                source = publisher / 'metadata.py'; original = source.read_bytes(); source.write_bytes(original + b'\n# uncommitted\n')
                with self.assertRaisesRegex(ValueError, 'PUBLISHER_NOT_EXACT_COMMITTED_SOURCE'):
                    P.local_identity(repository, 'v0.4.7', commit)
                source.write_bytes(original); value['version'] = '0.4.8'; package.write_bytes(M.canonical(value))
                with self.assertRaisesRegex(ValueError, 'LOCAL_PACKAGE_VERSION_SOURCE_CHANGED'):
                    P.local_identity(repository, 'v0.4.7', commit)


class IntakeBindingTests(Fixture):
    def assembled(self):
        # The fixture builds every original report for this caller before hashing.
        # Preserve the original config, sealed audit and native report bytes.
        run_id = 5000
        for target in M.A.CONTRACT['targets']:
            self.assertEqual(self.fixture.target(target)['run']['id'], str(run_id))
        intake = self.root / 'intake'; intake.mkdir(); (intake / 'api').mkdir(); (intake / 'targets').mkdir()
        records = []; saved = {}; inputs = {}
        for index, target in enumerate(M.A.CONTRACT['targets']):
            native = {**self.fixture.target(target), 'sourceManifest': self.fixture.source, 'lockfile': self.fixture.lock}
            raw = M.canonical(native); files = {}
            def collect(value):
                if isinstance(value, list):
                    for item in value: collect(item)
                elif isinstance(value, dict):
                    if 'path' in value and 'sha256' in value: files[value['path']] = (self.root / value['path']).read_bytes()
                    else:
                        for item in value.values(): collect(item)
            collect(native); archive = intake / (target + '.zip')
            with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED) as bundle:
                bundle.writestr('receipt.json', raw)
                for name, data in files.items(): bundle.writestr(name, data)
            name = f'xray-native-release-{target}-1'; sha = M.A.digest(archive); artifact_id = 8000 + index
            record = {'id': artifact_id, 'name': name, 'expired': False, 'size_in_bytes': archive.stat().st_size,
                'digest': 'sha256:' + sha, 'workflow_run': {'id': run_id, 'head_sha': self.manifest['candidate']['sourceCommit']}}
            records.append(record); directory = intake / 'targets' / target
            extracted = P.I.extract_verified(archive, directory, sha); inputs[target] = directory
            saved[target] = {'artifactId': artifact_id, 'name': name, 'apiDigest': record['digest'], 'bundle': 'targets/' + target, **extracted}
        (intake / 'api/artifacts-page-1.json').write_bytes(M.canonical({'total_count': 5, 'artifacts': records}))
        (intake / 'intake.json').write_bytes(M.canonical({'kind': 'XRAY_AUTHENTICATED_NATIVE_ARTIFACT_INTAKE', 'status': 'PASS_AUTHENTICATED_ARTIFACT_INTAKE',
            'sourceCommit': self.manifest['candidate']['sourceCommit'], 'runId': run_id, 'runAttempt': 1, 'targets': saved}))
        spec = importlib.util.spec_from_file_location('existing_release_assemble', HERE.parent / 'release/assemble.py')
        assembler = importlib.util.module_from_spec(spec); spec.loader.exec_module(assembler)
        assembled = self.root / 'assembled'; result = assembler.assemble(inputs, assembled)
        self.assertTrue(result['fiveTargetCandidateReady'], [(row['platformKey'], row.get('reason', row.get('blockedRequirements'))) for row in result['platforms']])
        manifest = M.read(assembled / 'candidate.json')
        return assembled, manifest, intake, {'GITHUB_RUN_ID': str(run_id), 'GITHUB_RUN_ATTEMPT': '1'}, records

    def test_existing_intake_and_assembly_bind_raw_archived_receipts_and_live_five_artifacts(self):
        root, manifest, intake, env, records = self.assembled()
        class Client:
            def __init__(self): self.calls = []
            def request(self, method, path):
                self.calls.append((method, path)); return next(row for row in records if path.endswith('/' + str(row['id'])))
        client = Client(); result = P.intake_binding(root, manifest, intake, env, client)
        self.assertEqual(len(result['targets']), 5); self.assertEqual(len(client.calls), 5)
        self.assertTrue(all(method == 'GET' for method, path in client.calls))

    def test_rehashed_wrapper_cannot_replace_original_authenticated_native_receipt(self):
        root, manifest, intake, env, records = self.assembled(); ref = manifest['targets']['win32-x64']
        value = M.A.referenced(root, ref); value['subject']['coreSha256'] = 'f' * 64
        path = root / ref['path']; path.write_bytes(M.canonical(value)); ref['sha256'] = M.A.digest(path)
        with self.assertRaisesRegex(ValueError, 'WRAPPER_CHANGED_NATIVE_RECEIPT'):
            P.intake_binding(root, manifest, intake, env)

    def test_current_attempt_missing_or_changed_archive_is_not_silently_reused(self):
        root, manifest, intake, env, records = self.assembled()
        with self.assertRaisesRegex(ValueError, 'CURRENT_AUTHENTICATED_INTAKE'):
            P.intake_binding(root, manifest, intake, {**env, 'GITHUB_RUN_ATTEMPT': '2'})
        archive = intake / 'win32-x64.zip'; archive.write_bytes(archive.read_bytes() + b'tampered')
        with self.assertRaisesRegex(ValueError, 'INTAKE_ARCHIVE_BYTES_CHANGED'):
            P.intake_binding(root, manifest, intake, env)


class FakeGitHub:
    def __init__(self): self.release = None; self.items = {}; self.calls = []; self.next_id = 1; self.fail_upload = None
    def repository(self): self.calls.append(('read-repository',))
    def verify_ref(self, tag, commit): self.calls.append(('verify-tag', tag, commit))
    def find_release(self, tag): return copy.deepcopy(self.release)
    def assets(self, release_id): return [dict(row) for row in self.items.values()]
    def create(self, plan):
        self.calls.append(('create',)); self.release = {'id': 10, 'tag_name': plan['tag'], 'target_commitish': plan['sourceCommit'],
            'body': T.release_body(plan), 'draft': True, 'prerelease': False}; return copy.deepcopy(self.release)
    def upload(self, release_id, row, path):
        self.calls.append(('upload', row['name'])); result = {'id': self.next_id, 'name': row['name'], 'state': 'uploaded',
            'size': path.stat().st_size, 'digest': hashlib.sha256(path.read_bytes()).hexdigest()}
        self.items[row['name']] = result; self.next_id += 1
        if self.fail_upload == row['name']: raise T.ApiError(None, 'WRITE')
        return dict(result)
    def remote_sha256(self, asset):
        self.calls.append(('remote-sha256', asset['name'])); return self.items[asset['name']]['digest']
    def promote(self, release_id):
        self.calls.append(('promote',)); self.release['draft'] = False; return copy.deepcopy(self.release)


class TransportTests(Fixture):
    def test_complete_draft_upload_is_idempotent_and_rechecks_all_fourteen_remote_hashes(self):
        plan = self.derived(); client = FakeGitHub(); admissions = []
        plan['releaseNotes'] = '### Fixes\n- Candidate changelog fixture'
        result = T.execute(client, self.root, plan, 'draft', lambda mode: admissions.append(mode))
        self.assertIn(plan['releaseNotes'], client.release['body'])
        self.assertEqual(result['status'], 'PASS_DRAFT_EXACT_BYTES'); self.assertEqual(len(result['remoteAssets']), 14)
        calls = len([row for row in client.calls if row[0] in ('create', 'upload')])
        self.assertEqual(calls, 15); self.assertEqual(admissions, ['draft', 'draft'])
        client.calls.clear(); T.execute(client, self.root, plan, 'draft', lambda mode: None)
        self.assertFalse(any(row[0] in ('create', 'upload', 'promote') for row in client.calls))
        self.assertEqual({row[1] for row in client.calls if row[0] == 'remote-sha256'}, {row['name'] for row in plan['assets']})

    def test_missing_authorization_or_required_gate_prevents_even_a_network_read(self):
        plan = self.derived(); client = FakeGitHub()
        scope = {'status': 'PASS_CURRENT_SCOPE_EVIDENCE', 'fiveTargetCandidateReady': True}
        with self.assertRaisesRegex(ValueError, 'EXPLICIT_DRAFT_AUTHORIZATION'):
            T.execute(client, self.root, plan, 'draft', lambda mode: P.require_scope(scope, mode))
        self.assertEqual(client.calls, [])
        scope['fiveTargetCandidateReady'] = False
        with self.assertRaisesRegex(ValueError, 'ALL_MANDATORY_GATES'):
            T.execute(client, self.root, plan, 'draft', lambda mode: P.require_scope(scope, mode, authorize_draft=True))
        self.assertEqual(client.calls, [])

    def test_same_name_different_bytes_never_deletes_or_clobbers(self):
        plan = self.derived(); client = FakeGitHub(); T.execute(client, self.root, plan, 'draft', lambda mode: None)
        client.calls.clear(); client.items[plan['assets'][0]['name']]['digest'] = 'f' * 64
        with self.assertRaisesRegex(ValueError, 'REMOTE_ASSET_HASH_CONFLICT'):
            T.execute(client, self.root, plan, 'draft', lambda mode: None)
        self.assertFalse(any(row[0] in ('create', 'upload', 'promote') for row in client.calls))

    def test_unknown_upload_outcome_is_not_retried_and_later_exact_resume_is_safe(self):
        plan = self.derived(); client = FakeGitHub(); client.fail_upload = plan['assets'][0]['name']
        with self.assertRaisesRegex(T.ApiError, 'WRITE_OUTCOME_UNKNOWN'):
            T.execute(client, self.root, plan, 'draft', lambda mode: None)
        self.assertEqual(sum(row[0] == 'upload' for row in client.calls), 1)
        client.fail_upload = None; client.calls.clear(); T.execute(client, self.root, plan, 'draft', lambda mode: None)
        self.assertEqual(sum(row[0] == 'upload' for row in client.calls), 13)

    def test_final_transport_rechecks_then_promotes_and_published_retry_checks_bytes(self):
        plan = self.derived(); client = FakeGitHub(); scope = {'status': 'PASS_CURRENT_SCOPE_EVIDENCE', 'fiveTargetCandidateReady': True,
            'minimumOsValidationComplete': True, 'installerSemverValidationComplete': True, 'publicationAuthorized': False}
        admit = lambda mode: P.require_scope(scope, mode, authorize_publish=True)
        result = T.execute(client, self.root, plan, 'promote', admit)
        self.assertEqual(result['status'], 'PASS_PUBLISHED_EXACT_BYTES'); self.assertFalse(client.release['draft'])
        client.calls.clear(); result = T.execute(client, self.root, plan, 'promote', admit)
        self.assertEqual(result['status'], 'PASS_ALREADY_PUBLISHED_EXACT_BYTES')
        self.assertFalse(any(row[0] in ('create', 'upload', 'promote') for row in client.calls))
        self.assertFalse(scope['publicationAuthorized'])

    def test_promotion_blocker_prevents_draft_creation_and_unknown_extra_asset_blocks_promotion(self):
        plan = self.derived(); client = FakeGitHub()
        scope = {'status': 'PASS_CURRENT_SCOPE_EVIDENCE', 'fiveTargetCandidateReady': True, 'minimumOsValidationComplete': False}
        with self.assertRaisesRegex(ValueError, 'PROMOTION_BLOCKED'):
            T.execute(client, self.root, plan, 'promote', lambda mode: P.require_scope(scope, mode, authorize_publish=True))
        self.assertEqual(client.calls, [])
        T.execute(client, self.root, plan, 'draft', lambda mode: None); client.calls.clear()
        client.items['foreign'] = {'id': 50, 'name': 'foreign', 'size': 1, 'state': 'uploaded', 'digest': 'a' * 64}
        with self.assertRaisesRegex(ValueError, 'UNEXPECTED_OR_DUPLICATE'):
            T.execute(client, self.root, plan, 'promote', lambda mode: None)
        self.assertNotIn(('promote',), client.calls)


class Response(io.BytesIO):
    status = 200


class Opener:
    def __init__(self, responses): self.responses = list(responses); self.requests = []
    def open(self, request, timeout):
        self.requests.append(request); value = self.responses.pop(0)
        if isinstance(value, Exception): raise value
        return Response(json.dumps(value).encode() if not isinstance(value, bytes) else value)


def http_error(code, location=None):
    return urllib.error.HTTPError('https://api.github.com/fixture', code, 'fixture', {'Location': location} if location else {}, None)


class HttpTests(unittest.TestCase):
    def test_only_real_404_enters_draft_lookup_and_permission_or_network_errors_propagate(self):
        for error in (http_error(401), http_error(403), http_error(429), http_error(500), urllib.error.URLError('offline')):
            opener = Opener([error]); client = T.GitHub('fixture-token', opener)
            with self.assertRaises(T.ApiError): client.find_release('v0.4.7')
            self.assertEqual(len(opener.requests), 1)
        opener = Opener([http_error(404), []]); self.assertIsNone(T.GitHub('fixture-token', opener).find_release('v0.4.7'))
        opener = Opener([http_error(404), http_error(403)])
        with self.assertRaises(T.ApiError): T.GitHub('fixture-token', opener).find_release('v0.4.7')

    def test_remote_asset_redirect_strips_authorization_and_untrusted_origins_are_refused(self):
        asset = {'id': 42, 'name': 'fixture', 'size': 4, 'state': 'uploaded'}
        opener = Opener([asset, http_error(302, 'https://release-assets.githubusercontent.com/owned?signature=fixture'), b'data'])
        self.assertEqual(T.GitHub('fixture-token', opener).remote_sha256(asset), hashlib.sha256(b'data').hexdigest())
        self.assertIsNotNone(opener.requests[1].get_header('Authorization')); self.assertIsNone(opener.requests[2].get_header('Authorization'))
        opener = Opener([asset, http_error(302, 'https://attacker.invalid/file')])
        with self.assertRaisesRegex(ValueError, 'UNTRUSTED_ASSET_DOWNLOAD_REDIRECT'):
            T.GitHub('fixture-token', opener).remote_sha256(asset)

    def test_authenticated_digest_requires_exact_asset_identity(self):
        asset = {'id': 42, 'name': 'fixture', 'size': 4, 'state': 'uploaded'}
        opener = Opener([{**asset, 'digest': 'sha256:' + 'a' * 64}])
        self.assertEqual(T.GitHub('fixture-token', opener).remote_sha256(asset), 'a' * 64)
        opener = Opener([{**asset, 'name': 'different', 'digest': 'sha256:' + 'a' * 64}])
        with self.assertRaisesRegex(ValueError, 'REMOTE_ASSET_CHANGED'): T.GitHub('fixture-token', opener).remote_sha256(asset)

    def test_annotated_tag_is_peeled_and_mismatch_does_not_write_or_create_a_tag(self):
        opener = Opener([{'ref': 'refs/tags/v0.4.7', 'object': {'type': 'tag', 'sha': 'b' * 64}},
                         {'sha': 'b' * 64, 'object': {'type': 'commit', 'sha': 'a' * 64}}])
        T.GitHub('fixture-token', opener).verify_ref('v0.4.7', 'a' * 64)
        self.assertTrue(all(request.method == 'GET' for request in opener.requests))
        opener = Opener([{'ref': 'refs/tags/v0.4.7', 'object': {'type': 'commit', 'sha': 'b' * 64}}])
        with self.assertRaisesRegex(ValueError, 'REMOTE_TAG_CANDIDATE_MISMATCH'):
            T.GitHub('fixture-token', opener).verify_ref('v0.4.7', 'a' * 64)


class InstalledToolTests(unittest.TestCase):
    def test_pinned_builder_real_map_is_deterministic_read_only_and_matches_every_chunk(self):
        node = os.environ.get('PUBLISH_TEST_NODE')
        if not node: self.skipTest('Set PUBLISH_TEST_NODE to the pinned installed Node; no downloads are performed')
        with tempfile.TemporaryDirectory(prefix='multizen-publish-map-') as directory:
            root = Path(directory); source = root / 'accepted.exe'; source.write_bytes(bytes(range(256)) * 1024)
            before = M.hashes(source); first = root / 'first.blockmap'; second = root / 'second.blockmap'
            one = M.external_map(source, first, node); two = M.external_map(source, second, node)
            self.assertEqual(first.read_bytes(), second.read_bytes()); self.assertEqual(one, two); self.assertEqual(M.hashes(source), before)

    def test_installed_updater_yaml_parser_accepts_all_channels_and_uses_expected_arch_assets(self):
        node = os.environ.get('PUBLISH_TEST_NODE')
        if not node: self.skipTest('Set PUBLISH_TEST_NODE to the pinned installed Node; no downloads are performed')
        fixture = MetadataTests(); fixture.setUp()
        try:
            fixture.derived()
            script = """
const {createRequire}=require('node:module');const fs=require('node:fs');const path=require('node:path');const assert=require('node:assert/strict');
const r=createRequire(path.join(process.cwd(),'apps/desktop/package.json')),yaml=r('js-yaml');
assert.equal(r('electron-updater/package.json').version,'6.8.9');
for(const name of ['latest.yml','latest-mac.yml','latest-linux.yml','latest-linux-arm64.yml']){
 const value=yaml.load(fs.readFileSync(path.join(process.argv[1],name),'utf8'));assert.ok(value.files.length);assert.equal(value.path,value.files[0].url);
 for(const row of value.files){assert.equal(Buffer.from(row.sha512,'base64').length,64);assert.ok(row.size>0);}
 if(name==='latest-mac.yml'){assert.equal(value.files[0].url,'MultiZen-mac-x64.zip');assert.equal(value.files[1].url,'MultiZen-mac-arm64.zip');}
}process.stdout.write('PASS_INSTALLED_UPDATER_CHANNEL_YAML');
"""
            value = subprocess.run([node, '-e', script, str(fixture.root / 'publish')], cwd=HERE.parents[3], capture_output=True, check=True, timeout=30)
            self.assertEqual(value.stdout.decode(), 'PASS_INSTALLED_UPDATER_CHANNEL_YAML')
        finally: fixture.doCleanups()


class ReleaseWorkflowWiring(unittest.TestCase):
    """Evaluate the actual fixed YAML expressions and execute its pure Python guards."""
    repository = HERE.parents[3]
    fields = ('mac_keychain_prerequisite_run_id', 'mac_keychain_kf01_run_id', 'mac_keychain_kf02_run_id',
              'mac_keychain_kf03_run_id', 'mac_keychain_kf04_run_id')
    selected = dict(zip(fields, ('100', '201', '202', '203', '204')))
    business = {'mac_keychain_validation': 'business', 'mac_keychain_prerequisite_run_id': '100',
                'mac_keychain_fault_run_ids': '201,202,203,204'}
    bridge = r'''
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');
const yaml=createRequire(path.join(process.cwd(),'apps/desktop/package.json'))('js-yaml');
const release=yaml.load(fs.readFileSync('.github/workflows/release.yml','utf8'));
const product=yaml.load(fs.readFileSync('.github/workflows/xray-product.yml','utf8'));
const request=JSON.parse(fs.readFileSync(0,'utf8'));
const inputs=request.inputs,github={event_name:request.event,ref:request.ref,ref_name:request.ref.replace(/^refs\/(tags|heads)\//,''),
 run_id:'999',event:{created:request.created??false}},needs=request.needs??{preflight:{result:'success',outputs:{native_candidate:'true',prerequisite_run_id:'100',fault_run_ids:'201,202,203,204'}},
 'native-desktop':{result:'success'},'native-linux':{result:'success'}};
// This evaluates only the known checked-in expressions used by these two workflows.
function evaluate(value,matrix={}){if(typeof value!=='string'||!value.startsWith('${{'))return value;
 return Function('inputs','github','needs','matrix','fromJSON','startsWith','"use strict";return ('+value.slice(3,-2)+');')
 (inputs,github,needs,matrix,JSON.parse,(value,prefix)=>value.startsWith(prefix));}
const environment=(values,matrix)=>Object.fromEntries(Object.entries(values).map(([key,value])=>[key,evaluate(value,matrix)??'']));
const job=product.jobs.product,selector=job.steps.find(step=>step.name==='Validate fixed Keychain workflow selection before native work');
const rows=evaluate(job.strategy.matrix.include).map(matrix=>({...matrix,env:{...environment(job.env,matrix),...environment(selector.env,matrix)}}));
const selection=release.jobs.preflight.steps.find(step=>step.id==='selection');
const caller=release.jobs['native-desktop'];
process.stdout.write(JSON.stringify({matrix:rows,productGuard:selector.run,releaseGuard:selection.run,releaseEnv:environment(selection.env,{}),
 callInputs:product.on.workflow_call.inputs,dispatchInputs:product.on.workflow_dispatch.inputs,releaseInputs:release.on.workflow_dispatch.inputs,
 desktopCalls:Object.values(release.jobs).filter(job=>job.uses==='./.github/workflows/xray-product.yml').length,
 desktopWith:environment(caller.with,{}),linuxWith:release.jobs['native-linux'].with,
 guards:Object.fromEntries(['native-desktop','native-linux','accepted-candidate'].map(name=>[name,evaluate(release.jobs[name].if)])),
 writeGuards:release.jobs['accepted-candidate'].steps.filter(step=>step.run?.includes('publish.py draft')||step.run?.includes('publish.py promote'))
 .map(step=>{let condition=step.if;return Function('inputs','github','return ('+condition+');')(inputs,github)??false;}),
 preflightSteps:release.jobs.preflight.steps}));
'''

    def project(self, inputs=None, *, event='workflow_dispatch', ref='refs/tags/v0.4.7', created=False, needs=None):
        node = os.environ.get('PUBLISH_TEST_NODE') or shutil.which('node')
        self.assertIsNotNone(node, 'Installed Node is required for the actual workflow YAML checks')
        request = {'inputs': inputs or {}, 'event': event, 'ref': ref, 'created': created}
        if needs is not None: request['needs'] = needs
        result = subprocess.run([node, '-e', self.bridge], input=json.dumps(request).encode(), cwd=self.repository,
                                capture_output=True, check=True, timeout=30)
        return json.loads(result.stdout)

    def guard(self, body, environment):
        code = body.split("<<'PY'\n", 1)[1].rsplit('\nPY', 1)[0]
        clean = {name: 'true' if value is True else 'false' if value is False else str(value) for name, value in environment.items()}
        with tempfile.TemporaryDirectory(prefix='release-selection-contract-') as temporary:
            output = Path(temporary) / 'output'; clean['GITHUB_OUTPUT'] = str(output)
            with patch.dict(os.environ, clean, clear=True), redirect_stdout(io.StringIO()):
                exec(compile(code, '<checked-in-workflow-guard>', 'exec'), {})
            return dict(line.split('=', 1) for line in output.read_text(encoding='utf-8').splitlines()) if output.exists() else {}

    def test_development_defaults_keep_original_matrix_and_selection(self):
        cases = [({}, 'push', 'refs/heads/ci/xray-m0-validation', 3),
                 ({'mac_keychain_validation': 'fault', 'mac_keychain_prerequisite_run_id': '100'},
                  'push', 'refs/heads/ci/xray-keychain-fault/100/KF01-owner-after-seal', 2),
                 (self.business, 'push', 'refs/heads/ci/xray-keychain-business/100/201/202/203/204', 2),
                 (self.business, 'workflow_dispatch', 'refs/heads/development', 2)]
        for inputs, event, ref, count in cases:
            with self.subTest(inputs=inputs, event=event):
                value = self.project(inputs, event=event, ref=ref, created=True)
                self.assertEqual(len(value['matrix']), count)
                self.assertEqual(value['callInputs']['business_include_windows'], {'type': 'boolean', 'default': False})
                self.assertNotIn('business_include_windows', value['dispatchInputs'])
                for row in value['matrix']: self.guard(value['productGuard'], row['env'])

    def test_single_release_call_runs_mac_business_and_windows_normal_without_keychain_inputs(self):
        value = self.project({**self.business, 'business_include_windows': True, 'require_release_receipt': True})
        self.assertEqual(value['desktopCalls'], 1)
        self.assertEqual(value['desktopWith'], {'require_release_receipt': True, 'mac_keychain_validation': 'business',
            'business_include_windows': True, 'mac_keychain_prerequisite_run_id': '100', 'mac_keychain_fault_run_ids': '201,202,203,204'})
        self.assertEqual(value['linuxWith'], {'require_release_receipt': True, 'appimage_mode': 'dual-browser'})
        self.assertEqual({row['platform'] for row in value['matrix']}, {'win32-x64', 'darwin-arm64', 'darwin-x64'})
        for row in value['matrix']:
            env = row['env']; mac = row['platform'].startswith('darwin-')
            self.assertEqual(env['M6_MAC_KEYCHAIN_MODE'], 'business' if mac else 'gate')
            self.assertEqual(env['M6_KEYCHAIN_VALIDATION'], 'business' if mac else 'gate')
            self.assertEqual(env['M6_KEYCHAIN_PREREQUISITE_RUN_ID'], '100' if mac else '')
            self.assertEqual(env['M6_KEYCHAIN_FAULT_RUN_IDS'], '201,202,203,204' if mac else '')
            self.guard(value['productGuard'], env)

    def test_windows_inclusion_rejects_wrong_mode_missing_receipt_push_and_nonstable_tag(self):
        selected = {**self.business, 'business_include_windows': True, 'require_release_receipt': True}
        cases = [({**selected, 'mac_keychain_validation': mode}, {}) for mode in ('gate', 'fault', 'unknown')]
        cases += [({**selected, 'require_release_receipt': False}, {}), (selected, {'event': 'push'}),
                  (selected, {'ref': 'refs/heads/main'}), (selected, {'ref': 'refs/tags/v0.4.7-rc.1'})]
        for inputs, context in cases:
            with self.subTest(inputs=inputs, context=context):
                value = self.project(inputs, **context)
                for row in value['matrix']:
                    with self.assertRaises(AssertionError): self.guard(value['productGuard'], row['env'])

    def test_original_gate_rejects_unexpected_inputs_even_on_windows(self):
        for inputs in ({'mac_keychain_prerequisite_run_id': '100'}, {'mac_keychain_fault_run_ids': '201,202,203,204'},
                       {'mac_keychain_validation': 'unknown'}):
            value = self.project(inputs)
            for row in value['matrix']:
                with self.assertRaises(AssertionError): self.guard(value['productGuard'], row['env'])

    def test_release_five_inputs_are_explicit_distinct_prior_ids_in_fixed_order(self):
        value = self.project(self.selected)
        for name in self.fields: self.assertEqual({key: value['releaseInputs'][name][key] for key in ('type', 'required')}, {'type': 'string', 'required': True})
        self.assertEqual(self.guard(value['releaseGuard'], value['releaseEnv']),
                         {'native_candidate': 'true', 'prerequisite_run_id': '100', 'fault_run_ids': '201,202,203,204'})
        for field in ('K2A_RUN_ID', 'KF01_RUN_ID', 'KF02_RUN_ID', 'KF03_RUN_ID', 'KF04_RUN_ID'):
            for bad in ('', '0', '-1', '01', '1e3', '201\n', '999'):
                with self.subTest(field=field, bad=bad), self.assertRaises(AssertionError):
                    self.guard(value['releaseGuard'], {**value['releaseEnv'], field: bad})
        with self.assertRaises(AssertionError): self.guard(value['releaseGuard'], {**value['releaseEnv'], 'KF04_RUN_ID': '201'})

    def test_tag_push_or_failed_selection_never_schedules_native_or_candidate(self):
        value = self.project(event='push')
        self.assertEqual(self.guard(value['releaseGuard'], value['releaseEnv']), {'native_candidate': 'false'})
        self.assertFalse(any(value['guards'].values()))
        for result, ready in [('success', 'false'), ('failure', 'true'), ('skipped', 'true')]:
            needs = {'preflight': {'result': result, 'outputs': {'native_candidate': ready}},
                     'native-desktop': {'result': 'success'}, 'native-linux': {'result': 'success'}}
            value = self.project(self.selected, needs=needs); self.assertFalse(any(value['guards'].values()))
        value = self.project(self.selected, ref='refs/heads/main')
        with self.assertRaises(AssertionError): self.guard(value['releaseGuard'], value['releaseEnv'])
        needs = {'preflight': {'result': 'success', 'outputs': {'native_candidate': 'true'}},
                 'native-desktop': {'result': 'failure'}, 'native-linux': {'result': 'success'}}
        self.assertFalse(self.project(self.selected, needs=needs)['guards']['accepted-candidate'])

    def test_publication_authorization_stays_explicit_and_false_by_default(self):
        value = self.project(self.selected)
        for name in ('authorize_draft', 'authorize_publish'): self.assertIs(value['releaseInputs'][name]['default'], False)
        self.assertEqual(value['writeGuards'], [False, False])
        self.assertEqual(self.project({**self.selected, 'authorize_draft': True})['writeGuards'], [True, False])
        self.assertEqual(self.project({**self.selected, 'authorize_publish': True})['writeGuards'], [False, True])

    def test_review_copy_matches_active_wiring_and_exact_tag_preflight_remains_first(self):
        active = (self.repository / '.github/workflows/release.yml').read_text(encoding='utf-8')
        proposed = (HERE / 'release-workflow.proposed.yml').read_text(encoding='utf-8')
        self.assertFalse(active.startswith('# REVIEW COPY ONLY'))
        self.assertEqual(proposed, '# REVIEW COPY ONLY. This file does not activate a GitHub workflow.\n' + active)
        steps = self.project()['preflightSteps']
        self.assertEqual(steps[1]['run'], 'python3 scripts/xray-cross-platform/m6/publish/publish.py preflight')
        self.assertEqual(steps[2]['id'], 'selection')


if __name__ == '__main__': unittest.main()
