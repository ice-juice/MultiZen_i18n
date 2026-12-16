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
    def test_bilingual_notes_describe_exact_versioned_downloads(self):
        notes = (HERE.parents[3] / 'scripts/app-release/notes/v0.4.18.md').read_text(encoding='utf-8')
        assets = [{'name':name, 'role':role} for (_,role),name in M.public_names('0.4.18').items()]
        plan = {'version':'0.4.18', 'sourceCommit':'a'*64, 'releaseNotes':notes, 'assets':assets}
        body = T.release_body(plan)
        self.assertTrue(body.startswith('## 中文\n'))
        self.assertEqual(body.count('\n## English\n'), 1)
        plan['releaseNotes'] = notes.replace('MultiZen-0.4.18-win-x64.exe', 'MultiZen-win-x64.exe', 1)
        with self.assertRaisesRegex(ValueError, 'INSTALLER_MISMATCH'):
            T.release_body(plan)

    def test_four_channels_seven_payloads_three_maps_and_both_mac_architectures(self):
        plan = self.derived(); rows = plan['assets']
        self.assertEqual(len(rows), 14)
        self.assertEqual(sum(row['kind'] == 'payload' for row in rows), 7)
        self.assertEqual(sum(row['kind'] == 'blockmap' for row in rows), 3)
        M.verify_derived(self.root, rows, self.manifest['candidate']['version'], self.date)
        mac = M.read(self.root / 'publish/latest-mac.yml')
        self.assertEqual([row['url'] for row in mac['files'][:2]], ['MultiZen-0.4.7-mac-x64.zip', 'MultiZen-0.4.7-mac-arm64.zip'])
        self.assertTrue(all(row['name'].startswith('MultiZen-0.4.7-') for row in rows
                            if row['kind'] in ('payload', 'blockmap')))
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
                original_git = P.A.CANONICAL.git
                def utc_git(repository, *arguments):
                    if arguments[:3] == ('show', '-s', '--format=%cI'):
                        return b'2026-12-15T00:00:00Z\n'
                    return original_git(repository, *arguments)
                with patch.object(P.A.CANONICAL, 'git', utc_git):
                    self.assertEqual(P.local_identity(repository, 'v0.4.7', commit)['releaseDate'], '2026-12-15T00:00:00Z')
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

    def test_explicit_recovery_binds_original_completed_run_and_retained_bytes(self):
        root, manifest, intake, env, records = self.assembled()
        original = {'id':5000, 'run_attempt':1, 'head_sha':manifest['candidate']['sourceCommit'],
                    'status':'completed', 'path':'.github/workflows/release.yml', 'repository':{'full_name':T.REPOSITORY}}
        (intake / 'api/source-run.json').write_bytes(M.canonical(original))
        recovery = {**env, 'GITHUB_RUN_ID':'6000', 'MULTIZEN_SOURCE_RUN_ID':'5000', 'MULTIZEN_SOURCE_RUN_ATTEMPT':'1'}
        class Client:
            def request(self, method, path):
                if path.endswith('/attempts/1'): return original
                return next(row for row in records if path.endswith('/' + str(row['id'])))
        value = P.intake_binding(root, manifest, intake, recovery, Client())
        self.assertEqual(value['runId'], 5000)
        original['head_sha'] = 'f'*64
        with self.assertRaisesRegex(ValueError, 'EXACT_COMPLETED_RELEASE_SOURCE_RUN'):
            P.intake_binding(root, manifest, intake, recovery, Client())


