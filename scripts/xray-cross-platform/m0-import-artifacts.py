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
assert phase in ('m0', 'm1', 'm2', 'm3', 'm4-packaging', 'm4-product', 'm5-environment', 'm5-product', 'm6-baseline', 'm6-roundtrip', 'm6-mac-baseline', 'm6-posix-roundtrip', 'm6-disabled', 'm6-linux-baseline', 'm6-mac-disabled', 'm6-mac-disabled-preparation')
assert type(run_id) is int and run_id > 0
assert re.fullmatch('[0-9a-f]{64}', commit)
allowed = {'darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64'}
rows, seen = [], set()
evidence_group = {'m0': 'ci-runs', 'm4-packaging': 'm4/packaging-ci-runs',
                  'm4-product': 'm4/product-ci-runs', 'm5-environment': 'm5/environment-ci-runs',
                  'm5-product': 'm5/product-ci-runs', 'm6-baseline': 'm6/baseline-ci-runs',
                  'm6-roundtrip': 'm6/roundtrip-ci-runs', 'm6-mac-baseline': 'm6/mac-baseline-ci-runs', 'm6-posix-roundtrip': 'm6/posix-roundtrip-ci-runs', 'm6-disabled': 'm6/disabled-ci-runs', 'm6-linux-baseline': 'm6/linux-baseline-ci-runs', 'm6-mac-disabled': 'm6/mac-disabled-ci-runs', 'm6-mac-disabled-preparation': 'm6/mac-disabled-preparation-ci-runs'}.get(phase, phase + '/ci-runs')
destination = root / 'evidence' / evidence_group / (str(run_id) if run_attempt is None else f'{run_id}-attempt-{run_attempt}')
for artifact in receipt['artifacts']:
    platform, expected = artifact['platform'], artifact['sha256']
    assert platform in allowed and platform not in seen
    assert phase not in ('m6-baseline', 'm6-roundtrip', 'm6-disabled') or platform == 'win32-x64'
    assert phase not in ('m6-mac-baseline', 'm6-posix-roundtrip', 'm6-mac-disabled', 'm6-mac-disabled-preparation') or platform in ('darwin-arm64', 'darwin-x64')
    assert phase != 'm6-linux-baseline' or platform in ('linux-arm64', 'linux-x64')
    assert re.fullmatch('[0-9a-f]{64}', expected)
    seen.add(platform)
    prefix = {'m5-environment': 'xray-linux-environment', 'm5-product': 'xray-m5-unpacked'}.get(phase, f'xray-{phase}')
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
        assert len(gate_entries) <= 1
        if gate_entries:
            gate = json.loads(bundle.read(gate_entries[0]))
            assert gate['sourceCommit'] == commit and gate['platformKey'] == platform
            if phase in ('m6-roundtrip', 'm6-mac-baseline', 'm6-posix-roundtrip', 'm6-disabled', 'm6-linux-baseline', 'm6-mac-disabled', 'm6-mac-disabled-preparation'):
                assert str(gate.get('runId')) == str(run_id)
            if run_attempt is not None:
                assert str(gate.get('runId')) == str(run_id) and str(gate.get('runAttempt')) == str(run_attempt)
            report_parent = PurePosixPath(gate_entries[0].filename).parent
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
            if phase in ('m6-roundtrip', 'm6-mac-baseline') and environments:
                depth = min(len(PurePosixPath(e.filename).parts) for e in environments)
                environments = [e for e in environments if len(PurePosixPath(e.filename).parts) == depth]
            assert len(environments) == 1, 'Incomplete artifact must still identify its exact candidate'
            environment = json.loads(bundle.read(environments[0]))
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
