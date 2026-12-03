"""Read-only local release-evidence aggregation. Never build, install or publish.

Target receipts are a producer contract, not a new native test framework. They
must be emitted in the existing job after its detailed native gates pass.
"""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import stat

HERE = Path(__file__).resolve().parent
CONTRACT = json.loads((HERE / 'contract.json').read_text(encoding='utf-8'))
SHA256 = re.compile('[0-9a-f]{64}')
MAX_JSON = 2 * 1024 * 1024


def need(condition, code):
    if not condition: raise ValueError(code)


def json_object(pairs):
    value = {}
    for key, item in pairs:
        need(key not in value, 'DUPLICATE_JSON_KEY:' + key); value[key] = item
    return value


def digest(path):
    value = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''): value.update(block)
    return value.hexdigest()


def owned_file(root, name):
    need(isinstance(name, str) and name and '\\' not in name and ':' not in name, 'RELATIVE_BUNDLE_PATH_REQUIRED')
    path = PurePosixPath(name)
    need(not path.is_absolute() and all(part not in ('', '.', '..') for part in name.split('/')), 'BUNDLE_PATH_ESCAPE')
    actual = root
    for part in path.parts:
        actual /= part
        item = actual.lstat()
        need(not stat.S_ISLNK(item.st_mode) and not getattr(item, 'st_file_attributes', 0) & 0x400, 'BUNDLE_LINK_OR_REPARSE_POINT')
    need(actual.is_file() and actual.resolve().is_relative_to(root), 'REGULAR_OWNED_FILE_REQUIRED')
    return actual


def referenced(root, reference, as_json=True):
    need(isinstance(reference, dict) and SHA256.fullmatch(reference.get('sha256', '')), 'EVIDENCE_SHA256_REQUIRED')
    path = owned_file(root, reference.get('path'))
    if not as_json:
        need(digest(path) == reference['sha256'], 'EVIDENCE_BYTES_CHANGED:' + reference['path'])
        return path
    need(path.stat().st_size <= MAX_JSON, 'BOUNDED_JSON_REQUIRED')
    data = path.read_bytes(); need(len(data) <= MAX_JSON, 'BOUNDED_JSON_REQUIRED')
    need(hashlib.sha256(data).hexdigest() == reference['sha256'], 'EVIDENCE_BYTES_CHANGED:' + reference['path'])
    return json.loads(data.decode('utf-8'), object_pairs_hook=json_object)


def fingerprint(value):
    need(set(value) == set(CONTRACT['fingerprintFields']) and all(SHA256.fullmatch(item) for item in value.values()), 'COMPLETE_CANDIDATE_FINGERPRINT_REQUIRED')
    return value


def requirement_status(spec, name):
    if name in ('product', 'installation', 'runtime'): return 'status', spec[name + 'Status']
    return 'result', 'PASS_APPLICATION_PACKAGE_ROUNDTRIP' if name == 'data-roundtrip' else 'PASS_PLATFORM_DISABLED_ROUNDTRIP'


