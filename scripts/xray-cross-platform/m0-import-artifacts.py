"""Import authenticated CI downloads using digests copied from the exact run page.

No network or credentials. Receipt schema: runId, sourceCommit, artifacts with
platform and sha256. Only the scoped evidence directory is written.
"""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import stat
import zipfile

NEW_PHASES = {
    'm6-linux-disabled-preparation': {
        'platforms': ('linux-x64', 'linux-arm64'), 'prefix': 'xray-m6-linux-disabled-preparation',
        'group': 'm6/linux-disabled-preparation-ci-runs', 'gate': 'preparation.json',
        'gateKind': 'M6_DECLARED_LINUX_DISABLED_PACKAGE_PREPARATION', 'environmentKind': 'M6_LINUX_D_PRE_SESSION_CONTEXT'},
    'm6-installer-semver': {
        'platforms': ('win32-x64',), 'prefix': 'xray-m6-installer-roundtrip',
        'group': 'm6/installer-semver-ci-runs', 'gate': 'gate.json',
        'gateKind': 'M6_WINDOWS_INSTALLER_SEMVER_GATE', 'environmentKind': 'M6_WINDOWS_INSTALLER_ENVIRONMENT'},
    'm6-keychain-compile': {
        'platforms': ('darwin-x64', 'darwin-arm64'), 'prefix': 'xray-m6-keychain-compile',
        'group': 'm6/keychain-compile-ci-runs', 'gate': 'compile.json',
        'gateKind': 'M6_MAC_KEYCHAIN_COMPILE_INSPECT_ONLY', 'environmentKind': 'M6_MAC_KEYCHAIN_COMPILE_INSPECT_ONLY'},
    'm6-keychain-fixture': {
        'platforms': ('darwin-x64', 'darwin-arm64'), 'prefix': 'xray-m6-keychain-fixture',
        'group': 'm6/keychain-fixture-ci-runs', 'gate': 'fixture.json',
        'gateKind': 'M6_MAC_PREPROVISIONED_KEYCHAIN_FIXTURE', 'environmentKind': 'M6_MAC_KEYCHAIN_FIXTURE_ENVIRONMENT'},
}


def phase_report(value, phase):
    if phase == 'm6-keychain-fixture' and value.get('scenario') == 'm6-macos-preprovisioned-private-keychain-v1':
        return value.get('mode') in ('gate', 'business')
    return value.get('kind') == NEW_PHASES[phase]['gateKind']


def phase_environment(value, phase):
    """Normalize summary identity only; retain original archive bytes on disk."""
    assert value.get('kind') == NEW_PHASES[phase]['environmentKind'] or (
        phase == 'm6-keychain-fixture' and phase_report(value, phase)), 'Exact phase environment required'
    if phase == 'm6-installer-semver':
        context = value['context']
        value = {**value, 'sourceCommit': context['GITHUB_SHA'], 'platformKey': 'win32-x64',
                 'runId': context['GITHUB_RUN_ID'], 'runAttempt': context['GITHUB_RUN_ATTEMPT']}
    sources = value.get('sourceSha256')
    assert isinstance(sources, dict) and sources, 'Original nonempty verifier source snapshot required'
    for name, checksum in sources.items():
        assert isinstance(name, str) and name and not PurePosixPath(name).is_absolute()
        assert all(part not in ('', '.', '..') for part in name.split('/')) and not any(c in name for c in ('\\', ':', '\0'))
        assert isinstance(checksum, str) and re.fullmatch('[0-9a-f]{64}', checksum), 'Source SHA256 required'
    return value


def phase_identity(value, platform, commit, run_id, run_attempt):
    assert value.get('sourceCommit') == commit and value.get('platformKey') == platform, 'Exact original candidate required'
    assert str(value.get('runId')) == str(run_id), 'Exact original run required'
    assert re.fullmatch('[1-9][0-9]*', str(value.get('runAttempt'))), 'Original run attempt required'
    if run_attempt is not None: assert str(value['runAttempt']) == str(run_attempt), 'Exact original attempt required'


