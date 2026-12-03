"""Fail the M0 job when any required native evidence is absent or mismatched."""
import argparse
import hashlib
import json
import os
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--platform', required=True)
args = parser.parse_args()
root = Path(__file__).resolve().parents[3]
directory = root / 'scripts/xray-cross-platform/evidence/ci' / args.platform
directory.mkdir(parents=True, exist_ok=True)
failures = []
checks = []


def require(name, condition):
    checks.append({'name': name, 'passed': bool(condition)})
    if not condition:
        failures.append(name)


def read(name):
    path = directory / name
    if not path.is_file():
        require('present: ' + name, False)
        return {}
    try:
        return json.loads(path.read_text(encoding='utf-8'))
    except (ValueError, OSError):
        require('valid JSON: ' + name, False)
        return {}


locked = json.loads((root / 'scripts/xray-cross-platform/m0/asset-lock.json').read_text())
host = read('process-host.json')
require('verified pinned core', host.get('coreSha256') == locked['assets'][args.platform]['upstreamExecutableSha256'])
if args.platform == 'win32-x64':
    runs = host.get('runs', [])
    require('Windows process baseline complete', host.get('status') == 'PASS' and len(runs) == 20
            and all(r.get('status') == 'PASS' and len(r.get('checks', [])) == 3 for r in runs))
    require('pinned Windows Node', host.get('node') == 'v22.23.5')
    require('Windows evidence matches current host and test sources',
            host.get('hostSourceSha256') == hashlib.sha256((root / 'apps/desktop/resources/xray/XrayHost.cs').read_bytes()).hexdigest()
            and host.get('testSourceSha256') == hashlib.sha256((root / 'apps/desktop/scripts/test-xray-host.mjs').read_bytes()).hexdigest())