def validate_runtime_reports(root, proof, receipt):
    """Recheck concrete completion/binding, leaving detailed oracles in native jobs."""
    startup = referenced(root, proof['startupReport'])
    need(startup.get('status') == 'PASS_PACKAGED_MULTIZEN_SMOKE' and startup['executableSha256'] == receipt['subject']['executableSha256']
         and len(startup['checks']) == 3 and all(row['passed'] is True for row in startup['checks']), 'ACTUAL_STARTUP_EVIDENCE_REQUIRED')
    native = next((row['runtime'] for row in startup['checks'] if 'runtime' in row), None)
    need(native is not None, 'ACTUAL_STARTUP_RUNTIME_OBSERVATION_MISSING')
    need(native['packaged'] is True and native['electron'] == CONTRACT['toolchain']['electron']
         and native['abi'] == CONTRACT['toolchain']['electronAbi'] and native['platformKey'] == receipt['platformKey'], 'ACTUAL_EMBEDDED_RUNTIME_MISMATCH')
    installation = referenced(root, receipt['requirements']['installation']['rawReport'])
    environment = referenced(root, receipt['environmentEvidence'])
    candidate = referenced(root, receipt['candidateEvidence'])
    need(set(proof['matrices']) == {'ordinary', 'shared'}, 'BOTH_REAL_BROWSER_MATRICES_REQUIRED')
    for kind, expected_count in CONTRACT['runtimeMatrixChecks'].items():
        matrix = referenced(root, proof['matrices'][kind])
        need(matrix.get('result') == 'PASS' and matrix['platformKey'] == receipt['platformKey'] and matrix['packaged'] is True
             and matrix['appVersion'] == receipt['candidate']['version']
             and len(matrix['checks']) == len(set(matrix['checks'])) == expected_count
             and matrix['cleanupErrors'] == [] and matrix['pageErrors'] == [], 'RAW_BROWSER_MATRIX_INCOMPLETE:' + kind)
        for field, value in receipt['subject'].items():
            if field != 'packagedSqliteSha256': need(matrix['candidate'].get(field) == value, 'BROWSER_MATRIX_USES_ANOTHER_PAYLOAD')
        need(matrix['sourceSha256']['scripts/test-network-app.mjs'] == environment['sourceSha256']['apps/desktop/scripts/test-network-app.mjs'], 'BROWSER_HARNESS_SOURCE_CHANGED')
        if receipt['platformKey'].startswith('darwin-'):
            executable = installation['installed']['dmg' if kind == 'ordinary' else 'zip']['executable']
        elif receipt['platformKey'].startswith('linux-'):
            executable = installation['mountIdentity']['mountpoint'] + '/' + PurePosixPath(candidate['executable']).name
        else: executable = installation['installed']['executable']
        need(matrix['applicationExecutable'].removeprefix('<repo>/') == executable.removeprefix('<repo>/'), 'MATRIX_DID_NOT_RUN_INSTALLED_CANDIDATE')
        need(matrix['isolation']['userDataVerified'] is True and matrix['isolation']['sessionDataVerified'] is True
             and matrix['isolation']['userProfilesReused'] is False, 'REAL_MATRIX_ISOLATION_REQUIRED')
        need({row['engine'] for row in matrix['browserProcesses']} == {'cloakbrowser', 'camoufox'}, 'BOTH_REAL_ENGINES_REQUIRED')
        for field in ('applicationCleanup', 'productCleanup', 'browserCleanup'):
            cleanup = matrix[field]
            need(cleanup['confirmed'] is True and cleanup['roles'] and not cleanup.get('forced')
                 and all(row['observation']['status'] in ('missing', 'different', 'same-stopped')
                         and (not row.get('port') or row.get('portBindable') is True) for row in cleanup['roles']), 'OBSERVED_RUNTIME_CLEANUP_REQUIRED')