def keychain_fixture_summary(bundle, report_parent, fixture, environment, platform, commit, run_id, run_attempt):
    """Missing independent recovery or native gate cannot inherit a fixture PASS."""
    result = {'fixtureResult': fixture['status'], 'mode': fixture.get('mode'),
              'nativeGateResult': fixture.get('nativeGate', {}).get('status', 'NOT_EXECUTED'),
              'recoveryResult': 'MISSING', 'businessResult': 'NOT_EVALUATED' if fixture.get('mode') == 'business' else 'NOT_EXECUTED',
              'businessAcceptance': False,
              'scope': 'Preprovisioned Keychain fixture only; compile and K2 never establish K3 business or release acceptance'}
    recovery_path = (report_parent / 'recovery.json').as_posix()
    status = fixture['status']
    if recovery_path not in bundle.namelist(): return 'INCOMPLETE_MISSING_RECOVERY', result
    recovery = json.loads(bundle.read(recovery_path))
    assert recovery.get('kind') == 'M6_MAC_KEYCHAIN_INDEPENDENT_RECOVERY', 'Exact independent recovery required'
    phase_identity(recovery, platform, commit, run_id, run_attempt)
    assert str(recovery['runAttempt']) == str(environment['runAttempt']), 'Recovery/environment attempts differ'
    result['recoveryResult'] = recovery['status']
    if recovery['status'] == 'PASS_INDEPENDENT_KEYCHAIN_RECOVERY':
        environment_path = (report_parent / 'environment.json').as_posix()
        assert environment_path in bundle.namelist(), 'Successful recovery requires its original environment'
        assert recovery.get('environmentSha256') == hashlib.sha256(bundle.read(environment_path)).hexdigest(), 'Recovery environment bytes changed'
        assert recovery.get('sourceSha256') == environment['sourceSha256'], 'Recovery source snapshot differs'
    elif status.startswith('PASS_'):
        return 'INCOMPLETE_UNCONFIRMED_RECOVERY', result
    if status.startswith('PASS_') and result['nativeGateResult'] != 'PASS_NATIVE_FIXTURE_GATE':
        return 'INCOMPLETE_MISSING_NATIVE_GATE', result
    if status == 'PASS_PREPROVISIONED_NATIVE_KEYCHAIN_GATE': assert fixture.get('mode') == 'gate'
    if status == 'PASS_PREPROVISIONED_NATIVE_KEYCHAIN_BUSINESS': assert fixture.get('mode') == 'business'
    return status, result


parser = argparse.ArgumentParser()
parser.add_argument('--receipt', type=Path, required=True)
parser.add_argument('--downloads', type=Path, required=True)
args = parser.parse_args()
root = Path(__file__).resolve().parent
receipt = json.loads(args.receipt.read_text(encoding='utf-8'))
run_id, commit = receipt['runId'], receipt['sourceCommit']
run_attempt = receipt.get('runAttempt')
assert run_attempt is None or type(run_attempt) is int and run_attempt > 0
phase = receipt.get('phase', 'm0')
assert phase in ('m0', 'm1', 'm2', 'm3', 'm4-packaging', 'm4-product', 'm5-environment', 'm5-product', 'm6-baseline', 'm6-roundtrip', 'm6-mac-baseline', 'm6-posix-roundtrip', 'm6-disabled', 'm6-linux-baseline', 'm6-mac-disabled', 'm6-mac-disabled-preparation') or phase in NEW_PHASES
assert type(run_id) is int and run_id > 0
assert re.fullmatch('[0-9a-f]{64}', commit)
allowed = {'darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64'}
rows, seen = [], set()
evidence_group = {'m0': 'ci-runs', 'm4-packaging': 'm4/packaging-ci-runs',
                  'm4-product': 'm4/product-ci-runs', 'm5-environment': 'm5/environment-ci-runs',
                  'm5-product': 'm5/product-ci-runs', 'm6-baseline': 'm6/baseline-ci-runs',
                  'm6-roundtrip': 'm6/roundtrip-ci-runs', 'm6-mac-baseline': 'm6/mac-baseline-ci-runs', 'm6-posix-roundtrip': 'm6/posix-roundtrip-ci-runs', 'm6-disabled': 'm6/disabled-ci-runs', 'm6-linux-baseline': 'm6/linux-baseline-ci-runs', 'm6-mac-disabled': 'm6/mac-disabled-ci-runs', 'm6-mac-disabled-preparation': 'm6/mac-disabled-preparation-ci-runs'}.get(phase, phase + '/ci-runs')