else:
    env = read('environment.json')
    require('native identity bound to CI commit', env.get('platformKey') == args.platform
            and env.get('sourceCommit') == os.environ.get('GITHUB_SHA'))
    source = root / 'scripts/xray-cross-platform/m0/process-host/posix_probe.c'
    require('lifecycle evidence matches current source', host.get('probeSourceSha256') == hashlib.sha256(source.read_bytes()).hexdigest())
    require('lifecycle evidence matches current runner',
            host.get('runnerSha256') == hashlib.sha256((source.parent / 'run_probe.py').read_bytes()).hexdigest()
            and host.get('runnerUnchangedDuringRun') is True)
    count = (19 if args.platform.startswith('darwin-') else 13) * 20
    cases = host.get('cases', [])
    unique = {(c.get('scenario'), c.get('phase'), c.get('iteration')) for c in cases}
    summary = host.get('summary') or {}
    require('native lifecycle matrix complete', host.get('result') == 'PASS' and host.get('expectedCases') == count
            and len(cases) == len(unique) == count and all(c.get('pass') for c in cases)
            and summary.get('passed') == count and summary.get('failed') == 0)
    require('precise lifecycle scenario and ownership assertions', host.get('exactScenarioMatrix') is True
            and host.get('summaryCountsMatchCases') is True and host.get('guardianIdentitiesVerified') is True
            and host.get('probeSourceUnchangedDuringRun') is True and host.get('timedOut') is False)
    entry = read('private-entry.json')
    entry_source = root / 'scripts/xray-cross-platform/m0/private-entry/run.py'
    entry_scenarios = {'private_uds_and_peer_identity', 'socks_binary_round_trip', 'socks_half_close',
                       'foreign_reuseport_listener_first', 'exclusive_relay_first_xray_competitor'}
    entry_expected = {(i, name) for i in range(1, 6) for name in entry_scenarios}
    entry_cases = entry.get('cases', [])
    require('exclusive entry and private core feasibility', entry.get('status') == 'PASS_PRIVATE_ENTRY_FEASIBILITY'
            and entry.get('coreSha256') == locked['assets'][args.platform]['upstreamExecutableSha256']
            and entry.get('scriptSha256') == hashlib.sha256(entry_source.read_bytes()).hexdigest()
            and entry.get('platform') == args.platform.split('-')[0] and entry.get('machine') == env.get('machine')
            and entry.get('passedCases') == entry.get('expectedCases') == 25
            and len(entry_cases) == 25 and {(c.get('iteration'), c.get('scenario')) for c in entry_cases} == entry_expected
            and all(c.get('passed') is True for c in entry_cases) and entry.get('exactScenarioMatrix') is True)
    require('private-entry resources reclaimed with observed FD counts', entry.get('cleanupVerified') is True
            and entry.get('fileDescriptors', {}).get('noGrowth') is True
            and type(entry.get('fileDescriptors', {}).get('before')) is int
            and type(entry.get('fileDescriptors', {}).get('after')) is int
            and len(entry.get('cleanups', [])) == 5
            and all(c.get('allPeerChecksMatchOwnedCore') is True and bool(c.get('peerChecks')) for c in entry.get('cleanups', [])))
    runtime = read('electron-runtime.json')
    require('pinned build runtime', runtime.get('result') == 'PASS'
            and runtime.get('electronVersion') == '33.4.11'
            and runtime.get('buildNode', {}).get('version') == 'v22.23.5')
    storage = read('storage.json')
    storage_source = root / 'scripts/xray-cross-platform/m0/platform-acceptance'
    require('storage evidence matches current scripts',
            storage.get('probeScriptSha256') == hashlib.sha256((storage_source / 'safe-storage.cjs').read_bytes()).hexdigest()
            and storage.get('runnerScriptSha256') == hashlib.sha256((storage_source / 'run-safe-storage.py').read_bytes()).hexdigest())
    require('native Electron storage identity', storage.get('platform') + '-' + storage.get('arch') == args.platform
            if isinstance(storage.get('platform'), str) and isinstance(storage.get('arch'), str) else False)
    require('real protected storage round trip', storage.get('result') == 'PASS'
            and storage.get('safeStorage', {}).get('result') == 'PASS'
            and storage.get('safeStorage', {}).get('roundTrip') is True
            and storage.get('safeStorage', {}).get('backend') != 'basic_text')
    require('actual Electron native SQLite ABI', storage.get('nativeSqlite', {}).get('result') == 'PASS'
            and storage.get('runtime', {}).get('electron') == '33.4.11'
            and storage.get('runtime', {}).get('modules') == '130')
    require('storage uses prepared Electron', storage.get('electronSha256') == runtime.get('electronSha256')
            and bool(storage.get('electronSha256')))
    if args.platform.startswith('darwin-'):
        signing = read('signing.json')
        expected_checks = {
            'explicit inner signing changes official core bytes',
            'outer app signing leaves inner core bytes matching runtime manifest',
            'editing runtime manifest after outer signing invalidates app seal',
            're-signing core after manifest produces stale runtime digest',
            're-signing inner core after outer seal invalidates app',
            'recomputed manifest followed by outer signing closes integrity chain',
        }
        require('native macOS signing sequence and negative cases', signing.get('status') == 'PASS_NATIVE_FIXTURE'
                and len(signing.get('checks', [])) == 6
                and {c.get('name') for c in signing.get('checks', [])} == expected_checks
                and all(c.get('passed') for c in signing.get('checks', [])))
        require('signing evidence matches native core and architecture', signing.get('system') == 'Darwin'
                and signing.get('architecture') == env.get('machine')
                and signing.get('coreOriginalSha256') == locked['assets'][args.platform]['upstreamExecutableSha256'])
    else:
        sandbox = read('sandbox-helper.json')
        require('only pinned CI sandbox helper configured', sandbox.get('status') == 'PASS_CI_SANDBOX_HELPER'
                and sandbox.get('platformKey') == args.platform and sandbox.get('sourceCommit') == env.get('sourceCommit')
                and sandbox.get('contentUnchanged') is True and sandbox.get('privilegedTargetCount') == 1
                and sandbox.get('sandboxBypassed') is False and sandbox.get('globalUserNamespacePolicyChanged') is False
                and sandbox.get('after', {}).get('sha256') == runtime.get('linuxSandboxHelper', {}).get('sha256')
                and sandbox.get('after', {}).get('uid') == 0 and sandbox.get('after', {}).get('gid') == 0
                and sandbox.get('after', {}).get('mode') == '0o4755'
                and sandbox.get('scriptSha256') == hashlib.sha256((storage_source / 'configure-linux-sandbox.py').read_bytes()).hexdigest())
        harness = storage.get('linuxHarness', {})
        require('private Linux desktop and real secret service', harness.get('privateDbusSession') is True
                and harness.get('privateXdgKeyring') is True and harness.get('secretServiceOwnerConfirmed') is True
                and harness.get('sandboxBypassed') is False)

passed_status = 'PASS_M0_WINDOWS_HOST_BASELINE' if args.platform == 'win32-x64' else 'PASS_M0_NATIVE_GATE'
report = {'status': passed_status if not failures else 'FAIL', 'platformKey': args.platform,
          'sourceCommit': os.environ.get('GITHUB_SHA'), 'checks': checks,
          'limitations': ['M0 mechanism and environment gate, not M4/M5 packaged product acceptance']}
if args.platform != 'win32-x64':
    report['limitations'].append('Native process-control and Python private-entry fixtures are separate feasibility proofs; M2 must integrate the native relay and revalidate lifecycle/FD boundaries')
if args.platform == 'win32-x64':
    report['limitations'].append('This Windows job covers the host only; Windows encryption and ABI require separate evidence')
(directory / 'gate.json').write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
print(json.dumps(report))
summary_path = os.environ.get('GITHUB_STEP_SUMMARY')
if summary_path:
    with open(summary_path, 'a', encoding='utf-8') as output:
        output.write(f"### {args.platform}: {report['status']}\n\n")
        for check in checks:
            output.write(f"- {'PASS' if check['passed'] else 'FAIL'}: {check['name']}\n")
raise SystemExit(1 if failures else 0)