def validate_requirement(root, name, proof, receipt, spec, artifact_hashes):
    need(proof.get('status') == 'PASS', 'REQUIREMENT_NOT_PASSED:' + name)
    need(proof['sourceCommit'] == receipt['candidate']['sourceCommit'] and proof['run'] == receipt['run']
         and proof['subject'] == receipt['subject'] and proof['artifactSha256'] == artifact_hashes,
         'REQUIREMENT_USES_ANOTHER_BUILD:' + name)
    need(proof['cleanupConfirmed'] is True, 'REQUIREMENT_CLEANUP_UNCONFIRMED:' + name)
    raw = referenced(root, proof['rawReport'])
    field, expected = requirement_status(spec, name)
    need(raw.get(field) == expected, 'RAW_PRODUCT_GATE_NOT_PASSED:' + name)
    if 'cleanupErrors' in raw: need(raw['cleanupErrors'] == [], 'RAW_CLEANUP_ERRORS:' + name)
    if name in ('product', 'runtime'):
        need(raw.get('sourceCommit') == receipt['candidate']['sourceCommit'] and raw.get('platformKey') == receipt['platformKey']
             and raw.get('runId') == receipt['run']['id'] and raw.get('runAttempt') == receipt['run']['attempt'], 'RAW_NATIVE_RUN_MISMATCH')
        need(raw.get('checks') and all(row.get('passed') is True for row in raw['checks']), 'RAW_NATIVE_CHECKS_INCOMPLETE')
    if name == 'installation':
        need(raw.get('sourceCommit') == receipt['candidate']['sourceCommit'] and raw.get('platformKey') == receipt['platformKey'], 'INSTALLATION_SOURCE_MISMATCH')
        if receipt['platformKey'].startswith('darwin-'): need(raw['artifactSha256'] == artifact_hashes, 'INSTALLED_ARCHIVES_DIFFER')
        elif receipt['platformKey'].startswith('linux-'): need(raw['artifactSha256'] == artifact_hashes['appimage'], 'INSTALLED_APPIMAGE_DIFFERS')
        else: need(raw['installed']['installerSha256'] == artifact_hashes['nsis'], 'INSTALLED_NSIS_DIFFERS')
    if name == 'runtime' and receipt['platformKey'].startswith('linux-'):
        need(raw.get('mountedTwoBrowserAcceptance') is True and raw.get('artifactSha256') == artifact_hashes['appimage']
             and raw.get('ordinaryMatrixPassed') is True and raw.get('sharedMatrixPassed') is True, 'FULL_MOUNTED_MATRICES_REQUIRED')
    if name == 'runtime': validate_runtime_reports(root, proof, receipt)
    if name == 'data-roundtrip':
        need(proof['scenario'] == spec['roundTripScenario'] and raw.get('dataReusedWithoutReset') is True
             and raw.get('databaseEditedByHarness') is False, 'REAL_PACKAGE_ROUNDTRIP_REQUIRED')
        a, b = raw['inputs']['baseline'], raw['inputs']['candidate']
        need(a['package']['appAsarSha256'] != b['package']['appAsarSha256'] and a['package']['mainSha256'] != b['package']['mainSha256']
             and a['provenance']['sourceCommit'] != b['provenance']['sourceCommit'] == receipt['candidate']['sourceCommit']
             and b['package']['version'] == receipt['candidate']['version'], 'GENUINE_DISTINCT_BASELINE_REQUIRED')
        for key, value in receipt['subject'].items():
            need(b['package'].get('manifestSha256' if key == 'runtimeManifestSha256' else key) == value, 'COMPATIBILITY_CANDIDATE_DIFFERS')
    if name == 'platform-disabled':
        need(proof['scenario'] == 'B-D-B' and raw.get('buildTimePolicyVariant') is True
             and raw.get('environmentOverrideUsed') is False and raw.get('databaseEditedByHarness') is False,
             'REAL_DISABLED_POLICY_VARIANT_REQUIRED')
    return {'status': 'PASS', 'rawReportSha256': proof['rawReport']['sha256'], 'rawResult': expected}