if phase in NEW_PHASES: evidence_group = NEW_PHASES[phase]['group']
destination = root / 'evidence' / evidence_group / (str(run_id) if run_attempt is None else f'{run_id}-attempt-{run_attempt}')
for artifact in receipt['artifacts']:
    platform, expected = artifact['platform'], artifact['sha256']
    assert platform in allowed and platform not in seen
    assert phase not in ('m6-baseline', 'm6-roundtrip', 'm6-disabled') or platform == 'win32-x64'
    assert phase not in ('m6-mac-baseline', 'm6-posix-roundtrip', 'm6-mac-disabled', 'm6-mac-disabled-preparation') or platform in ('darwin-arm64', 'darwin-x64')
    assert phase != 'm6-linux-baseline' or platform in ('linux-arm64', 'linux-x64')
    assert phase not in NEW_PHASES or platform in NEW_PHASES[phase]['platforms']
    assert re.fullmatch('[0-9a-f]{64}', expected)
    seen.add(platform)
    prefix = {'m5-environment': 'xray-linux-environment', 'm5-product': 'xray-m5-unpacked'}.get(phase, f'xray-{phase}')
    if phase in NEW_PHASES: prefix = NEW_PHASES[phase]['prefix']
    matches = [p for p in args.downloads.glob(f'{prefix}-{platform}-*.zip')
               if p.is_file() and p.stat().st_size < 50_000_000
               and hashlib.sha256(p.read_bytes()).hexdigest() == expected]
    assert len(matches) == 1, f'{platform}: expected exactly one digest-matching download'
    archive, target = matches[0], destination / platform
    with zipfile.ZipFile(archive) as bundle:
        entries, names = bundle.infolist(), set()
        assert len(entries) <= 1000 and sum(e.file_size for e in entries) <= 100_000_000
        for entry in entries:
            relative = PurePosixPath(entry.filename)
            assert not relative.is_absolute() and '..' not in relative.parts
            assert ':' not in entry.filename and '\\' not in entry.filename
            assert not stat.S_ISLNK(entry.external_attr >> 16)
            assert entry.filename.casefold() not in names
            names.add(entry.filename.casefold())
            resolved = (target / entry.filename).resolve()
            assert resolved.is_relative_to(target.resolve())
            # Never overwrite a different preexisting extraction.
            if resolved.is_file():
                assert resolved.read_bytes() == bundle.read(entry)
        gate_name = {'m5-product': 'm5-gate.json', 'm6-posix-roundtrip': 'roundtrip.json', 'm6-linux-baseline': 'baseline-build.json', 'm6-mac-disabled-preparation': 'preparation.json'}.get(phase, 'gate.json')
        if phase in NEW_PHASES: gate_name = NEW_PHASES[phase]['gate']
        gate_entries = [e for e in entries if PurePosixPath(e.filename).name == gate_name]
        # Same-job M6 bundles retain the subordinate baseline gate too. Select
        # the exact outer contract instead of confusing its nested preparation
        # PASS with application compatibility acceptance.
        if phase in ('m6-roundtrip', 'm6-mac-baseline', 'm6-disabled', 'm6-mac-disabled'):
            kind = {'m6-roundtrip': 'M6_SAME_JOB_APPLICATION_ROUNDTRIP_GATE', 'm6-mac-baseline': 'M6_SAME_JOB_MAC_BASELINE_GATE', 'm6-disabled': 'M6_SAME_JOB_DISABLED_POLICY_ROUNDTRIP_GATE', 'm6-mac-disabled': 'M6_SAME_JOB_MAC_DISABLED_POLICY_ROUNDTRIP_GATE'}[phase]
            gate_entries = [e for e in gate_entries if json.loads(bundle.read(e)).get('kind') == kind]
        if phase == 'm6-linux-baseline':
            gate_entries = [e for e in gate_entries if json.loads(bundle.read(e)).get('kind') == 'M6_GENUINE_LINUX_BASELINE_SOURCE_BUILD']
        if phase == 'm6-mac-disabled-preparation':
            gate_entries = [e for e in gate_entries if json.loads(bundle.read(e)).get('kind') == 'M6_DECLARED_MAC_DISABLED_PACKAGE_PREPARATION']
        if phase in NEW_PHASES:
            gate_entries = [e for e in gate_entries if phase_report(json.loads(bundle.read(e)), phase)]
        assert len(gate_entries) <= 1
        if gate_entries:
            gate = json.loads(bundle.read(gate_entries[0]))
            assert gate['sourceCommit'] == commit and gate['platformKey'] == platform
            if phase in ('m6-roundtrip', 'm6-mac-baseline', 'm6-posix-roundtrip', 'm6-disabled', 'm6-linux-baseline', 'm6-mac-disabled', 'm6-mac-disabled-preparation'):
                assert str(gate.get('runId')) == str(run_id)
            if run_attempt is not None:
                assert str(gate.get('runId')) == str(run_id) and str(gate.get('runAttempt')) == str(run_attempt)
            report_parent = PurePosixPath(gate_entries[0].filename).parent
            if phase in NEW_PHASES:
                phase_identity(gate, platform, commit, run_id, run_attempt)
                environment_path = (report_parent / 'environment.json').as_posix()
                if phase == 'm6-keychain-compile' or (phase == 'm6-keychain-fixture' and environment_path not in bundle.namelist()):
                    environment = phase_environment(gate, phase)
                    # The evidence file itself supplies exact candidate/source
                    # identity; do not synthesize a raw environment.json.
                    environment = {name: environment[name] for name in ('sourceCommit', 'platformKey', 'runId', 'runAttempt', 'sourceSha256')}
                    environment['sourceEvidence'] = gate_entries[0].filename
                else:
                    assert environment_path in bundle.namelist(), 'Selected gate requires its own original environment'
                    environment = phase_environment(json.loads(bundle.read(environment_path)), phase)
                phase_identity(environment, platform, commit, run_id, run_attempt)
                assert str(environment['runAttempt']) == str(gate['runAttempt']), 'Gate/environment attempts differ'
                if phase == 'm6-keychain-fixture':
                    phase_environment(gate, phase)
                    assert all(environment['sourceSha256'].get(name) == checksum for name, checksum in gate['sourceSha256'].items()), 'Fixture source snapshot differs'
                else:
                    assert gate.get('sourceSha256') == environment['sourceSha256'], 'Gate/environment source snapshots differ'
                if phase == 'm6-linux-disabled-preparation':
                    assert gate.get('status') in ('PASS_DECLARED_DISABLED_PACKAGE_PREPARATION', 'FAIL', 'RUNNING')
                    assert gate.get('runtimeResult') == gate.get('compatibilityResult') == 'NOT_EXECUTED'
                    assert gate.get('sessionBound') is False and gate.get('guiApplicationLaunched') is False
                elif phase == 'm6-installer-semver':
                    assert gate.get('status') in ('PASS_WINDOWS_MANUAL_NSIS_SEMVER_ROUNDTRIP', 'FAIL')
                    if 'environmentSha256' in gate:
                        assert gate['environmentSha256'] == hashlib.sha256(bundle.read(environment_path)).hexdigest(), 'Original environment bytes changed'
                    if gate['status'] == 'PASS_WINDOWS_MANUAL_NSIS_SEMVER_ROUNDTRIP':
                        assert 'environmentSha256' in gate, 'Passed installer gate requires original environment hash'
                elif phase == 'm6-keychain-compile':
                    assert gate.get('status') in ('PASS_NATIVE_KEYCHAIN_COMPILE_INSPECT_ONLY', 'FAIL', 'RUNNING')
                    assert all(gate.get(name) is False for name in ('keychainCreated', 'keychainConfigurationChanged', 'keychainItemsRead'))
                elif phase == 'm6-keychain-fixture':
                    assert gate.get('status') in ('ADMITTING', 'RUNNING', 'FAIL', 'PASS_PREPROVISIONED_NATIVE_KEYCHAIN_GATE', 'PASS_PREPROVISIONED_NATIVE_KEYCHAIN_BUSINESS')
                    status, fixture_summary = keychain_fixture_summary(bundle, report_parent, gate, environment, platform, commit, run_id, run_attempt)
                    gate = {**gate, 'status': status}
            if phase == 'm6-posix-roundtrip':
                # Keep the runner's own result; importing does not re-adjudicate
                # its stage assertions or infer PASS from a preparation report.
                assert gate.get('result') in ('PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP', 'FAIL', 'RUNNING')
                assert isinstance(gate.get('stages'), list)
                gate = {**gate, 'status': gate['result'], 'checks': []}
        elif phase == 'm5-environment':
            capabilities = [e for e in entries if PurePosixPath(e.filename).name == 'capabilities.json']
            assert len(capabilities) == 1, 'One identified capability report required'
            capability = json.loads(bundle.read(capabilities[0]))
            assert capability['native']['sourceCommit'] == commit and capability['platformKey'] == platform
            if run_attempt is not None:
                assert str(capability['native'].get('runId')) == str(run_id) and str(capability['native'].get('runAttempt')) == str(run_attempt)
            report_parent = PurePosixPath(capabilities[0].filename).parent
            gate = {'status': capability['status'], 'checks': capability.get('checks', [])}
        else:
            environments = [e for e in entries if PurePosixPath(e.filename).name == 'environment.json']
            if phase in NEW_PHASES:
                environments = [e for e in environments if json.loads(bundle.read(e)).get('kind') == NEW_PHASES[phase]['environmentKind']]
            if phase in ('m6-roundtrip', 'm6-mac-baseline') and environments:
                depth = min(len(PurePosixPath(e.filename).parts) for e in environments)
                environments = [e for e in environments if len(PurePosixPath(e.filename).parts) == depth]
            assert len(environments) == 1, 'Incomplete artifact must still identify its exact candidate'
            environment = json.loads(bundle.read(environments[0]))
            if phase in NEW_PHASES:
                environment = phase_environment(environment, phase)
                phase_identity(environment, platform, commit, run_id, run_attempt)
            assert environment['sourceCommit'] == commit and environment['platformKey'] == platform
            if run_attempt is not None:
                assert str(environment.get('runId')) == str(run_id) and str(environment.get('runAttempt')) == str(run_attempt)
            report_parent = PurePosixPath(environments[0].filename).parent
            gate = {'status': 'INCOMPLETE_MISSING_GATE', 'checks': []}
        bundle.extractall(target)
    directory = target / report_parent

    def report(name):
        path = directory / name
        return json.loads(path.read_text(encoding='utf-8')) if path.is_file() else {}

    host, storage, entry = report('process-host.json'), report('storage.json'), report('private-entry.json')
    row = {'platform': platform, 'artifact': archive.name, 'sha256': expected,
           'gate': gate['status'], 'failedChecks': [c['name'] for c in gate.get('checks', []) if not c['passed']],
           'environment': report('environment.json'), 'lifecycle': host.get('summary', host.get('status')),
           'signing': report('signing.json').get('status'), 'storage': storage.get('safeStorage'),
           'sqlite': storage.get('nativeSqlite'),
           'privateEntry': {k: entry.get(k) for k in ('status', 'passedCases', 'expectedCases',
                                                   'cleanupVerified', 'fileDescriptors')}}
    if phase in NEW_PHASES:
        row['environment'] = environment
        row['gatePresent'] = bool(gate_entries)
    row['privateEntry']['upstreamLimitationStatus'] = entry.get('upstreamLimitations', {}).get('status')
    row['privateEntry']['officialCoreEndToEndHalfCloseSupported'] = entry.get('officialCoreEndToEndHalfClose', {}).get('supported')
    row['privateEntry']['relayHalfCloseStatus'] = entry.get('relayHalfClose', {}).get('status')
    if phase == 'm1':
        tests = report('runtime-verifier-tests.json')
        row['m1'] = {'nativeTargetPrepared': gate.get('nativeTargetPrepared'),
                     'verifierSuccess': tests.get('success'), 'passed': tests.get('numPassedTests'),
                     'failed': tests.get('numFailedTests'), 'pending': tests.get('numPendingTests')}
    if phase == 'm2':
        units, native = report('adapter-unit-tests.json'), report('adapter-native.json')
        row['m2'] = {'candidate': report('candidate.json'),
                     'unitPassed': units.get('numPassedTests'), 'unitPending': units.get('numPendingTests'),
                     'adapterStatus': native.get('status'),
                     'nativeCases': {name: {'status': value.get('status'),
                                           'passed': sum(c.get('passed') is True or c.get('status') == 'PASS' for c in value.get('cases', value.get('checks', []))),
                                           'total': len(value.get('cases', value.get('checks', [])))}
                                     for name in ('lifecycle', 'parent-faults', 'protocol', 'topology', 'relay', 'windows-host')
                                     if (value := report(name + '.json'))}}
    if phase == 'm3':
        network, automation = report('network-tests.json'), report('automation-network-tests.json')
        native, protocols = report('native-runtime.json'), report('native-protocols.json')
        row['m3'] = {'networkPassed': network.get('numPassedTests'), 'networkPending': network.get('numPendingTests'),
                     'automationPassed': automation.get('numPassedTests'), 'runtimeStatus': native.get('status'),
                     'runtimePassed': sum(check.get('passed') is True for check in native.get('checks', [])),
                     'protocolStatus': protocols.get('status'),
                     'protocolPassed': sum(check.get('passed') is True for check in protocols.get('checks', [])),
                     'cleanupErrors': protocols.get('cleanupErrors'), 'sqlite': report('sqlite-load.json')}
    if phase == 'm4-packaging':
        fixture = report('native-packaging.json')
        row['m4Packaging'] = {'fixtureStatus': fixture.get('status'),
                              'passed': sum(check.get('passed') is True for check in fixture.get('checks', [])),
                              'candidate': report('candidate.json'),
                              'scope': 'Package/signature mechanisms only; full M4 product gate remains separate'}
    if phase in ('m4-product', 'm5-product'):
        row['m4Product' if phase == 'm4-product' else 'm5Product'] = {'candidate': report('candidate.json'),
                            'commands': report('commands.json'),
                            'scope': 'Native product phases as reported; full product, installation and release acceptance remain separate'}
    if phase == 'm5-environment':
        capability = report('capabilities.json')
        row['environment'] = {**capability['native'], 'sourceSha256': capability.get('sourceSha256')}
        row['m5Environment'] = {key: capability.get(key) for key in ('scope', 'sourceUnchanged', 'usernsRoute', 'canonicalCheckpoint', 'blockers', 'productAcceptance', 'm5Enabled')}
    if phase == 'm6-baseline':
        row['m6Baseline'] = {'baselineSourceCommit': gate.get('baselineSourceCommit'),
                             'compatibilityResult': gate.get('compatibilityResult', 'NOT_EXECUTED'),
                             'candidateB': gate.get('candidateB'),
                             'baselinePackage': gate.get('baselinePackage'),
                             'scope': 'Genuine old application preparation only; no A/B/A compatibility, installer upgrade or release acceptance'}
    if phase in ('m6-roundtrip', 'm6-mac-baseline'):
        row['m6'] = {'baselineSourceCommit': gate.get('baselineSourceCommit'),
                     'compatibilityResult': gate.get('compatibilityResult', 'NOT_EXECUTED'),
                     'acceptance': gate.get('acceptance'),
                     'baselineBuildStatus': report('baseline/baseline-build.json' if phase == 'm6-roundtrip' else 'baseline-build.json').get('status'),
                     'scope': 'Same-job Windows application/data roundtrip, excluding installer semver acceptance' if phase == 'm6-roundtrip'
                              else 'Same-job genuine native Mac A preparation only; no POSIX roundtrip or release acceptance'}
    if phase == 'm6-posix-roundtrip':
        raw = report('roundtrip.json')
        row['m6'] = {'compatibilityResult': raw.get('result', 'NOT_EXECUTED'),
                     'stages': [{'name': value.get('name'), 'result': value.get('result')} for value in raw.get('stages', [])],
                     'cleanupErrors': raw.get('cleanupErrors'),
                     'installerSemverUpgradeTested': raw.get('installerSemverUpgradeTested'),
                     'scope': 'Same-job native Mac application/data A-B-A-B; import and source binding do not replace review of raw stage assertions'}
    if phase in ('m6-disabled', 'm6-mac-disabled'):
        row['m6'] = {'compatibilityResult': gate.get('compatibilityResult', 'NOT_EXECUTED'),
                     'disabledCommit': gate.get('disabledCommit'), 'acceptance': gate.get('acceptance'),
                     'scope': 'Same-job declared policy variant B-D-B; preparation alone is not compatibility acceptance'}
    if phase == 'm6-mac-disabled-preparation':
        row['m6'] = {'compatibilityResult': 'NOT_EXECUTED', 'disabledCommit': gate.get('disabledCommit'),
                     'scope': 'Native Mac D preparation only; no policy runtime, Keychain or release acceptance'}
    if phase == 'm6-linux-disabled-preparation':
        row['m6'] = {'preparationResult': gate['status'], 'compatibilityResult': 'NOT_EXECUTED', 'runtimeResult': 'NOT_EXECUTED',
                     'disabledCommit': gate.get('disabledCommit'), 'nativeAcceptance': False,
                     'scope': 'Linux D preparation only; no GUI, private keyring, B-D-B runtime or release acceptance'}
    if phase == 'm6-installer-semver':
        row['m6'] = {'compatibilityResult': gate['status'], 'originalBRestored': gate.get('originalBRestored'),
                     'acceptance': gate.get('acceptance'), 'automaticUpdateExecuted': gate.get('automaticUpdateExecuted'),
                     'otherPlatformsAccepted': gate.get('otherPlatformsAccepted'), 'publicationAuthorized': gate.get('publicationAuthorized'),
                     'scope': 'Original Windows manual NSIS semver gate as reported; missing gate stays incomplete; import does not replace raw evidence, source review or release validation'}
    if phase == 'm6-keychain-compile':
        row['m6'] = {'compileResult': gate['status'], 'fixtureResult': 'NOT_EXECUTED', 'businessResult': 'NOT_EXECUTED',
                     'nativeAcceptance': False, 'scope': 'Native helper compile and metadata inspection only; no Keychain fixture, K3 business or release acceptance'}
    if phase == 'm6-keychain-fixture':
        row['m6'] = fixture_summary if gate_entries else {'fixtureResult': 'INCOMPLETE_MISSING_GATE',
            'recoveryResult': 'NOT_EVALUATED', 'businessResult': 'NOT_EXECUTED', 'businessAcceptance': False,
            'scope': 'Fixture report missing; environment or recovery alone cannot establish K2 or K3 acceptance'}
    if phase == 'm6-linux-baseline':
        row['m6'] = {'compatibilityResult': gate.get('compatibilityResult', 'NOT_EXECUTED'),
                     'applicationLaunched': gate.get('applicationLaunched'), 'safeStorageVerified': gate.get('safeStorageVerified'),
                     'sandboxRuntimeVerified': gate.get('sandboxRuntimeVerified'),
                     'scope': 'Genuine Linux A preparation only; no GUI, keyring or A-B-A-B acceptance'}
    rows.append(row)
    print(json.dumps(row))
destination.mkdir(parents=True, exist_ok=True)
summary = {'phase': phase, 'runId': run_id, 'sourceCommit': commit,
           'source': 'Authenticated GitHub downloads; SHA256 compared with exact run page', 'artifacts': rows}
if run_attempt is not None: summary['runAttempt'] = run_attempt
(destination / 'verified-downloads.json').write_text(json.dumps(summary, indent=2) + '\n', encoding='utf-8')
