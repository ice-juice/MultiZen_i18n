"""Source-bound distribution scope. Never convert deferred research into PASS."""
import hashlib
import json
import re
from pathlib import Path

POLICY_PATH = 'scripts/app-release/policy.json'
KNOWN = {'win32-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'}


def need(value, code):
    if not value:
        raise ValueError(code)


def load(repository, source=None):
    raw = (Path(repository) / POLICY_PATH).read_bytes()
    if source is not None:
        need(source['files'].get(POLICY_PATH) == hashlib.sha256(raw.replace(b'\r\n', b'\n')).hexdigest(),
             'RELEASE_POLICY_NOT_ACCEPTED_SOURCE')
    policy = json.loads(raw)
    targets = policy.get('targets')
    need(policy.get('schemaVersion') == 1 and policy.get('repository') == 'ice-juice/MultiZen_i18n', 'RELEASE_POLICY_IDENTITY_INVALID')
    need(isinstance(targets, list) and targets and len(targets) == len(set(targets)) and set(targets) <= KNOWN,
         'EXPLICIT_UNIQUE_RELEASE_TARGETS_REQUIRED')
    need(set(policy.get('deferredTargets', [])) == KNOWN - set(targets), 'DEFERRED_TARGETS_MUST_BE_EXPLICIT')
    need(set(policy.get('upgradeMethods', {})) == set(targets), 'ALL_SELECTED_UPGRADE_METHODS_REQUIRED')
    need(type(policy.get('minimumMacOS')) is int and policy['minimumMacOS'] >= 13, 'EXPLICIT_MINIMUM_MACOS_REQUIRED')
    need(policy.get('distribution') == 'unsigned-windows-adhoc-mac', 'UNREVIEWED_SIGNING_POLICY')
    return policy


def qualify(api, root, manifest, report, policy):
    """Every selected target must have a validated receipt before this function."""
    need(report['selectedTargetCandidateReady'] is True, 'SELECTED_NATIVE_TARGETS_NOT_ACCEPTED')
    result = {}
    baselines = set()
    for row in report['platforms']:
        target = row['platformKey']
        receipt = api.referenced(root, manifest['targets'][target])
        if target == 'win32-x64':
            evidence = row['requirements']['installer-semver']['qualification']
            need(policy['upgradeMethods'][target] == 'NSIS_PER_USER_MANUAL'
                 and evidence['status'] == 'PASS_WINDOWS_MANUAL_NSIS_SEMVER_ROUNDTRIP'
                 and evidence['retainedInstallerVerified'] is True
                 and evidence['originalBRestored'] is True and evidence['realInstallerTransitions'] == 4,
                 'WINDOWS_RETAINED_INSTALLER_UPGRADE_NOT_ACCEPTED')
            result[target] = {'method': 'NSIS_PER_USER_MANUAL', 'versions': evidence['versions'],
                              'installerSha256': evidence['installerSha256']}
        elif target.startswith('darwin-'):
            closure = row['requirements']['mac-keychain-closure']
            baseline = closure.get('baseline', '')
            need(closure['archiveCount'] == (2 if baseline else 10), 'MAC_QUALIFICATION_ARCHIVES_CHANGED')
            baselines.add(baseline)
            # Darwin 24 is macOS 15. Require the actual selected minimum runner,
            # not only a newer OS that cannot establish minimum compatibility.
            version = row['native']['osVersion']
            need(re.fullmatch(r'[0-9]+(?:\.[0-9]+)*', version)
                 and int(version.split('.')[0]) == policy['minimumMacOS'] + 9,
                 'DECLARED_MINIMUM_MACOS_NOT_TESTED')
            need(policy['upgradeMethods'][target] == 'MANUAL_APPLICATION_REPLACEMENT', 'MAC_MANUAL_UPGRADE_POLICY_REQUIRED')
            raw = api.referenced(root, receipt['requirements']['data-roundtrip']['rawReport'])
            stages = raw['stages']
            versions = [stage['package']['version'] for stage in stages]
            need(len(versions) == 4 and versions[0] == versions[2] and versions[1] == versions[3]
                 and all(re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', value) for value in versions)
                 and tuple(map(int, versions[0].split('.'))) < tuple(map(int, versions[1].split('.')))
                 and versions[1] == manifest['candidate']['version'], 'MAC_REAL_SEMVER_UPGRADE_REQUIRED')
            need(raw['dataReusedWithoutReset'] is True and raw['databaseEditedByHarness'] is False
                 and raw['cleanupErrors'] == [] and len(stages) == 4
                 and all(stage['result'] == 'PASS_POSIX_APPLICATION_STAGE' and stage['packageUnchanged'] is True
                         and stage['applicationCleanup']['confirmed'] is True and stage['runtimeCleanup']['confirmed'] is True
                         for stage in stages), 'MAC_MANUAL_REPLACEMENT_NOT_ACCEPTED')
            need(row['requirements']['installation']['status'] == 'PASS', 'MAC_EXACT_DMG_ZIP_INSTALLATION_REQUIRED')
            result[target] = {'method': 'MANUAL_APPLICATION_REPLACEMENT', 'versions': versions,
                              'minimumMacOS': policy['minimumMacOS'], 'observedDarwin': version,
                              'artifactSha256': row['artifactSha256']}
        else:
            raise ValueError('LINUX_RELEASE_QUALIFICATION_ADAPTER_PENDING')
    need(len(baselines) <= 1, 'MAC_QUALIFICATION_BASELINE_MISMATCH')
    baseline = next(iter(baselines), '')
    return {'status': 'PASS_SELECTED_DISTRIBUTION_QUALIFICATION', 'targets': result,
            'suite': 'standard' if baseline else 'full', 'baseline': baseline,
            'automaticUpdateEndToEndQualified': False, 'trustedSigningQualified': False,
            'macOS13And14Qualified': False}