def validate_target(root, target, receipt, common, published_names):
    spec = CONTRACT['targets'][target]
    need(receipt.get('kind') == 'XRAY_NATIVE_RELEASE_RECEIPT' and receipt['platformKey'] == target, 'NATIVE_TARGET_RECEIPT_REQUIRED')
    need(receipt['candidate'] == common, 'SOURCE_TOOLCHAIN_OR_VERSION_MISMATCH')
    subject = fingerprint(receipt['subject'])
    run = receipt['run']
    need(run['workflow'] == spec['workflow'] and re.fullmatch('[1-9][0-9]*', run['id'])
         and re.fullmatch('[1-9][0-9]*', run['attempt']) and isinstance(run['job'], str) and run['job'], 'NATIVE_JOB_IDENTITY_REQUIRED')
    run_record = referenced(root, receipt['runEvidence'])
    need(str(run_record['id']) == run['id'] and str(run_record['run_attempt']) == run['attempt']
         and run_record['head_sha'] == common['sourceCommit'] and run_record['repository']['full_name'] == CONTRACT['repository'],
         'ACTUAL_GITHUB_RUN_MISMATCH')
    native = receipt['native']
    need(native['system'] == spec['system'] and native['machine'] == spec['machine'] and native['emulated'] is False
         and isinstance(native['osVersion'], str) and native['osVersion'], 'REAL_NATIVE_MACHINE_REQUIRED')
    environment = referenced(root, receipt['environmentEvidence'])
    need(environment['sourceCommit'] == common['sourceCommit'] and environment['platformKey'] == target
         and environment['runId'] == run['id'] and environment['runAttempt'] == run['attempt'], 'NATIVE_ENVIRONMENT_IDENTITY_MISMATCH')
    need(environment['node'] == {'version': 'v' + common['toolchain']['node'], 'platform': target.split('-')[0],
                                'arch': target.split('-')[1], 'abi': '127'}, 'ACTUAL_NODE_TOOLCHAIN_MISMATCH')
    need(environment['system'] == native['system'] and environment['machine'] == native['machine']
         and environment['osRelease'] == native['osVersion'], 'NATIVE_OS_OBSERVATION_MISMATCH')
    candidate = referenced(root, receipt['candidateEvidence'])
    need(candidate['sourceCommit'] == common['sourceCommit'] and candidate['platformKey'] == target
         and {key: candidate[key] for key in subject} == subject, 'ACTUAL_CANDIDATE_RECEIPT_MISMATCH')
    artifacts = receipt['artifacts']; roles = [item['role'] for item in artifacts]
    need(len(roles) == len(set(roles)) and set(roles) == set(spec['artifactRoles']), 'EXACT_DISTRIBUTION_ARTIFACTS_REQUIRED')
    artifact_hashes = {}
    for item in artifacts:
        path = referenced(root, item, as_json=False)
        need(type(item['bytes']) is int and item['bytes'] > 0 and path.stat().st_size == item['bytes'], 'ACTUAL_ARTIFACT_SIZE_MISMATCH')
        need(item['name'] == path.name and item['name'].casefold() not in published_names, 'PUBLIC_ASSET_NAME_COLLISION')
        need(item['payload'] == subject, 'ARCHIVE_PAYLOAD_IS_ANOTHER_CANDIDATE')
        published_names.add(item['name'].casefold()); artifact_hashes[item['role']] = item['sha256']
    trust = receipt['distributionTrust']
    need(trust['mode'] == ('adhoc' if target.startswith('darwin-') else 'unsigned')
         and trust['developerIdNotarized'] is False and trust['authenticodeTrusted'] is False, 'CURRENT_DISTRIBUTION_TRUST_SCOPE_CHANGED')
    need(set(receipt['requirements']) == set(CONTRACT['requirements']), 'COMPLETE_ACCEPTANCE_REQUIREMENTS_REQUIRED')
    checks, failures = {}, []
    for name in CONTRACT['requirements']:
        try: checks[name] = validate_requirement(root, name, receipt['requirements'][name], receipt, spec, artifact_hashes)
        except (ValueError, KeyError, TypeError, OSError, AttributeError, StopIteration) as error:
            checks[name] = {'status': 'BLOCKED', 'reason': str(error)}; failures.append(name)
    return {'platformKey': target, 'status': 'PASS' if not failures else 'BLOCKED', 'run': run, 'native': native,
            'subject': subject, 'artifactSha256': artifact_hashes, 'requirements': checks, 'blockedRequirements': failures}


