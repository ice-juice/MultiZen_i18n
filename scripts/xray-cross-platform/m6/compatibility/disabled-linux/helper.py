"""Reuse M0's reviewed single-FD helper operation for one independently built Linux D leaf."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[4]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


HELPERS = load('m6_linux_reviewed_helpers', ROOT / 'scripts/xray-cross-platform/m5/linux/sandbox-helpers.py')
LIFECYCLE = load('m6_linux_reviewed_lifecycle', ROOT / 'scripts/xray-cross-platform/m5/linux/lifecycle.py')
need = HELPERS.need


def policy_snapshot():
    result={}
    for name,path in [('unprivilegedUsernsClone','/proc/sys/kernel/unprivileged_userns_clone'),
                      ('apparmorRestrictUserns','/proc/sys/kernel/apparmor_restrict_unprivileged_userns'),
                      ('apparmorEnabled','/sys/module/apparmor/parameters/enabled')]:
        try:result[name]={'status':'present','value':Path(path).read_text().strip()}
        except FileNotFoundError:result[name]={'status':'absent','value':None}
        except OSError:result[name]={'status':'unknown','value':None}
    return result


def inputs():
    HELPERS.M0_GUARDS.check_context(os.environ)
    target = os.environ['PRODUCT_PLATFORM']
    need(target in ('linux-x64', 'linux-arm64') and os.environ.get('PRODUCT_PHASE') == 'm5'
         and os.environ.get('GITHUB_JOB') == 'linux-product' and not os.environ.get('XRAY_M5_SESSION_ID'), 'PRE_SESSION_M5_CONTEXT_REQUIRED')
    output = ROOT / 'scripts/xray-cross-platform/evidence/m5/product-ci' / target
    proof = HELPERS.read(output / 'prepared-runtime.json')
    need(proof['status'] == 'PASS_M5_PREPARED_RUNTIME' and proof['platformKey'] == target
         and proof['sourceCommit'] == os.environ['GITHUB_SHA'] and proof['runId'] == os.environ['GITHUB_RUN_ID']
         and proof['runAttempt'] == os.environ['GITHUB_RUN_ATTEMPT'], 'SAME_JOB_PREPARED_RUNTIME_REQUIRED')
    current = LIFECYCLE.private_snapshot(output / 'electron-runtime.json')
    need(current == proof['privateInputs'], 'M5_PRIVATE_RUNTIME_CHANGED')
    need(HELPERS.digest(output / 'private-helper.json') == proof['helperReceiptSha256'], 'M5_HELPER_RECEIPT_CHANGED')
    need(HELPERS.digest(output / 'sandbox-preflight.json') == proof['preflightSha256'], 'M5_PREFLIGHT_CHANGED')
    for name, expected in proof['preparationSources'].items():
        need(HELPERS.digest(ROOT / name) == expected, 'M5_PREPARATION_SOURCE_CHANGED')
    return target, proof, current


def owned_package(receipt, target, temp):
    owner_path = Path(receipt['ownerMarker'])
    directory = owner_path.parent
    need(directory.parent == temp and re.fullmatch(r'm6-linux-d-[A-Za-z0-9_-]+', directory.name), 'EXACT_OWNED_D_DIRECTORY_REQUIRED')
    HELPERS.M0_GUARDS.regular_file(owner_path, directory)
    owner = HELPERS.read(owner_path)
    need(owner['kind'] == 'M6_LINUX_DECLARED_DISABLED_PRIVATE_SOURCE' and owner['baseCommit'] == os.environ['GITHUB_SHA'] and owner['target'] == target
         and owner['runId'] == os.environ['GITHUB_RUN_ID'] and owner['runAttempt'] == os.environ['GITHUB_RUN_ATTEMPT'], 'DISABLED_OWNER_MISMATCH')
    source = directory / 'source'
    need(owner['checkout'] == str(source), 'EXACT_DISABLED_SOURCE_REQUIRED')
    package = source / 'apps/desktop/release/disabled-output' / ('linux-unpacked' if target == 'linux-x64' else 'linux-arm64-unpacked')
    executable = package / '@multizendesktop'
    need(receipt['kind'] == 'M6_DECLARED_LINUX_DISABLED_BEFORE_HELPER' and receipt['baseCommit'] == os.environ['GITHUB_SHA']
         and receipt['verificationSourceCommit'] == os.environ['GITHUB_SHA'] and receipt['executable'] == str(executable), 'OWNED_PACKAGE_RECEIPT_MISMATCH')
    provenance=receipt['source'];policy=provenance['policy']
    need(re.fullmatch('[0-9a-f]{64}',receipt['disabledCommit']) and provenance['disabledCommit']==receipt['disabledCommit']
         and provenance['baseCommit']==provenance['soleParent']==receipt['baseCommit'] and provenance['target']==target
         and policy['path']=='apps/desktop/src/main/xray/XrayReleasePolicy.ts' and policy['disabledPlatforms']==[target], 'EXACT_DECLARED_D_SOURCE_REQUIRED')
    need(HELPERS.digest(source/policy['path'])==policy['afterSha256']
         and HELPERS.read(package/'resources/xray/manifest.runtime.json')['sourceCommit']==receipt['disabledCommit'],'D_SOURCE_OR_MANIFEST_CHANGED')
    HELPERS.M0_GUARDS.regular_file(executable, package)
    need(HELPERS.digest(executable) == receipt['package']['executableSha256']
         and HELPERS.digest(package / 'resources/app.asar') == receipt['package']['appAsarSha256'], 'D_PACKAGE_BYTES_CHANGED')
    helper = package / 'chrome-sandbox'
    observed = HELPERS.M0_GUARDS.regular_file(helper, package)
    HELPERS.elf(executable, target)
    HELPERS.elf(helper, target)
    return package, executable, helper, observed


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=['inspect', 'apply'])
    parser.add_argument('--package-receipt', type=Path)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args(argv)
    output = args.output.absolute()
    need(output.is_relative_to(HERE / 'evidence') and output.parent.resolve(strict=True) == output.parent and not output.exists(), 'NEW_LINUX_EVIDENCE_PATH_REQUIRED')
    report = {'status': 'REFUSED', 'kind': 'M6_LINUX_D_EXACT_HELPER_PREPARATION', 'sandboxRuntimeVerified': False,
              'appArmorGrantObtained': False, 'applicationLaunched': False, 'globalPolicyMutationAttempted': False}
    try:
        target, proof, before_private = inputs()
        report.update(platformKey=target, sourceCommit=os.environ['GITHUB_SHA'],
                      runId=os.environ['GITHUB_RUN_ID'], runAttempt=os.environ['GITHUB_RUN_ATTEMPT'], privateInputs=before_private)
        if args.mode == 'inspect':
            report['status'] = 'PASS_UNCHANGED_M5_PRIVATE_INPUTS'
        else:
            need(args.package_receipt is not None and args.package_receipt.absolute().is_relative_to(HERE / 'evidence'), 'LINUX_PACKAGE_RECEIPT_REQUIRED')
            HELPERS.M0_GUARDS.regular_file(args.package_receipt.absolute(), HERE)
            receipt = HELPERS.read(args.package_receipt)
            package, executable, helper, observed = owned_package(receipt, target, Path(os.environ['RUNNER_TEMP']).resolve(strict=True))
            before = HELPERS.M0_GUARDS.metadata(helper, observed)
            need(before['sha256'] == before_private['helper']['sha256'] == receipt['package']['helperSha256'], 'ONLY_THE_SAME_OFFICIAL_ELECTRON_HELPER_IS_ALLOWED')
            need(HELPERS.digest(executable) == before_private['electronSha256'], 'D_MUST_USE_THE_SAME_OFFICIAL_ELECTRON_VERSION')
            policy = policy_snapshot()
            report.update(before=before, policyBefore=policy, executableSha256=HELPERS.digest(executable), officialHelperSha256=before_private['helper']['sha256'])
            identity = {**before, 'requestingUid': os.geteuid()}
            result = subprocess.run(['/usr/bin/sudo', '-n', '--', '/usr/bin/python3', '-I', '-c', HELPERS.M0_GUARDS.PRIVILEGED_OPERATION,
                                     str(helper), str(package), json.dumps(identity)], capture_output=True, timeout=20, check=False)
            report['privilegedExitCode'] = result.returncode
            need(result.returncode == 0, 'EXACT_DECLARED_D_HELPER_CONFIGURATION_FAILED')
            after = HELPERS.M0_GUARDS.metadata(helper, HELPERS.M0_GUARDS.regular_file(helper, package))
            need(all(before[name] == after[name] for name in ('sha256', 'device', 'inode', 'bytes'))
                 and after['uid'] == after['gid'] == 0 and after['mode'] == '0o4755', 'D_HELPER_READBACK_FAILED')
            need(policy_snapshot() == policy, 'GLOBAL_NAMESPACE_POLICY_CHANGED')
            need(inputs()[2] == before_private, 'M5_PRIVATE_INPUT_CHANGED_DURING_D_PREPARATION')
            report.update(status='PASS_DECLARED_D_HELPER_CONFIGURATION', after=after, helper=str(helper), contentUnchanged=True,
                          privilegedTargetCount=1, policyAfter=policy_snapshot())
    except Exception as error:
        report['reasonCode'] = str(error) if isinstance(error, RuntimeError) else type(error).__name__
    report['sourceSha256'] = {str(path.relative_to(ROOT)).replace('\\', '/'): HELPERS.digest(path) for path in
        (Path(__file__), ROOT / 'scripts/xray-cross-platform/m0/platform-acceptance/configure-linux-sandbox.py',
         ROOT / 'scripts/xray-cross-platform/m5/linux/sandbox-helpers.py', ROOT / 'scripts/xray-cross-platform/m5/linux/lifecycle.py',
         ROOT / 'scripts/xray-cross-platform/m6/compatibility/disabled-linux/helper.py')}
    with output.open('x', encoding='utf-8') as stream:
        json.dump(report, stream, indent=2)
        stream.write('\n')
    print(json.dumps({'status': report['status'], 'applicationLaunched': False, 'sandboxRuntimeVerified': False}))
    return 0 if report['status'].startswith('PASS_') else 2


if __name__ == '__main__':
    raise SystemExit(main())
