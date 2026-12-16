"""Offline planning and explicitly authorized publication of one accepted candidate."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import zipfile

from metadata import A, HERE, canonical, derive, hashes, need, payloads, read, verify_derived
from transport import GitHub, PREFIX, REPOSITORY, execute

_spec = importlib.util.spec_from_file_location('existing_native_intake', HERE.parent / 'intake-native-artifacts.py')
I = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(I)
_spec = importlib.util.spec_from_file_location('release_scope', HERE.parent / 'release/scope.py')
SCOPE = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(SCOPE)


def stable_tag(tag, version):
    need(re.fullmatch(r'(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)', version)
         and tag == 'v' + version, 'EXACT_STABLE_TAG_VERSION_REQUIRED')


def local_identity(repository, tag, commit):
    git = A.CANONICAL.git
    need(re.fullmatch('[0-9a-f]{40}|[0-9a-f]{64}', commit or ''), 'EXACT_SOURCE_COMMIT_REQUIRED')
    need(git(repository, 'rev-parse', 'HEAD').decode().strip() == commit, 'CHECKOUT_CANDIDATE_MISMATCH')
    need(re.fullmatch(r'v[0-9]+\.[0-9]+\.[0-9]+', tag or ''), 'STABLE_RELEASE_TAG_REQUIRED')
    need(git(repository, 'rev-parse', '--verify', 'refs/tags/' + tag + '^{commit}').decode().strip() == commit, 'LOCAL_TAG_CANDIDATE_MISMATCH')
    package = git(repository, 'show', commit + ':apps/desktop/package.json')
    value = json.loads(package, object_pairs_hook=A.json_object); stable_tag(tag, value['version'])
    need((repository / 'apps/desktop/package.json').read_bytes().replace(b'\r\n', b'\n') == package.replace(b'\r\n', b'\n'), 'LOCAL_PACKAGE_VERSION_SOURCE_CHANGED')
    date = git(repository, 'show', '-s', '--format=%cI', commit).decode().strip()
    need(re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:Z|[+-][0-9]{2}:[0-9]{2})', date), 'COMMIT_RELEASE_DATE_REQUIRED')
    names = {file.relative_to(repository).as_posix() for file in HERE.iterdir()
             if file.suffix in ('.py', '.mjs') and not file.name.startswith('test_')}
    names.update('scripts/xray-cross-platform/m6/release/' + name for name in ('aggregate.py', 'canonical.py', 'contract.json'))
    names.update(('scripts/xray-cross-platform/m6/intake-native-artifacts.py', 'yarn.lock', 'package.json',
                  'apps/desktop/package.json', 'scripts/release-notes.sh', '.github/workflows/release.yml', '.github/workflows/xray-product.yml', '.github/workflows/xray-linux-product.yml'))
    policy_path = repository / SCOPE.POLICY_PATH
    if policy_path.exists():
        names.update((SCOPE.POLICY_PATH, 'scripts/xray-cross-platform/m6/release/scope.py',
                      'scripts/app-release/qualification.py', 'scripts/app-release/prerequisites.py',
                      'scripts/app-release/frozen_mac.py', 'scripts/app-release/check-branding.mjs',
                      '.github/workflows/release-fault.yml'))
        notes_path = f'scripts/app-release/notes/{tag}.md'
        if (repository / notes_path).is_file():
            names.add(notes_path)
    sources = {}
    for name in sorted(names):
        file = repository / name; raw = git(repository, 'show', commit + ':' + name)
        need(file.read_bytes() == raw, 'PUBLISHER_NOT_EXACT_COMMITTED_SOURCE:' + file.name)
        sources[name] = hashlib.sha256(raw).hexdigest()
    env = {key: value for key, value in os.environ.items()
           if not re.search(r'TOKEN|SECRET|PASSWORD|CREDENTIAL|^GIT_|^GH_', key, re.I)}
    env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='NUL' if os.name == 'nt' else '/dev/null', GIT_TERMINAL_PROMPT='0')
    bash = shutil.which('bash'); need(bash is not None, 'BASH_FOR_EXISTING_RELEASE_NOTES_REQUIRED')
    notes = subprocess.run([bash, 'scripts/release-notes.sh', tag], cwd=repository,
                           env=env, capture_output=True, timeout=30, check=True).stdout
    need(len(notes) <= 256 * 1024, 'BOUNDED_CANDIDATE_RELEASE_NOTES_REQUIRED')
    if policy_path.exists() and notes_path in names:
        need(notes == git(repository, 'show', commit + ':' + notes_path), 'RELEASE_NOTES_SOURCE_CHANGED')
        need(notes.startswith('## 中文\n'.encode()) and notes.count(b'\n## English\n') == 1,
             'BILINGUAL_RELEASE_NOTES_REQUIRED')
    return {'tag': tag, 'version': value['version'], 'sourceCommit': commit, 'releaseDate': date,
            'publisherSourceSha256': sources, 'releaseNotes': notes.decode('utf-8').strip()}


def hosted(environment, identity):
    need(environment.get('GITHUB_ACTIONS') == 'true' and environment.get('GITHUB_REPOSITORY') == REPOSITORY
         and environment.get('GITHUB_API_URL') == 'https://api.github.com', 'EXACT_HOSTED_PUBLICATION_CONTEXT_REQUIRED')
    need(environment.get('GITHUB_REF') == 'refs/tags/' + identity['tag'] and environment.get('GITHUB_SHA') == identity['sourceCommit'], 'WORKFLOW_REF_CANDIDATE_MISMATCH')
    need(re.fullmatch('[1-9][0-9]*', environment.get('GITHUB_RUN_ID', ''))
         and re.fullmatch('[1-9][0-9]*', environment.get('GITHUB_RUN_ATTEMPT', '')), 'EXACT_CURRENT_RUN_ATTEMPT_REQUIRED')


def mapped_receipt(value, prefix):
    if isinstance(value, dict):
        if 'path' in value and 'sha256' in value: return {**value, 'path': prefix + value['path']}
        return {key: mapped_receipt(item, prefix) for key, item in value.items()}
    if isinstance(value, list): return [mapped_receipt(item, prefix) for item in value]
    return value


def intake_binding(root, manifest, intake_root, environment, client=None):
    """Reuse the collector's selection rules; bind its authenticated ZIP to assembly."""
    intake_root = intake_root.resolve(strict=True); receipt = read(A.owned_file(intake_root, 'intake.json'))
    commit = manifest['candidate']['sourceCommit']; run_id = int(environment.get('MULTIZEN_SOURCE_RUN_ID') or environment['GITHUB_RUN_ID']); attempt = int(environment.get('MULTIZEN_SOURCE_RUN_ATTEMPT') or environment['GITHUB_RUN_ATTEMPT'])
    need(receipt.get('kind') == 'XRAY_AUTHENTICATED_NATIVE_ARTIFACT_INTAKE' and receipt.get('status') == 'PASS_AUTHENTICATED_ARTIFACT_INTAKE'
         and receipt.get('sourceCommit') == commit and receipt.get('runId') == run_id and receipt.get('runAttempt') == attempt,
         'CURRENT_AUTHENTICATED_INTAKE_REQUIRED')
    targets = tuple(manifest['targets'])
    need(set(receipt['targets']) == set(targets), 'SELECTED_AUTHENTICATED_TARGETS_REQUIRED')
    if environment.get('MULTIZEN_SOURCE_RUN_ID'):
        original = read(A.owned_file(intake_root, 'api/source-run.json'))
        if client is not None:
            original = client.request('GET', PREFIX + f'/actions/runs/{run_id}/attempts/{attempt}')
        need(original.get('id') == run_id and original.get('run_attempt') == attempt
             and original.get('head_sha') == commit and original.get('status') == 'completed'
             and original.get('path') == '.github/workflows/release.yml'
             and original.get('repository', {}).get('full_name') == REPOSITORY,
             'EXACT_COMPLETED_RELEASE_SOURCE_RUN_REQUIRED')
    records = []; total = None
    for page in range(1, 6):
        path = A.owned_file(intake_root, f'api/artifacts-page-{page}.json'); value = read(path)
        need(total is None or total == value['total_count'], 'INTAKE_API_LIST_CHANGED'); total = value['total_count']
        records.extend(value['artifacts'])
        if len(records) >= total: break
    need(len(records) == total and len({row['id'] for row in records}) == total, 'COMPLETE_INTAKE_API_LIST_REQUIRED')
    attempts = I.producer_attempts(records, targets, attempt)
    def jobs(number):
        if client is not None:
            return client.request('GET', PREFIX + f'/actions/runs/{run_id}/attempts/{number}/jobs?per_page=100')
        return read(A.owned_file(intake_root, f'api/jobs-{number}.json'))
    I.verify_partial_rerun(attempts, run_id, attempt, jobs)
    selected = I.select_artifacts(records, run_id, attempt, commit, targets, attempts); result = {}
    if client is not None:
        # The saved API JSON is a record, not an authentication credential.
        remote = [client.request('GET', PREFIX + '/actions/artifacts/' + str(value['id'])) for value in selected.values()]
        live = I.select_artifacts(remote, run_id, attempt, commit, targets, attempts)
        for target in selected:
            for key in ('id', 'name', 'digest', 'size_in_bytes'):
                need(live[target][key] == selected[target][key], 'REMOTE_NATIVE_ARTIFACT_CHANGED')
    for target, artifact in selected.items():
        saved = receipt['targets'][target]
        need(saved['artifactId'] == artifact['id'] and saved['apiDigest'] == artifact['digest']
             and saved['name'] == artifact['name'] and saved['bundle'] == 'targets/' + target, 'INTAKE_ARTIFACT_SELECTION_CHANGED')
        archive = A.owned_file(intake_root, target + '.zip')
        need(archive.stat().st_size == artifact['size_in_bytes'] and A.digest(archive) == artifact['digest'][7:], 'INTAKE_ARCHIVE_BYTES_CHANGED')
        with zipfile.ZipFile(archive) as bundle:
            matches = [row for row in bundle.infolist() if row.filename == 'receipt.json']
            need(len(matches) == 1 and matches[0].file_size <= A.MAX_JSON, 'ONE_BOUNDED_ARCHIVED_RECEIPT_REQUIRED')
            raw = bundle.read(matches[0])
        original = json.loads(raw, object_pairs_hook=A.json_object); raw_sha = hashlib.sha256(raw).hexdigest()
        assembled = A.referenced(root, manifest['targets'][target]); reference = assembled.get('nativeReceiptEvidence')
        need(reference and reference['sha256'] == raw_sha and A.referenced(root, reference, as_json=False).read_bytes() == raw,
             'ASSEMBLY_RECEIPT_NOT_AUTHENTICATED_ARCHIVE_BYTES')
        need({key: value for key, value in assembled.items() if key != 'nativeReceiptEvidence'} == mapped_receipt(original, 'targets/' + target + '/'),
             'ASSEMBLY_WRAPPER_CHANGED_NATIVE_RECEIPT')
        producer = attempts[target]
        need(original['run']['id'] == str(run_id) and original['run']['attempt'] == str(producer),
             'NATIVE_PRODUCER_ATTEMPT_CHANGED:' + target)
        result[target] = {'artifactId': artifact['id'], 'apiDigest': artifact['digest'], 'nativeReceiptSha256': raw_sha}
        if environment.get('GITHUB_ACTIONS') == 'true' or producer != attempt or 'producerAttempt' in saved:
            job_id = original['run']['jobId']
            need(type(job_id) is int and job_id > 0 and saved.get('jobId') == job_id
                 and saved.get('producerAttempt') == producer, 'PRODUCER_BINDING_CHANGED:' + target)
            run = read(A.owned_file(intake_root, 'api/' + target + '-run.json'))
            job = read(A.owned_file(intake_root, 'api/' + target + '-job.json'))
            if client is not None:
                run = client.request('GET', PREFIX + f'/actions/runs/{run_id}/attempts/{producer}')
                job = client.request('GET', PREFIX + f'/actions/jobs/{job_id}')
            I.validate_producer(run, job, original, run_id, producer, commit, target, environment['GITHUB_REF_NAME'])
            result[target].update(runId=run_id, runAttempt=producer, jobId=job_id)
    return {'intakeSha256': A.digest(intake_root / 'intake.json'), 'runId': run_id, 'runAttempt': attempt, 'targets': result}