def aggregate(root, manifest):
    root = Path(root).resolve(strict=True)
    rows = []; fatal = None
    try:
        need(isinstance(manifest, dict) and manifest.get('schemaVersion') == 1 and manifest.get('kind') == 'XRAY_RELEASE_CANDIDATE', 'CANDIDATE_MANIFEST_REQUIRED')
        common = manifest['candidate']
        need(common['gitObjectFormat'] in ('sha1', 'sha256') and re.fullmatch('[0-9a-f]{' + ('40' if common['gitObjectFormat'] == 'sha1' else '64') + '}', common['sourceCommit']), 'EXACT_GIT_OBJECT_REQUIRED')
        need(common['toolchain'] == CONTRACT['toolchain'] and re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?', common['version']), 'PINNED_RELEASE_TOOLCHAIN_REQUIRED')
        source = referenced(root, manifest['sourceManifest'])
        need(source['sourceCommit'] == common['sourceCommit'] and source['files']
             and all(SHA256.fullmatch(value) for value in source['files'].values())
             and common['canonicalSourceManifestSha256'] == manifest['sourceManifest']['sha256'], 'CANONICAL_SOURCE_MANIFEST_REQUIRED')
        referenced(root, manifest['lockfile'], as_json=False)
        need(common['lockfileSha256'] == manifest['lockfile']['sha256'], 'FROZEN_LOCKFILE_REQUIRED')
        receipts = manifest['targets']
        need(set(receipts) == set(CONTRACT['targets']), 'ALL_FIVE_TARGETS_REQUIRED')
        published_names = set()
        for target in CONTRACT['targets']:
            try: rows.append(validate_target(root, target, referenced(root, receipts[target]), common, published_names))
            except (ValueError, KeyError, TypeError, OSError, AttributeError) as error: rows.append({'platformKey': target, 'status': 'BLOCKED', 'reason': str(error)})
    except (ValueError, KeyError, TypeError, OSError, AttributeError) as error: fatal = str(error)
    observed = {row['platformKey'] for row in rows}
    for target in CONTRACT['targets']:
        if target not in observed: rows.append({'platformKey': target, 'status': 'BLOCKED', 'reason': fatal or 'TARGET_NOT_ASSESSED'})
    ready = fatal is None and len(rows) == 5 and all(row['status'] == 'PASS' for row in rows)
    common = manifest.get('candidate', {}) if isinstance(manifest, dict) else {}
    return {'schemaVersion': 1, 'status': 'PASS_CURRENT_SCOPE_EVIDENCE' if ready else 'BLOCKED_RELEASE_EVIDENCE',
            'fiveTargetCandidateReady': ready, 'minimumOsValidationComplete': False, 'publicationAuthorized': False,
            'sourceCommit': common.get('sourceCommit') if isinstance(common, dict) else None, 'platforms': rows, 'fatalError': fatal,
            'inputManifestCanonicalSha256': hashlib.sha256(json.dumps(manifest, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest(),
            'minimumMacOS': CONTRACT['minimumMacOS'], 'contractSha256': digest(HERE / 'contract.json'),
            'scope': 'Local bytes and producer receipt binding only. Detailed native test oracles, authenticated artifact intake, minimum OS and publication authority remain separate.'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True); parser.add_argument('--manifest', required=True)
    parser.add_argument('--output', type=Path)
    options = parser.parse_args()
    path = owned_file(options.root.resolve(strict=True), options.manifest)
    need(path.stat().st_size <= MAX_JSON, 'BOUNDED_JSON_REQUIRED')
    result = aggregate(options.root, json.loads(path.read_text(encoding='utf-8'), object_pairs_hook=json_object))
    text = json.dumps(result, indent=2, ensure_ascii=False) + '\n'
    if options.output:
        with options.output.open('x', encoding='utf-8') as stream: stream.write(text)
    print(text, end='')
    return 0 if result['fiveTargetCandidateReady'] else 2


if __name__ == '__main__': raise SystemExit(main())