class FakeGitHub:
    def __init__(self): self.release = None; self.items = {}; self.calls = []; self.next_id = 1; self.fail_upload = None
    def repository(self): self.calls.append(('read-repository',))
    def verify_ref(self, tag, commit): self.calls.append(('verify-tag', tag, commit))
    def find_release(self, tag): return copy.deepcopy(self.release)
    def release_by_id(self, release_id):
        self.calls.append(('read', release_id))
        return copy.deepcopy(self.release)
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
    @patch.object(T.time, 'sleep')
    def test_eventually_visible_draft_is_read_by_exact_id_and_never_created_twice(self, sleep):
        plan = self.derived()
        client = FakeGitHub()
        original = client.release_by_id
        failures = [None, T.ApiError(404)]
        def delayed(release_id):
            if not failures:
                return original(release_id)
            value = failures.pop()
            if value is not None:
                raise value
            return None
        client.release_by_id = delayed
        result = T.execute(client, self.root, plan, 'promote', lambda mode: None)
        self.assertEqual(result['status'], 'PASS_PUBLISHED_EXACT_BYTES')
        self.assertEqual(client.calls.count(('create',)), 1)
        self.assertEqual(sleep.call_count, 2)
        with self.assertRaisesRegex(ValueError, 'RELEASE_ID_CHANGED'):
            T.read_back(client, 11, plan)
        client.release_by_id = lambda release_id: None
        with self.assertRaisesRegex(ValueError, 'RELEASE_NOT_VISIBLE_BY_ID'):
            T.read_back(client, 10, plan)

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
    def test_installation_token_repository_identity_does_not_require_user_permissions(self):
        for extra in ({}, {'permissions': {'push': True}}, {'permissions': {'push': False}}):
            value = {'full_name': T.REPOSITORY, **extra}
            opener = Opener([value])
            self.assertEqual(T.GitHub('fixture-token', opener).repository(), value)
            self.assertEqual([request.method for request in opener.requests], ['GET'])
        for value in ({'full_name': 'other/repository', 'permissions': {'push': True}}, {}, []):
            with self.assertRaisesRegex(ValueError, 'AUTHENTICATED_REPOSITORY_IDENTITY_REQUIRED'):
                T.GitHub('fixture-token', Opener([value])).repository()

    def test_repository_role_does_not_mask_token_write_denial_or_retry_mutations(self):
        for status in (401, 403):
            for extra in ({}, {'permissions': {'push': True}}):
                opener = Opener([{'full_name': T.REPOSITORY, **extra}, http_error(status)])
                client = T.GitHub('fixture-token', opener)
                client.repository()
                plan = {'tag': 'v0.4.7', 'version': '0.4.7', 'sourceCommit': 'a' * 64}
                with self.assertRaisesRegex(T.ApiError, 'GITHUB_WRITE_HTTP_' + str(status)):
                    client.create(plan)
                self.assertEqual([request.method for request in opener.requests], ['GET', 'POST'])
                self.assertEqual(len(opener.responses), 0)

    def test_repository_authentication_errors_stop_before_mutation(self):
        for status in (401, 403):
            opener = Opener([http_error(status)])
            with self.assertRaisesRegex(T.ApiError, 'GITHUB_READ_HTTP_' + str(status)):
                T.GitHub('fixture-token', opener).repository()
            self.assertEqual([request.method for request in opener.requests], ['GET'])

    @patch.object(T.time, 'sleep')
    def test_only_real_404_enters_draft_lookup_and_permission_or_network_errors_propagate(self, sleep):
        for error in (http_error(401), http_error(403), http_error(429)):
            opener = Opener([error]); client = T.GitHub('fixture-token', opener)
            with self.assertRaises(T.ApiError): client.find_release('v0.4.7')
            self.assertEqual(len(opener.requests), 1)
        sleep.assert_not_called()
        for error in (http_error(500), urllib.error.URLError('offline')):
            opener = Opener([error] * 4)
            with self.assertRaises(T.ApiError): T.GitHub('fixture-token', opener).find_release('v0.4.7')
            self.assertEqual(len(opener.requests), 4)
        opener = Opener([http_error(502), {'full_name': T.REPOSITORY}])
        self.assertEqual(T.GitHub('fixture-token', opener).repository()['full_name'], T.REPOSITORY)
        for method in ('POST', 'PATCH'):
            opener = Opener([http_error(502)])
            with self.assertRaises(T.ApiError): T.GitHub('fixture-token', opener).request(method, T.PREFIX + '/releases')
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
 if(name==='latest-mac.yml'){assert.equal(value.files[0].url,'MultiZen-0.4.7-mac-x64.zip');assert.equal(value.files[1].url,'MultiZen-0.4.7-mac-arm64.zip');}
}process.stdout.write('PASS_INSTALLED_UPDATER_CHANNEL_YAML');
"""
            value = subprocess.run([node, '-e', script, str(fixture.root / 'publish')], cwd=HERE.parents[3], capture_output=True, check=True, timeout=30)
            self.assertEqual(value.stdout.decode(), 'PASS_INSTALLED_UPDATER_CHANNEL_YAML')
        finally: fixture.doCleanups()


class ReleaseWorkflowWiring(unittest.TestCase):
    """Evaluate active YAML and execute the actual native selection guards."""
    repository = HERE.parents[3]
    business = {'mac_keychain_validation': 'business', 'mac_keychain_prerequisite_run_id': '100',
                'mac_keychain_fault_run_ids': '201,202,203,204'}
    bridge = r'''
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');
const yaml=createRequire(path.join(process.cwd(),'apps/desktop/package.json'))('js-yaml');
const release=yaml.load(fs.readFileSync('.github/workflows/release.yml','utf8'));
const product=yaml.load(fs.readFileSync('.github/workflows/xray-product.yml','utf8'));
const request=JSON.parse(fs.readFileSync(0,'utf8')),inputs=request.inputs;
const github={event_name:request.event,ref:request.ref,ref_name:request.ref.replace(/^refs\/(tags|heads)\//,''),run_id:'999',event:{created:true}};
const needs=request.needs??{preflight:{result:'success',outputs:{resume:'false',linux:'false'}},
 prerequisites:{result:'success',outputs:{prerequisite_run_id:'100',fault_run_ids:'201,202,203,204'}},
 'native-desktop':{result:'success'},'native-linux':{result:'skipped'}};
function expression(value,matrix={}) {return Function('inputs','github','needs','matrix','fromJSON','startsWith','always','cancelled',
 'return ('+value+');')(inputs,github,needs,matrix,JSON.parse,(v,p)=>v.startsWith(p),()=>true,()=>request.cancelled??false);}
function evaluate(value,matrix={}) {return typeof value==='string'&&value.startsWith('${{')?expression(value.slice(3,-2),matrix):value;}
const env=(values,matrix)=>Object.fromEntries(Object.entries(values).map(([k,v])=>[k,evaluate(v,matrix)??'']));
const job=product.jobs.product,selector=job.steps.find(step=>step.name==='Validate fixed Keychain workflow selection before native work');
process.stdout.write(JSON.stringify({release,product,guard:selector.run,
 matrix:evaluate(job.strategy.matrix.include).map(matrix=>({...matrix,env:{...env(job.env,matrix),...env(selector.env,matrix)}})),
 guards:Object.fromEntries(['prerequisites','native-desktop','native-linux','accepted-candidate'].map(name=>[name,expression(release.jobs[name].if)])),
 desktopWith:env(release.jobs['native-desktop'].with,{})}));
'''

    def project(self, inputs=None, *, event='workflow_dispatch', ref='refs/tags/v0.4.7', needs=None):
        node = os.environ.get('PUBLISH_TEST_NODE') or shutil.which('node')
        request = {'inputs': inputs or {}, 'event': event, 'ref': ref}
        if needs is not None: request['needs'] = needs
        result = subprocess.run([node, '-e', self.bridge], input=json.dumps(request).encode(), cwd=self.repository,
                                capture_output=True, check=True, timeout=30)
        return json.loads(result.stdout)

    def guard(self, body, environment):
        code = body.split("<<'PY'\n", 1)[1].rsplit('\nPY', 1)[0]
        clean = {name: 'true' if value is True else 'false' if value is False else str(value) for name, value in environment.items()}
        with patch.dict(os.environ, clean, clear=True):
            exec(compile(code, '<actual-native-selection>', 'exec'), {})

    def test_default_and_mac_only_prerequisite_matrices(self):
        for inputs, count in [({}, 3), ({'target_scope': 'macos'}, 2), ({'target_scope': 'windows-x64'}, 1)]:
            value = self.project(inputs)
            self.assertEqual(len(value['matrix']), count)
            for row in value['matrix']: self.guard(value['guard'], row['env'])

    def test_suite_guards_and_single_build_dispatch(self):
        needs = {'preflight': {'result':'success','outputs':{'resume':'false','linux':'false','mode':'full','baseline':''}},
                 'prerequisites': {'result':'skipped'},'native-desktop':{'result':'success'},'native-linux':{'result':'skipped'}}
        for suite in ('full','standard'):
            needs['preflight']['outputs'].update(mode=suite, baseline='v0.4.17' if suite == 'standard' else '')
            value = self.project(needs=needs)
            self.assertEqual(value['guards']['prerequisites'], suite == 'full')
            self.assertEqual(value['guards']['accepted-candidate'], suite == 'standard')
            product = self.project(value['desktopWith'])
            for row in product['matrix']:
                self.guard(product['guard'], {**row['env'], 'GITHUB_RUN_ID':'999'})
                self.assertEqual(row['env']['M6_SINGLE_BUILD'], 'true' if row['platform'].startswith('darwin-') else 'false')
        self.assertEqual(value['release']['jobs']['quick']['uses'], './.github/workflows/desktop-ci.yml')
        self.assertIn("inputs.operation == 'build'", value['release']['jobs']['quick']['if'])

    def test_one_business_call_keeps_windows_normal_and_both_macs_business(self):
        for event in ('push', 'workflow_dispatch'):
            value = self.project({**self.business, 'business_include_windows': True, 'require_release_receipt': True}, event=event)
            self.assertEqual(len(value['matrix']), 3)
            for row in value['matrix']:
                mac = row['platform'].startswith('darwin-')
                self.assertEqual(row['env']['M6_KEYCHAIN_VALIDATION'], 'business' if mac else 'gate')
                self.assertEqual(row['env']['M6_KEYCHAIN_PREREQUISITE_RUN_ID'], '100' if mac else '')
                self.guard(value['guard'], row['env'])

    def test_native_guard_rejects_missing_receipt_nonstable_tag_and_wrong_mode(self):
        selected = {**self.business, 'business_include_windows': True, 'require_release_receipt': True}
        cases = [({**selected, 'require_release_receipt': False}, 'refs/tags/v0.4.7'),
                 (selected, 'refs/heads/main'), (selected, 'refs/tags/v0.4.7-rc.1'),
                 ({**selected, 'mac_keychain_validation': 'gate'}, 'refs/tags/v0.4.7')]
        for inputs, ref in cases:
            value = self.project(inputs, ref=ref)
            for row in value['matrix']:
                with self.assertRaises(AssertionError): self.guard(value['guard'], row['env'])

    def test_failed_native_job_blocks_candidate_and_unselected_linux_does_not(self):
        value = self.project()
        self.assertTrue(value['guards']['accepted-candidate'])
        self.assertFalse(value['guards']['native-linux'])
        needs = {'preflight': {'result': 'success', 'outputs': {'resume': 'false', 'linux': 'false'}},
                 'prerequisites': {'outputs': {'prerequisite_run_id':'100','fault_run_ids':'201,202,203,204'}},
                 'native-desktop': {'result': 'failure'}, 'native-linux': {'result': 'skipped'}}
        self.assertFalse(self.project(needs=needs)['guards']['accepted-candidate'])
        needs['preflight']['outputs']['linux'] = 'true'
        needs['native-desktop']['result'] = 'success'
        self.assertFalse(self.project(needs=needs)['guards']['accepted-candidate'])

    def test_recovery_skips_build_but_never_skips_preflight(self):
        needs = {'preflight': {'result':'success','outputs':{'resume':'true','linux':'false'}},
                 'prerequisites': {'outputs': {'prerequisite_run_id':'','fault_run_ids':''}},
                 'native-desktop':{'result':'skipped'},'native-linux':{'result':'skipped'}}
        value = self.project(needs=needs)
        self.assertEqual(value['guards'], {'prerequisites':False,'native-desktop':False,'native-linux':False,'accepted-candidate':True})
        needs['preflight']['result'] = 'failure'
        self.assertFalse(self.project(needs=needs)['guards']['accepted-candidate'])

    def test_default_is_build_only_and_only_final_job_has_contents_write(self):
        workflow = self.project()['release']
        self.assertEqual(workflow['on']['workflow_dispatch']['inputs']['operation']['default'], 'build')
        self.assertEqual(workflow['permissions']['contents'], 'read')
        self.assertEqual([name for name, job in workflow['jobs'].items() if job.get('permissions',{}).get('contents')=='write'], ['accepted-candidate'])
        self.assertEqual(workflow['jobs']['preflight']['steps'][1]['run'], 'python3 scripts/xray-cross-platform/m6/publish/publish.py preflight')
        self.assertFalse(workflow['concurrency']['cancel-in-progress'])


class ScopedReleaseTests(Fixture):
    targets = ('win32-x64', 'darwin-arm64', 'darwin-x64')

    def scoped(self):
        self.manifest['targets'] = {key: value for key, value in self.manifest['targets'].items() if key in self.targets}
        return self.manifest

    def test_selected_metadata_has_five_payloads_two_channels_three_maps(self):
        self.scoped()
        rows = M.derive(self.root, self.manifest, self.date, make_map=fake_map)
        self.assertEqual(len(rows), 10)
        M.verify_derived(self.root, rows, '0.4.7', self.date, self.targets)
        self.assertFalse(any('linux' in row['name'] for row in rows))
        with self.assertRaises(ValueError): M.verify_derived(self.root, rows[:-1], '0.4.7', self.date, self.targets)

    def test_selected_aggregation_cannot_hide_a_missing_selected_target(self):
        self.scoped()
        result = M.A.aggregate(self.root, self.manifest, self.targets)
        self.assertTrue(result['selectedTargetCandidateReady'])
        self.assertFalse(result['fiveTargetCandidateReady'])
        del self.manifest['targets']['darwin-x64']
        self.assertFalse(M.A.aggregate(self.root, self.manifest, self.targets)['selectedTargetCandidateReady'])

    def test_public_checksums_are_bound_to_all_original_assets(self):
        self.scoped()
        rows = M.derive(self.root, self.manifest, self.date, make_map=fake_map, checksums=True)
        self.assertEqual(len(rows), 11)
        M.verify_derived(self.root, rows, '0.4.7', self.date, self.targets, checksums=True)
        checksum = next(row for row in rows if row['kind'] == 'checksums')
        path = self.root / checksum['path']
        path.write_text('0'*64+'  MultiZen-win-x64.exe\n', encoding='utf-8')
        checksum.update(M.hashes(path))
        with self.assertRaisesRegex(ValueError, 'CHECKSUM_LIST_DOES_NOT_MATCH'):
            M.verify_derived(self.root, rows, '0.4.7', self.date, self.targets, checksums=True)

    def test_unvalidated_minimum_os_remains_blocked(self):
        self.scoped()
        policy = P.SCOPE.load(HERE.parents[3])
        report = M.A.aggregate(self.root, self.manifest, self.targets)
        with self.assertRaisesRegex(ValueError, 'MINIMUM_MACOS_NOT_TESTED'):
            P.SCOPE.qualify(M.A, self.root, self.manifest, report, policy)

    def test_real_selected_qualification_and_semver_failure(self):
        self.scoped()
        for target in ('darwin-arm64', 'darwin-x64'):
            receipt = self.fixture.target(target)
            receipt['native']['osVersion'] = '24.6.0'
            environment = self.fixture.read(receipt['environmentEvidence'])
            environment['osRelease'] = '24.6.0'
            self.fixture.rewrite(receipt['environmentEvidence'], environment)
            self.fixture.save_target(receipt)
        report = M.A.aggregate(self.root, self.manifest, self.targets)
        self.assertTrue(report['selectedTargetCandidateReady'], report)
        policy = P.SCOPE.load(HERE.parents[3])
        value = P.SCOPE.qualify(M.A, self.root, self.manifest, report, policy)
        self.assertEqual(value['status'], 'PASS_SELECTED_DISTRIBUTION_QUALIFICATION')
        self.assertEqual(set(value['targets']), set(self.targets))
        self.assertFalse(value['automaticUpdateEndToEndQualified'])
        receipt = self.fixture.target('darwin-x64')
        raw = self.fixture.read(receipt['requirements']['data-roundtrip']['rawReport'])
        raw['stages'][0]['package']['version'] = '0.4.7'
        self.fixture.rewrite(receipt['requirements']['data-roundtrip']['rawReport'], raw)
        self.fixture.save_target(receipt)
        with self.assertRaisesRegex(ValueError, 'SEMVER_UPGRADE_REQUIRED'):
            P.SCOPE.qualify(M.A, self.root, self.manifest, report, policy)

    def test_release_policy_must_be_part_of_the_accepted_source(self):
        with self.assertRaisesRegex(ValueError, 'POLICY_NOT_ACCEPTED_SOURCE'):
            P.SCOPE.load(HERE.parents[3], {'files': {P.SCOPE.POLICY_PATH: '0'*64}})

    def test_recovery_selection_requires_exact_run_and_attempt_and_never_invents_a_build(self):
        import pipeline
        self.assertFalse(pipeline.select('build', '', ''))
        self.assertTrue(pipeline.select('resume-publish', '123', '1'))
        for operation, run, attempt in [('publish','123','1'),('resume-publish','','1'),('resume-draft','123',''),('force','123','1'),('resume-publish','01','1')]:
            with self.assertRaises(ValueError): pipeline.select(operation, run, attempt)


if __name__ == '__main__': unittest.main()
