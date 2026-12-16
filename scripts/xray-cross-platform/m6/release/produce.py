"""Retain exact tested distribution bytes and adapt existing native raw reports.

No build, install, network, publishing, or product execution. Missing evidence
produces an explicit incomplete receipt. Authenticated API intake is external.
"""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import stat

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location('release_producer_aggregate', HERE / 'aggregate.py')
A = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(A)
C = A.CANONICAL
need = A.need


def read(path, maximum=A.MAX_JSON):
    need(path.stat().st_size <= maximum, 'BOUNDED_JSON_REQUIRED')
    data = path.read_bytes(); need(len(data) <= maximum, 'BOUNDED_JSON_REQUIRED')
    return json.loads(data.decode('utf-8'), object_pairs_hook=A.json_object)


def regular(path):
    path = Path(path).absolute()
    for entry in [*reversed(path.parents), path]:
        item = entry.lstat()
        need(not stat.S_ISLNK(item.st_mode) and not getattr(item, 'st_file_attributes', 0) & 0x400, 'SOURCE_LINK_OR_REPARSE_POINT')
    need(path.is_file(), 'REGULAR_INPUT_FILE_REQUIRED')
    return path


def stable_copy(source, destination, expected=None, limit=None):
    source = regular(source); before = source.stat()
    need(before.st_size > 0 and (limit is None or before.st_size <= limit), 'INPUT_SIZE_INVALID')
    destination.parent.mkdir(parents=True, exist_ok=True)
    value = hashlib.sha256()
    with source.open('rb') as incoming, destination.open('xb') as outgoing:
        held = incoming.fileno()
        import os
        current = os.fstat(held)
        need((before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) ==
             (current.st_dev, current.st_ino, current.st_size, current.st_mtime_ns), 'INPUT_CHANGED_BEFORE_COPY')
        for block in iter(lambda: incoming.read(1024 * 1024), b''): value.update(block); outgoing.write(block)
    after = source.stat(); checksum = value.hexdigest()
    need((before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) ==
         (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns), 'INPUT_CHANGED_DURING_COPY')
    need(destination.stat().st_size == before.st_size and A.digest(destination) == checksum, 'RETAINED_BYTES_CHANGED')
    need(expected is None or checksum == expected, 'UNTESTED_DISTRIBUTION_BYTES')
    return checksum


def layout(target):
    linux = target.startswith('linux-'); mac = target.startswith('darwin-')
    return {'product': 'm5-gate.json' if linux else 'gate.json',
        'installation': 'appimage/mounted-smoke.json' if linux else 'installation/evidence.json' if mac else 'windows-installation/evidence.json',
        'runtime': 'appimage/product-matrices.json' if linux else 'gate.json',
        'startup': 'appimage/product-smoke.json' if linux else 'product-smoke.json',
        'ordinary': 'appimage/matrices/product/product.json' if linux else 'product/product.json',
        'shared': 'appimage/matrices/shared/shared.json' if linux else 'shared/shared.json'}


def installed_hashes(target, report, subject):
    spec = A.CONTRACT['targets'][target]
    need(report['status'] in spec.get('installationStatuses', [spec['installationStatus']]) and report['cleanupErrors'] == [], 'INSTALLATION_NOT_ACCEPTED')
    need(all(row['passed'] is True for row in report['checks']) and report['checks'], 'INSTALLATION_CHECKS_INCOMPLETE')
    if target.startswith('linux-'):
        need(report['sourcePackageUnchanged'] is True and all(report[key]['confirmed'] is True for key in ('mountCleanup', 'harnessCleanup', 'productCleanup'))
             and not report['mountCleanup']['forcedUnmount'] and not report['productCleanup'].get('forced'), 'MOUNTED_INSTALLATION_CLEANUP_UNCONFIRMED')
        return {'appimage': report['artifactSha256']}
    need(report['sourceAppUnchanged'] is True, 'INSTALLED_SOURCE_CHANGED')
    installed = report['installed']
    if target.startswith('darwin-'):
        need(report['dmgCleanup']['confirmed'] is True and report['dmgCleanup']['forceUsed'] is False, 'DMG_CLEANUP_UNCONFIRMED')
        for role in ('dmg', 'zip'):
            need({key: installed[role][key] for key in subject} == subject
                 and installed[role]['artifactSha256'] == report['artifactSha256'][role], 'INSTALLED_ARCHIVE_PAYLOAD_DIFFERS')
        return report['artifactSha256']
    need({key: installed[key] for key in subject} == subject and report['producer']['sourceCandidateUnmodified'] is True
         and report['producer']['publish'] == 'never' and report['producer']['installerSha256'] == installed['installerSha256'], 'NSIS_INSTALLED_PAYLOAD_DIFFERS')
    return {'nsis': installed['installerSha256']}