def promotion_blockers(scope):
    # Only the independently re-run evidence adapter can supply these truths.
    # There is deliberately no CLI flag or arbitrary qualification JSON override.
    result = []
    if 'releaseQualification' in scope:
        return [] if scope['releaseQualification'].get('status') == 'PASS_SELECTED_DISTRIBUTION_QUALIFICATION' else ['SELECTED_DISTRIBUTION_NOT_QUALIFIED']
    if scope.get('minimumOsValidationComplete') is not True: result.append('MINIMUM_OS_NOT_VALIDATED_INCLUDING_MACOS_13')
    if scope.get('installerSemverValidationComplete') is not True: result.append('INSTALLER_SEMVER_UPGRADE_NOT_VALIDATED')
    return result


def require_scope(scope, mode, authorize_draft=False, authorize_publish=False):
    need(scope.get('status') == 'PASS_CURRENT_SCOPE_EVIDENCE' and (scope.get('selectedTargetCandidateReady', scope.get('fiveTargetCandidateReady')) is True),
         'FIVE_NATIVE_TARGETS_AND_ALL_MANDATORY_GATES_REQUIRED')
    if mode == 'draft': need(authorize_draft is True, 'EXPLICIT_DRAFT_AUTHORIZATION_REQUIRED')
    if mode == 'promote':
        need(authorize_publish is True, 'EXPLICIT_PUBLICATION_AUTHORIZATION_REQUIRED')
        need(not promotion_blockers(scope), 'PROMOTION_BLOCKED:' + ','.join(promotion_blockers(scope)))


