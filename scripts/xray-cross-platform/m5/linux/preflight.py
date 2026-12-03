"""Bind fresh capability evidence and actually test the unrestricted userns route."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys

BASE = Path(__file__).resolve().parent
ROOT = BASE.parents[3]
spec = importlib.util.spec_from_file_location('m5_preflight_capabilities', BASE / 'capabilities.py')
CAP = importlib.util.module_from_spec(spec); spec.loader.exec_module(CAP)
need = CAP.need

USERNS_PROBE = r'''
import json, os
value = os.stat('/proc/self/ns/user')
print(json.dumps({'uid': os.getuid(), 'euid': os.geteuid(), 'gid': os.getgid(),
 'userNamespace': {'device': value.st_dev, 'inode': value.st_ino},
 'uidMap': open('/proc/self/uid_map').read().split(),
 'gidMap': open('/proc/self/gid_map').read().split(),
 'setgroups': open('/proc/self/setgroups').read().strip()}))
'''


def accept_namespace(proof, parent, uid, gid):
    need(proof['uid'] == proof['euid'] == proof['gid'] == 0, 'USERNS_ROOT_MAPPING_NOT_ACTIVE')
    need(proof['userNamespace'] != parent and proof['userNamespace']['inode'] > 0, 'USERNS_NAMESPACE_NOT_SEPARATED')
    need(proof['uidMap'] == ['0', str(uid), '1'] and proof['gidMap'] == ['0', str(gid), '1']
         and proof['setgroups'] == 'deny', 'USERNS_HOST_IDENTITY_MAPPING_MISMATCH')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--target', choices=sorted(CAP.TARGETS), required=True)
    parser.add_argument('--capabilities', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args(argv)
    output = args.output.resolve()
    need(output.is_relative_to(ROOT / 'scripts/xray-cross-platform/evidence/m5'), 'TASK_EVIDENCE_PATH_REQUIRED')
    report = {'status': 'BLOCKED_LINUX_SANDBOX_PREFLIGHT', 'globalPolicyChanged': False, 'profileInstalled': False,
              'scope': 'Actual user namespace capability or verified need for a later per-copy AppArmor lease'}
    try:
        native = CAP.native_context(args.target)
        capabilities = json.loads(args.capabilities.read_text(encoding='utf-8'))
        need(capabilities['scope'] == 'READ_ONLY_LINUX_ENVIRONMENT_CAPABILITIES' and capabilities['sourceUnchanged'] is True
             and capabilities['native']['sourceCommit'] == native['sourceCommit']
             and capabilities['native']['platformKey'] == args.target and capabilities['native']['runId'] == native['runId']
             and capabilities['native']['runAttempt'] == native['runAttempt'], 'SAME_RUN_CAPABILITIES_REQUIRED')
        need(capabilities['sourceSha256'] == CAP.frozen_sources(), 'CAPABILITIES_SOURCE_BINDING_CHANGED')
        route = capabilities['usernsRoute']
        report.update(platformKey=args.target, sourceCommit=native['sourceCommit'], runId=native['runId'], runAttempt=native['runAttempt'],
                      capabilitiesSha256=CAP.digest(args.capabilities), usernsRoute=route, policyBefore=capabilities['policyValues'])
        if route == 'apparmor-restricted':
            need(capabilities['status'] == 'PASS_READ_ONLY_ENVIRONMENT_CAPABILITIES'
                 and capabilities['canonicalCheckpoint']['status'] == 'READY_FOR_SCOPED_PROFILE_LIFECYCLE_TEST', 'SCOPED_APPARMOR_PREREQUISITES_MISSING')
            report.update(status='PASS_LINUX_SANDBOX_PREFLIGHT', engineStrategy='scoped-apparmor',
                          usernsProbe={'status': 'NOT_ATTEMPTED_OUTSIDE_SCOPED_PROFILE', 'functionalProofDeferredToRealBrowser': True})
        else:
            need(route == 'not-restricted-by-recorded-sysctls' and capabilities['canonicalCheckpoint']['status'] == 'NOT_REQUIRED_CURRENT_POLICY', 'UNSAFE_OR_UNKNOWN_USERNS_POLICY')
            parent = os.stat('/proc/self/ns/user')
            identity = {'device': parent.st_dev, 'inode': parent.st_ino}
            result = subprocess.run(['/usr/bin/unshare', '--user', '--map-root-user', '/usr/bin/python3', '-I', '-c', USERNS_PROBE],
                                    capture_output=True, timeout=10, check=False, env={'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8'})
            need(result.returncode == 0 and len(result.stdout) <= 8192, 'REAL_UNPRIVILEGED_USERNS_PROBE_FAILED')
            child = json.loads(result.stdout)
            accept_namespace(child, identity, os.getuid(), os.getgid())
            report.update(status='PASS_LINUX_SANDBOX_PREFLIGHT', engineStrategy='native-userns',
                          usernsProbe={'status': 'PASS_REAL_UNPRIVILEGED_USERNS', 'parentNamespace': identity, 'child': child,
                                       'probeSourceSha256': CAP.sha(USERNS_PROBE.encode()), 'namespaceExited': True})
    except Exception as error:
        report['reasonCode'] = str(error) if isinstance(error, RuntimeError) else type(error).__name__
    report['sourceSha256'] = {'preflight': CAP.digest(Path(__file__)), 'capabilities': CAP.digest(BASE / 'capabilities.py')}
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({'status': report['status'], 'strategy': report.get('engineStrategy'), 'reasonCode': report.get('reasonCode')}))
    return 0 if report['status'] == 'PASS_LINUX_SANDBOX_PREFLIGHT' else 2


if __name__ == '__main__': raise SystemExit(main())