def validate_api(run, job, environment, target):
    spec = A.CONTRACT['targets'][target]
    need(str(run['id']) == environment['runId'] and str(run['run_attempt']) == environment['runAttempt']
         and run['head_sha'] == environment['sourceCommit'] and run['repository']['full_name'] == A.CONTRACT['repository'], 'AUTHENTICATED_RUN_IDENTITY_MISMATCH')
    invocation = A.workflow_invocation(run, target, environment['sourceCommit'])
    need(type(job['id']) is int and job['id'] > 0 and str(job['run_id']) == environment['runId']
         and str(job['run_attempt']) == environment['runAttempt'] and job['head_sha'] == environment['sourceCommit']
         and A.matching_job_name(job['name'], target, invocation) and job['runner_name'], 'NATIVE_JOB_IDENTITY_MISMATCH')
    # A job may still be in progress while this producer is running. Its
    # conclusion never decides product acceptance; raw native gates do.
    return {'workflow': spec['workflow'], 'id': environment['runId'], 'attempt': environment['runAttempt'],
            'job': job['name'], 'jobId': job['id'], 'jobKey': 'linux-product' if target.startswith('linux-') else 'product', 'invocation': invocation}


class Producer:
    def __init__(self, repository, reports, output, target, artifacts=None, run_record=None, job_record=None,
                 roundtrip=None, disabled=None, disabled_preparation=None, installer_roundtrip=None, mac_keychain=None,
                 mac_keychain_closure=None):
        self.repository, self.reports, self.output = Path(repository).resolve(strict=True), Path(reports).resolve(strict=True), Path(output).absolute()
        need(target in A.CONTRACT['targets'], 'EXPLICIT_RELEASE_TARGET_REQUIRED')
        need(not self.output.exists(), 'NEW_RELEASE_BUNDLE_REQUIRED')
        self.target, self.spec, self.paths = target, A.CONTRACT['targets'][target], layout(target)
        self.artifacts = artifacts or {}; self.run_record, self.job_record = run_record, job_record
        self.roundtrip = Path(roundtrip).resolve(strict=True) if roundtrip else None
        self.disabled = Path(disabled).resolve(strict=True) if disabled else None
        self.disabled_preparation = Path(disabled_preparation).resolve(strict=True) if disabled_preparation else None
        self.installer_roundtrip = Path(installer_roundtrip).resolve(strict=True) if installer_roundtrip else None
        self.mac_keychain = Path(mac_keychain).resolve(strict=True) if mac_keychain else None
        self.mac_keychain_closure = Path(mac_keychain_closure).resolve(strict=True) if mac_keychain_closure else None
        self.refs = {}; self.blockers = []; self.output.mkdir(parents=True)

    def put(self, name, value):
        path = self.output / name; path.parent.mkdir(parents=True, exist_ok=True)
        with path.open('xb') as stream: stream.write((json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + '\n').encode('utf-8'))
        return {'path': name, 'sha256': A.digest(path)}

    def keep(self, path, name, maximum=A.MAX_JSON):
        path = regular(path)
        need(path.stat().st_size <= maximum, 'BOUNDED_JSON_REQUIRED')
        if name in self.refs:
            need(A.digest(path) == self.refs[name]['sha256'], 'RAW_SOURCE_CHANGED'); return self.refs[name]
        # Parse before retention; retain original bytes, not reserialized JSON.
        read(path, maximum)
        checksum = stable_copy(path, self.output / name, limit=maximum)
        self.refs[name] = {'path': name, 'sha256': checksum}; return self.refs[name]

    def raw(self, relative): return self.keep(A.owned_file(self.reports, relative), 'raw/product/' + relative)

    def keep_text(self, path, name, limit):
        path = regular(path)
        checksum = stable_copy(path, self.output / name, limit=limit)
        self.refs[name] = {'path': name, 'sha256': checksum}
        return self.refs[name]

    def installer_proof(self, proof, candidate):
        directory = self.installer_roundtrip
        need(self.target == 'win32-x64' and directory is not None, 'WINDOWS_INSTALLER_EVIDENCE_NOT_PROVIDED')
        prefix = 'raw/installer-semver/'
        def keep(name): return self.keep(A.owned_file(directory, name), prefix + name)
        for field, name in {'gateReport': 'gate.json', 'rawReport': 'runtime.json', 'preparationReport': 'preparation.json',
                            'environmentReport': 'environment.json', 'finalSessionReport': 'final-session.json',
                            'admissionReport': 'admission.json', 'baselineBuildReport': 'a-source-build.json'}.items():
            proof[field] = keep(name)
        proof['inputs'] = {'A': keep('a-input.json'), 'B': keep('b-immutable-input.json')}
        proof['inventories'] = {key: keep(name + '-inventory.json') for key, name in
                                [('A', 'a-source'), ('B', 'b-source'), ('oldBefore', 'old-a-before'), ('oldAfter', 'old-a-after')]}
        proof['ciphertextReports'] = {name: keep(name + '-ciphertext.json') for name in A.INSTALLER.STAGES}
        proof['originalBaselineBuildReport'] = self.keep(A.owned_file(self.repository,
            'scripts/xray-cross-platform/m6/compatibility/evidence/windows-baseline/baseline-build.json'), prefix + 'original-baseline-build.json')
        proof['m4InstallationReport'] = self.raw(self.paths['installation'])
        proof['builderConfigurationFile'] = self.keep(A.owned_file(self.repository, candidate['nsisInstaller']['config']), prefix + 'builder.json')
        need(self.roundtrip is not None and self.disabled is not None, 'WINDOWS_INSTALLER_PREREQUISITES_MISSING')
        proof['prerequisiteGates'] = {'product': self.raw(self.paths['product']),
            'dataRoundtrip': self.keep(A.owned_file(self.roundtrip, 'gate.json'), 'raw/data-roundtrip/gate.json'),
            'platformDisabled': self.keep(A.owned_file(self.disabled, 'gate.json'), 'raw/platform-disabled/gate.json')}
        return proof

    def blocked(self, stage, error):
        row = {'stage': stage, 'reason': str(error)}; self.blockers.append(row); return row

    def mac_keychain_proof(self):
        need(self.mac_keychain is not None, 'MAC_PREPROVISIONED_KEYCHAIN_PROOF_NOT_PROVIDED')
        proof = read(A.owned_file(self.mac_keychain, 'proof.json')); A.MAC_KEYCHAIN.shape(proof)
        def keep(value, parent=''):
            if isinstance(value, list): return [keep(x, parent) for x in value]
            if isinstance(value, dict):
                if 'path' in value and 'sha256' in value:
                    path = A.referenced(self.mac_keychain, value, as_json=False)
                    name = 'raw/mac-keychain/' + value['path']
                    return self.keep_text(path, name, A.MAX_JSON) if parent == 'commandLogs' else self.keep(path, name)
                return {k: keep(v, 'commandLogs' if parent == 'commandLogs' or k == 'commandLogs' else k) for k, v in value.items()}
            return value
        return keep(proof)

    def mac_keychain_closure_proof(self):
        need(self.mac_keychain_closure is not None and self.mac_keychain is not None, 'MAC_K3_CLOSURE_ORIGINALS_NOT_PROVIDED')
        prefix = 'raw/mac-keychain-closure/'
        admission = A.MAC_KEYCHAIN_CLOSURE.read_document(
            A.owned_file(self.mac_keychain_closure, 'admission.json'), A.MAC_KEYCHAIN_CLOSURE.limit('admission.json'), A)
        files = {name: self.keep_text(A.owned_file(self.mac_keychain_closure, name), prefix + name,
                                      A.MAC_KEYCHAIN_CLOSURE.limit(name)) for name in A.MAC_KEYCHAIN_CLOSURE.required_files(admission)}
        original = self.keep(A.owned_file(self.mac_keychain, 'proof.json'), 'raw/mac-keychain/proof.json')
        return {'schemaVersion': 1, 'kind': 'M6_MAC_BUSINESS_CLOSURE_RETAINED', 'files': files, 'businessProof': original}

    def execute(self):
        implementation = None
        report = {'schemaVersion': 1, 'kind': 'XRAY_NATIVE_RELEASE_RECEIPT', 'platformKey': self.target,
                  'status': 'INCOMPLETE_NATIVE_RELEASE_RECEIPT', 'artifacts': [], 'requirements': {}, 'blockers': self.blockers,
                  'publicationAuthorized': False, 'minimumMacOS': A.CONTRACT['minimumMacOS']}
        try:
            environment_ref = self.raw('environment.json'); environment = A.referenced(self.output, environment_ref)
            candidate_ref = self.raw('candidate.json'); candidate = A.referenced(self.output, candidate_ref)
            need(environment['status'] == 'PASS_NATIVE_IDENTITY' and environment['platformKey'] == self.target
                 and candidate['platformKey'] == self.target and candidate['sourceCommit'] == environment['sourceCommit'], 'EXACT_NATIVE_CANDIDATE_REQUIRED')
            subject = A.fingerprint({key: candidate[key] for key in A.CONTRACT['fingerprintFields']})
            source, inputs = C.source_manifest(self.repository, environment['sourceCommit'])
            binding = C.validate_checkout(environment, source)
            implementation = {name: A.digest(HERE / name) for name in A.IMPLEMENTATION_FILES}
            try:
                C.validate_checkout({**environment, 'sourceSha256': {'scripts/xray-cross-platform/m6/release/' + name: value for name, value in implementation.items()}}, source)
            except Exception as error: self.blocked('producer-source', error)
            need(len((json.dumps(source, ensure_ascii=False, sort_keys=True, indent=2) + '\n').encode('utf-8')) <= A.MAX_SOURCE_MANIFEST,
                 'CANONICAL_SOURCE_MANIFEST_TOO_LARGE')
            source_ref = self.put('source-manifest.json', source)
            lock = self.output / 'yarn.lock'; lock.write_bytes(inputs['yarn.lock']); lock_ref = {'path': 'yarn.lock', 'sha256': A.digest(lock)}
            package = json.loads(inputs['apps/desktop/package.json']); package_root = json.loads(inputs['package.json'])
            need(package_root['packageManager'] == 'yarn@4.5.0', 'CANONICAL_YARN_PIN_CHANGED')
            common = {'sourceCommit': environment['sourceCommit'], 'gitObjectFormat': source['gitObjectFormat'], 'version': package['version'],
                'toolchain': A.CONTRACT['toolchain'], 'canonicalSourceManifestSha256': source_ref['sha256'], 'lockfileSha256': lock_ref['sha256']}
            report.update(candidate=common, subject=subject, sourceManifest=source_ref, lockfile=lock_ref,
                sourceBindingEvidence=self.put('source-binding.json', binding), environmentEvidence=environment_ref, candidateEvidence=candidate_ref,
                native={'system': environment['system'], 'machine': environment['machine'], 'osVersion': environment['osRelease'], 'emulated': False},
                run={'workflow': self.spec['workflow'], 'id': environment['runId'], 'attempt': environment['runAttempt'], 'job': '<unverified>'})
            toolchain_ref = self.raw('toolchain.json'); toolchain = A.referenced(self.output, toolchain_ref)
            for raw, pinned in [('buildNode', 'node'), ('yarn', 'yarn'), ('electronBuilder', 'electronBuilder'), ('electron', 'electron'), ('requiredElectronAbi', 'electronAbi'), ('sqlite', 'appSqlite')]:
                need(toolchain[raw] == common['toolchain'][pinned], 'NATIVE_TOOLCHAIN_CHANGED:' + raw)
            report['toolchainEvidence'] = toolchain_ref
            need(environment['node'] == {'version': 'v22.23.5', 'platform': self.target.split('-')[0], 'arch': self.target.split('-')[1], 'abi': '127'}
                 and environment['system'] == self.spec['system'] and environment['machine'] == self.spec['machine'], 'NATIVE_MACHINE_OR_NODE_MISMATCH')
            try:
                need(self.run_record is not None and self.job_record is not None, 'AUTHENTICATED_RUN_AND_JOB_RECORDS_MISSING')
                report['runEvidence'] = self.keep(self.run_record, 'provenance/run.json')
                report['jobEvidence'] = self.keep(self.job_record, 'provenance/job.json')
                report['run'] = validate_api(A.referenced(self.output, report['runEvidence']), A.referenced(self.output, report['jobEvidence']), environment, self.target)
            except Exception as error: self.blocked('native-job-provenance', error)
            entry_ref = self.raw('package/entry-receipt.json'); package_ref = self.raw('package/package-receipt.json')
            entry, packaged = A.referenced(self.output, entry_ref), A.referenced(self.output, package_ref)
            need(entry['status'] == 'PASS_PACKAGE_ENTRY' and entry['target'] == self.target and entry['publish'] == 'never'
                 and packaged['status'] == 'VERIFIED_PACKAGE_RESOURCES' and packaged['platformKey'] == self.target
                 and packaged['sourceCommit'] == common['sourceCommit'], 'ORIGINAL_UNIFIED_PACKAGE_REQUIRED')
            mode = 'ad-hoc' if self.target.startswith('darwin-') else 'none'
            need(packaged['signingMode'] == mode and packaged['runtime']['signing']['mode'] == mode, 'ACTUAL_DISTRIBUTION_TRUST_CHANGED')
            report['distributionTrust'] = {'mode': 'adhoc' if mode == 'ad-hoc' else 'unsigned', 'developerIdNotarized': False,
                                         'authenticodeTrusted': False, 'packageEvidence': package_ref}
            report['packagedUpdater'] = {
                'configurationFile': self.keep_text(A.owned_file(self.reports, 'package/app-update.yml'), 'raw/product/package/app-update.yml', 32768),
                'inspectionReport': self.raw('package/updater-config.json'),
                'productGateReport': self.raw(self.paths['product']), 'packageEntryReport': entry_ref}
            report['packagedUpdaterValidation'] = A.UPDATER.validate(self.output, report['packagedUpdater'], report, source)
            installation_ref = self.raw(self.paths['installation']); installation = A.referenced(self.output, installation_ref)
            need(installation['sourceCommit'] == common['sourceCommit'] and installation['platformKey'] == self.target, 'INSTALLATION_SOURCE_CHANGED')
            hashes = installed_hashes(self.target, installation, subject)
            need(set(hashes) == set(self.spec['artifactRoles']) and all(A.SHA256.fullmatch(value) for value in hashes.values()), 'EXACT_TESTED_ARCHIVE_HASHES_REQUIRED')
            report['testedArtifactSha256'] = hashes
            need(not set(self.artifacts) - set(hashes), 'UNDECLARED_DISTRIBUTION_ROLE')
            installer_admitted = self.target != 'win32-x64'
            if not installer_admitted:
                proof = {'status': 'NOT_RUN', 'sourceCommit': common['sourceCommit'], 'run': report['run'], 'subject': subject,
                         'artifactSha256': hashes, 'cleanupConfirmed': False}
                report['requirements']['installer-semver'] = proof
                try:
                    self.installer_proof(proof, candidate)
                    proof['preRetentionValidation'] = A.INSTALLER.validate_reports(self.output, proof, report, source)
                    installer_admitted = True
                except Exception as error:
                    proof.update(status='INCOMPLETE', reason=str(error)); self.blocked('installer-before-retention', error)
            for role in hashes:
                try:
                    need(installer_admitted, 'ORIGINAL_INSTALLED_B_RESTORATION_NOT_ACCEPTED_NO_BINARY_RETAINED')
                    need(role in self.artifacts, 'TESTED_DISTRIBUTION_BYTES_NOT_RETAINED:' + role)
                    extension = {'nsis': 'exe', 'dmg': 'dmg', 'zip': 'zip', 'appimage': 'AppImage'}[role]
                    need(re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?', common['version']), 'SAFE_RELEASE_VERSION_REQUIRED')
                    name = 'MultiZen-' + common['version'] + '-' + self.target + ('-setup' if role == 'nsis' else '') + '.' + extension
                    destination = self.output / 'assets' / name
                    # Check before opening a destination, then verify the copy
                    # and source identity again. No repackaging is available.
                    need(A.digest(regular(self.artifacts[role])) == hashes[role], 'UNTESTED_DISTRIBUTION_BYTES')
                    checksum = stable_copy(self.artifacts[role], destination, hashes[role])
                    report['artifacts'].append({'role': role, 'name': name, 'path': destination.relative_to(self.output).as_posix(),
                        'sha256': checksum, 'bytes': destination.stat().st_size, 'payload': subject})
                except Exception as error: self.blocked('artifact:' + role, error)
            if self.target.startswith('darwin-'):
                try: report['macKeychain'] = self.mac_keychain_proof()
                except Exception as error: self.blocked('mac-keychain-proof', error)
                if A.MAC_KEYCHAIN_CLOSURE.required(report, source):
                    try:
                        report['macKeychainClosure'] = self.mac_keychain_closure_proof()
                        report['macKeychainClosureValidation'] = A.MAC_KEYCHAIN_CLOSURE.validate(
                            self.output, report['macKeychainClosure'], report, source, A)
                    except Exception as error: self.blocked('mac-keychain-closure', error)
            for name in A.requirement_names(self.target):
                proof = {'status': 'NOT_RUN', 'sourceCommit': common['sourceCommit'], 'run': report['run'], 'subject': subject,
                         'artifactSha256': hashes, 'cleanupConfirmed': False}
                if name == 'installer-semver': proof.update(report['requirements'].get(name, {}))
                report['requirements'][name] = proof
                try:
                    if name == 'installer-semver':
                        need(installer_admitted, 'ORIGINAL_INSTALLED_B_RESTORATION_NOT_ACCEPTED')
                    elif name in ('product', 'installation', 'runtime'):
                        proof['rawReport'] = self.raw(self.paths[name])
                    else:
                        directory = self.roundtrip if name == 'data-roundtrip' else self.disabled
                        need(directory is not None, 'COMPATIBILITY_EVIDENCE_NOT_PROVIDED:' + name)
                        raw_name = 'roundtrip.json' if name == 'data-roundtrip' else 'runtime.json'
                        proof['rawReport'] = self.keep(A.owned_file(directory, raw_name), 'raw/' + name + '/' + raw_name)
                        proof['gateReport'] = proof['rawReport'] if self.target.startswith('darwin-') and name == 'data-roundtrip' else self.keep(A.owned_file(directory, 'gate.json'), 'raw/' + name + '/gate.json')
                        proof['scenario'] = self.spec['roundTripScenario'] if name == 'data-roundtrip' else 'B-D-B'
                        if self.target.startswith('linux-'):
                            proof['controllerReport'] = self.keep(A.owned_file(directory, 'controller.json'), 'raw/' + name + '/controller.json')
                            proof['privateSessionReport'] = self.raw('private-session.json')
                            proof['sessionContextReport'] = self.raw('session-context.json')
                        if name == 'platform-disabled':
                            prepared = self.disabled_preparation or A.owned_file(directory, 'preparation.json')
                            proof['preparationReport'] = self.keep(prepared, 'raw/' + name + '/preparation.json', maximum=A.MAX_SOURCE_REPORT)
                    if name == 'runtime':
                        proof['startupReport'] = self.raw(self.paths['startup'])
                        proof['matrices'] = {kind: self.raw(self.paths[kind]) for kind in ('ordinary', 'shared')}
                    proof.update(status='PASS', cleanupConfirmed=True)
                    A.validate_requirement(self.output, name, proof, report, self.spec, hashes, source)
                except Exception as error:
                    proof.update(status='INCOMPLETE', cleanupConfirmed=False, reason=str(error)); self.blocked('requirement:' + name, error)
            if not self.blockers:
                report['producer'] = {'sourceSha256': implementation}
                report['status'] = 'PASS_NATIVE_RELEASE_RECEIPT'
                result = A.validate_target(self.output, self.target, report, common, set(), source)
                need(result['status'] == 'PASS', 'FINAL_RETAINED_VALIDATION_BLOCKED:' + ','.join(result['blockedRequirements']))
        except Exception as error: self.blocked('producer', error)
        after = {name: A.digest(HERE / name) for name in A.IMPLEMENTATION_FILES}
        if implementation is not None and after != implementation: self.blocked('producer-source', 'PRODUCER_IMPLEMENTATION_CHANGED_DURING_RETENTION')
        if self.blockers: report['status'] = 'INCOMPLETE_NATIVE_RELEASE_RECEIPT'
        report['producer'] = {'sourceSha256': after,
            'buildInvoked': False, 'productInvoked': False, 'networkUsed': False,
            'scope': 'Original raw reports and exact retained package bytes; authenticated API intake is a separate required step'}
        self.put('receipt.json', report)
        return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source-repository', type=Path, required=True); parser.add_argument('--reports', type=Path, required=True)
    parser.add_argument('--target', choices=sorted(A.CONTRACT['targets']), required=True); parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--artifact', action='append', default=[], help='Exact tested role=path, never a rebuilt replacement')
    parser.add_argument('--run-record', type=Path); parser.add_argument('--job-record', type=Path)
    parser.add_argument('--roundtrip', type=Path); parser.add_argument('--disabled', type=Path)
    parser.add_argument('--disabled-preparation', type=Path)
    parser.add_argument('--installer-roundtrip', type=Path)
    parser.add_argument('--mac-keychain', type=Path)
    parser.add_argument('--mac-keychain-closure', type=Path)
    args = parser.parse_args(); artifacts = {}
    for item in args.artifact:
        role, path = item.split('=', 1); need(role not in artifacts, 'DUPLICATE_ARTIFACT_ROLE'); artifacts[role] = Path(path)
    value = Producer(args.source_repository, args.reports, args.output, args.target, artifacts, args.run_record, args.job_record,
                     args.roundtrip, args.disabled, args.disabled_preparation, args.installer_roundtrip,
                     args.mac_keychain, args.mac_keychain_closure).execute()
    print(json.dumps({'status': value['status'], 'platformKey': value['platformKey'], 'blockers': value['blockers']}, ensure_ascii=False))
    return 0 if value['status'] == 'PASS_NATIVE_RELEASE_RECEIPT' else 2


if __name__ == '__main__': raise SystemExit(main())