def verify(root, intake_root, repository, environment, plan=None, mode='plan', authorize_draft=False, authorize_publish=False, client=None):
    root = root.resolve(strict=True); manifest_path = A.owned_file(root, 'candidate.json'); manifest = read(manifest_path)
    source = A.referenced(root, manifest['sourceManifest'], max_bytes=A.CANONICAL.MAX_MANIFEST_BYTES)
    policy = SCOPE.load(repository, source) if (repository / SCOPE.POLICY_PATH).exists() else None
    scope = A.aggregate(root, manifest, policy['targets'] if policy else None)
    if policy:
        scope['releaseQualification'] = SCOPE.qualify(A, root, manifest, scope, policy)
    require_scope(scope, mode, authorize_draft, authorize_publish)
    identity = local_identity(repository, environment.get('GITHUB_REF_NAME'), environment.get('GITHUB_SHA'))
    hosted(environment, identity); common = manifest['candidate']
    need(common['sourceCommit'] == identity['sourceCommit'] and common['version'] == identity['version'], 'ACCEPTED_TAG_VERSION_SOURCE_MISMATCH')
    source = A.referenced(root, manifest['sourceManifest'], max_bytes=A.CANONICAL.MAX_MANIFEST_BYTES)
    need(all(source['files'].get(name) == value for name, value in identity['publisherSourceSha256'].items()), 'PUBLISHER_SOURCE_NOT_ACCEPTED_CANDIDATE')
    binding = intake_binding(root, manifest, intake_root, environment, client)
    header = {'schemaVersion': 1, 'kind': 'XRAY_ACCEPTED_PUBLICATION_PLAN', 'repository': REPOSITORY, **identity,
        'candidateManifestSha256': A.digest(manifest_path), 'intake': binding,
        'evidence': {'status': scope['status'], 'publicationAuthorized': scope['publicationAuthorized'],
            'minimumOsValidationComplete': scope['minimumOsValidationComplete'], 'promotionBlockers': promotion_blockers(scope)},
        'distributionPolicy': 'UNSIGNED_WINDOWS_LINUX_ADHOC_MAC_MANUAL_DMG_NO_DEVELOPER_ID_CLAIM'}
    if policy:
        header['releasePolicy'] = policy
        header['releaseQualification'] = scope['releaseQualification']
        baseline = scope['releaseQualification']['baseline']
        if baseline:
            spec = importlib.util.spec_from_file_location('qualification', repository / 'scripts/app-release/qualification.py')
            qualification = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(qualification)
            need(qualification.select('standard', mode, baseline, common['sourceCommit']) == 'standard',
                 'STANDARD_RELEASE_DELTA_CHANGED')
            if client is not None:
                need(qualification.latest_full(client, baseline) == baseline, 'UNVERIFIED_FULL_RELEASE_BASELINE')
    if plan is not None:
        need({key: value for key, value in plan.items() if key != 'assets'} == header, 'PUBLICATION_PLAN_BINDING_CHANGED')
        verify_derived(root, plan['assets'], identity['version'], identity['releaseDate'], policy['targets'] if policy else None, checksums=policy is not None)
        accepted = {row['name']: row for row in payloads(root, manifest)}
        for row in plan['assets']:
            if row['kind'] == 'payload':
                expected = accepted[row['name']]
                need(all(row.get(key) == value for key, value in expected.items()), 'PLANNED_PAYLOAD_NOT_ACCEPTED_RECEIPT')
    return manifest, header


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('preflight', 'plan', 'draft', 'promote'))
    parser.add_argument('--root', type=Path); parser.add_argument('--intake', type=Path)
    parser.add_argument('--repository', type=Path, default=HERE.parents[3]); parser.add_argument('--node', default='node')
    parser.add_argument('--authorize-draft', action='store_true'); parser.add_argument('--authorize-publish', action='store_true')
    args = parser.parse_args(); environment = os.environ
    if args.mode == 'preflight':
        result = local_identity(args.repository, environment.get('GITHUB_REF_NAME'), environment.get('GITHUB_SHA'))
        hosted(environment, result); print(json.dumps({'status': 'PASS_EXACT_TAG_VERSION_COMMIT', **result})); return 0
    need(args.root and args.intake, 'ACCEPTED_BUNDLE_AND_AUTHENTICATED_INTAKE_REQUIRED')
    root = args.root.resolve(strict=True)
    if args.mode == 'plan':
        manifest, plan = verify(root, args.intake, args.repository, environment)
        plan['assets'] = derive(root, manifest, plan['releaseDate'], node=args.node, checksums='releasePolicy' in plan)
        (root / 'publish/plan.json').write_bytes(canonical(plan))
        verify(root, args.intake, args.repository, environment, plan=plan)
        print(json.dumps({'status': 'PASS_OFFLINE_PUBLICATION_PLAN', 'assets': len(plan['assets']), 'promotionBlockers': plan['evidence']['promotionBlockers']})); return 0
    plan = read(A.owned_file(root, 'publish/plan.json'))
    # Refuse unqualified/unauthorized inputs before constructing any network writer.
    verify(root, args.intake, args.repository, environment, plan, args.mode, args.authorize_draft, args.authorize_publish)
    client = GitHub(environment.get('GH_TOKEN'))
    def admit(mode):
        return verify(root, args.intake, args.repository, environment, plan, mode, args.authorize_draft, args.authorize_publish, client)
    print(json.dumps(execute(client, root, plan, args.mode, admit))); return 0


if __name__ == '__main__':
    try: raise SystemExit(main())
    except Exception as error:
        # No credentials, signed redirect URLs, response bodies or request payloads.
        reason = str(error) if isinstance(error, ValueError) and re.fullmatch('[A-Z0-9_:,./-]+', str(error)) else type(error).__name__
        print(json.dumps({'status': 'BLOCKED_PUBLICATION', 'reasonCode': reason})); raise SystemExit(2)
