"""Inspect exact M5 helper candidates; --apply is restricted to ephemeral native GitHub Linux.

This module never changes userns/sysctl/AppArmor policy. It reuses M0's reviewed
single-file-descriptor privileged operation without editing that historical file.
"""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import sys

BASE = Path(__file__).resolve().parent
ROOT = BASE.parents[3]
DESKTOP = ROOT / 'apps/desktop'
M0 = ROOT / 'scripts/xray-cross-platform/m0/platform-acceptance'
SPEC = importlib.util.spec_from_file_location('m5_reviewed_m0_sandbox', M0 / 'configure-linux-sandbox.py')
M0_GUARDS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(M0_GUARDS)
POLICY_SPEC = importlib.util.spec_from_file_location('m5_chromium_inventory_contract', BASE / 'apparmor-policy.py')
POLICY = importlib.util.module_from_spec(POLICY_SPEC)
POLICY_SPEC.loader.exec_module(POLICY)
TARGETS = {'linux-x64': 62, 'linux-arm64': 183}


def need(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def read(path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def digest(path):
    return M0_GUARDS.digest(Path(path))


def scoped(path, root):
    path = Path(path).absolute()
    need(path.is_relative_to(root) and path != root, 'PATH_OUTSIDE_ROLE_SCOPE')
    need(path.resolve(strict=True) == path, 'SYMLINK_PATH_REJECTED')
    return path


def relative_file(root, value):
    need(isinstance(value, str) and value and '\\' not in value and ':' not in value, 'PORTABLE_RELATIVE_PATH_REQUIRED')
    part = PurePosixPath(value)
    need(not part.is_absolute() and '..' not in part.parts, 'RELATIVE_PATH_ESCAPE')
    path = scoped(root / value, root)
    M0_GUARDS.regular_file(path, root)
    return path


def elf(path, target):
    with Path(path).open('rb') as stream:
        header = stream.read(64)
    need(len(header) == 64 and header[:6] == b'\x7fELF\x02\x01', 'ELF64_LE_REQUIRED')
    need(int.from_bytes(header[18:20], 'little') == TARGETS[target], 'NATIVE_ELF_ARCH_MISMATCH')


def pinned_electron(report_path, target):
    report = read(report_path)
    need(report['result'] == 'PASS' and report['electronVersion'] == '33.4.11', 'PINNED_ELECTRON_REPORT_REQUIRED')
    need(report['buildNode']['platform'] == 'linux' and report['buildNode']['arch'] == target.split('-')[1], 'ELECTRON_TARGET_MISMATCH')
    need(report['relativeExecutable'] == M0_GUARDS.ELECTRON_RELATIVE, 'ELECTRON_FIXED_PATH_MISMATCH')
    root = M0 / '.runtime/ci-electron-33.4.11'
    executable, helper = M0 / M0_GUARDS.ELECTRON_RELATIVE, M0 / M0_GUARDS.HELPER_RELATIVE
    M0_GUARDS.regular_file(executable, root); M0_GUARDS.regular_file(helper, root)
    need(digest(executable) == report['electronSha256'], 'PINNED_ELECTRON_DIGEST_MISMATCH')
    proof = report['linuxSandboxHelper']
    need(proof['relativePath'] == M0_GUARDS.HELPER_RELATIVE and digest(helper) == proof['sha256'], 'PINNED_HELPER_DIGEST_MISMATCH')
    elf(executable, target); elf(helper, target)
    return report, root, executable, helper


def portable_path(path):
    if path is None: return None
    value = Path(path).absolute()
    return value.relative_to(ROOT).as_posix() if value.is_relative_to(ROOT) else '<outside-workspace>'


def bound_userns_preflight(path, target):
    need(path is not None, 'UPSTREAM_HELPER_ABSENCE_REQUIRES_USERNS_PREFLIGHT')
    path = scoped(path, ROOT / 'scripts/xray-cross-platform/evidence/m5')
    report = read(path)
    need(report['status'] == 'PASS_LINUX_SANDBOX_PREFLIGHT' and report['platformKey'] == target
         and report['sourceCommit'] == os.environ.get('GITHUB_SHA') and report['runId'] == os.environ.get('GITHUB_RUN_ID')
         and report['runAttempt'] == os.environ.get('GITHUB_RUN_ATTEMPT'), 'SAME_RUN_USERNS_PREFLIGHT_REQUIRED')
    strategy = report['engineStrategy']
    if strategy == 'native-userns':
        need(report['usernsRoute'] == 'not-restricted-by-recorded-sysctls'
             and report['usernsProbe']['status'] == 'PASS_REAL_UNPRIVILEGED_USERNS'
             and report['usernsProbe']['namespaceExited'] is True, 'REAL_USERNS_PROBE_REQUIRED')
    else:
        need(strategy == 'scoped-apparmor' and report['usernsRoute'] == 'apparmor-restricted', 'SCOPED_APPARMOR_ROUTE_REQUIRED')
    return {'path': portable_path(path), 'sha256': digest(path), 'strategy': strategy,
            'sourceCommit': report['sourceCommit'], 'runId': report['runId'], 'runAttempt': report['runAttempt']}


def inspect_candidate(args, diagnostics=None):
    def at(stage, path=None):
        if diagnostics is not None: diagnostics.update(stage=stage, path=portable_path(path))
    at('candidate-role')
    need(args.target in TARGETS, 'SUPPORTED_LINUX_TARGET_REQUIRED')
    if args.role in ('private-electron', 'packaged-electron'):
        need(args.electron_report is not None, 'ELECTRON_REPORT_REQUIRED')
        at('pinned-electron-inputs', args.electron_report)
        report, role_root, executable, helper = pinned_electron(args.electron_report, args.target)
        version = '33.4.11'
        proofs = {'electronReportSha256': digest(args.electron_report), 'officialHelperSha256': report['linuxSandboxHelper']['sha256']}
        if args.role == 'packaged-electron':
            need(args.product_candidate is not None, 'PRODUCT_CANDIDATE_REQUIRED')
            candidate = read(args.product_candidate)
            need(candidate['platformKey'] == args.target and candidate['sourceCommit'] == os.environ.get('GITHUB_SHA'), 'PRODUCT_CANDIDATE_IDENTITY_MISMATCH')
            executable = relative_file(ROOT, candidate['executable'])
            need(executable.is_relative_to(DESKTOP / 'release/xray-product-ci'), 'UNPACKED_PRODUCT_SCOPE_REQUIRED')
            role_root = executable.parent
            helper = role_root / 'chrome-sandbox'
            M0_GUARDS.regular_file(helper, role_root)
            need(digest(executable) == candidate['executableSha256'], 'PACKAGED_ELECTRON_DIGEST_MISMATCH')
            need(digest(helper) == proofs['officialHelperSha256'], 'PACKAGED_HELPER_NOT_PINNED_ELECTRON_HELPER')
            proofs['productCandidateSha256'] = digest(args.product_candidate)
            # This configures an official helper. Real packaged Electron version/ABI
            # and sandbox execution remain subsequent runtime acceptance evidence.
    else:
        need(args.engine_cache is not None and args.copied_user_data is not None, 'ENGINE_SOURCE_AND_COPY_REQUIRED')
        at('source-cache-scope', args.engine_cache); cache = scoped(args.engine_cache, ROOT / 'scripts/xray-cross-platform')
        at('copied-cache-scope', args.copied_user_data); data = scoped(args.copied_user_data, DESKTOP / 'release/network-acceptance/runs')
        need(data.name == 'userData' and re.fullmatch(r'[0-9a-f-]{36}', data.parent.name), 'OWNED_RUN_USERDATA_REQUIRED')
        source_path, copy_path = cache / 'engine-cache.json', data / 'engine-cache.json'
        at('source-engine-receipt', source_path); source = read(source_path)
        at('copied-engine-receipt', copy_path); copied = read(copy_path)
        for receipt in (source, copied):
            need(receipt['schemaVersion'] == 1 and receipt['task'] == 'xray-cross-platform' and receipt['platformKey'] == args.target
                 and receipt['verification'] == 'owned-file-inventory-sha256', 'OWNED_ENGINE_RECEIPT_REQUIRED')
        origin = source['provenance']
        need(origin['verified'] is True and origin['source'] == 'fresh-production-bootstrap-system-route'
             and origin['userSettingsRead'] is False and origin['userProfilesRead'] is False, 'FRESH_BOOTSTRAP_SOURCE_REQUIRED')
        need(copied['provenance']['verified'] is True and copied['provenance']['source'] == 'copied-owned-cache'
             and copied['provenance']['sourceReceiptSha256'] == digest(source_path), 'COPY_RECEIPT_NOT_BOUND_TO_SOURCE')
        engine = origin['engines']['cloakbrowser']; version = engine['version']
        need(engine['status'] == 'ready' and isinstance(version, str) and re.fullmatch(r'[0-9]+(?:\.[0-9]+){2,5}', version), 'CHROMIUM_VERSION_REQUIRED')
        relative = PurePosixPath(engine['binaryRelative'])
        need(relative.parts[:2] == ('chromium', 'cloakbrowser') and relative.name == 'chrome' and version in relative.parts, 'PINNED_CHROMIUM_LAYOUT_REQUIRED')
        at('chromium-helper-asset-contract', cache / (relative.parent / 'chrome-sandbox').as_posix())
        contract = POLICY.helper_asset_contract(source, copied, relative.as_posix())
        source_inventory = POLICY.verify_chromium_tree(cache, source, lambda path: at('source-chromium-inventory', path))
        copy_inventory = POLICY.verify_chromium_tree(data, copied, lambda path: at('copied-chromium-inventory', path))
        at('copied-chromium-binary', data / relative.as_posix()); executable = relative_file(data, relative.as_posix())
        at('source-chromium-binary', cache / relative.as_posix()); source_binary = relative_file(cache, relative.as_posix())
        checksum = digest(executable)
        need(checksum == digest(source_binary) == engine['binarySha256'], 'PINNED_CHROMIUM_BINARY_DIGEST_MISMATCH')
        helper = source_helper = None
        if contract['kind'] == 'shipped':
            at('source-declared-chromium-helper', cache / contract['expectedRelative'])
            source_helper = relative_file(cache, contract['expectedRelative'])
            at('copied-declared-chromium-helper', data / contract['expectedRelative'])
            helper = relative_file(data, contract['expectedRelative'])
        at('verified-source-copy-contract', source_path)
        POLICY.verify_receipts(source, copied, digest(source_path), args.target, relative.as_posix(), checksum,
                               digest(helper) if helper else None, contract if helper is None else None)
        role_root = data
        proofs = {'sourceEngineReceiptSha256': digest(source_path), 'copiedEngineReceiptSha256': digest(copy_path),
                  'sourceChromiumInventory': source_inventory, 'copiedChromiumInventory': copy_inventory,
                  'sourceHelperSha256': digest(source_helper) if source_helper else None, 'helperContract': contract}
        if helper is None:
            release = engine['publicRelease']
            need(release['distribution'] == 'public-github-archive' and re.fullmatch('[0-9a-f]{64}', release['archiveSha256']), 'VERIFIED_PUBLIC_ARCHIVE_REQUIRED_FOR_ABSENCE')
            at('bound-userns-preflight', getattr(args, 'preflight', None))
            preflight = bound_userns_preflight(getattr(args, 'preflight', None), args.target)
            elf(executable, args.target)
            return role_root, None, {'role': args.role, 'version': version, 'platformKey': args.target,
                'executable': executable.relative_to(ROOT).as_posix(), 'executableSha256': checksum, 'helper': None,
                'helperContract': contract, 'proofs': proofs, 'publicArchiveSha256': release['archiveSha256'], 'usernsPreflight': preflight,
                'sandboxRuntimeVerified': False, 'scope': 'Original sealed Chromium assets without a distributed SUID helper; userns route remains subject to live browser sandbox evidence'}
    at('exact-helper-file', helper)
    observed = M0_GUARDS.regular_file(helper, role_root)
    need(observed.st_uid in (os.geteuid(), 0), 'HELPER_OWNER_MISMATCH')
    need((stat.S_IMODE(observed.st_mode) & 0o022) == 0, 'WRITABLE_HELPER_REJECTED')
    elf(helper, args.target); elf(executable, args.target)
    return role_root, helper, {'role': args.role, 'version': version, 'platformKey': args.target,
        'executable': executable.relative_to(ROOT).as_posix(), 'executableSha256': digest(executable),
        'helper': helper.relative_to(ROOT).as_posix(), 'before': M0_GUARDS.metadata(helper, observed), 'proofs': proofs}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--role', choices=['private-electron', 'packaged-electron', 'copied-chromium'], required=True)
    parser.add_argument('--target', choices=sorted(TARGETS), required=True)
    parser.add_argument('--electron-report', type=Path)
    parser.add_argument('--product-candidate', type=Path)
    parser.add_argument('--engine-cache', type=Path)
    parser.add_argument('--copied-user-data', type=Path)
    parser.add_argument('--preflight', type=Path)
    parser.add_argument('--apply', action='store_true', help='Only an explicitly scheduled ephemeral GitHub-hosted Linux job may apply')
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args(argv)
    output = args.output.resolve()
    need(output.is_relative_to(ROOT / 'scripts/xray-cross-platform'), 'TASK_REPORT_PATH_REQUIRED')
    report = {'schemaVersion': 1, 'status': 'REFUSED', 'mode': 'apply' if args.apply else 'inspect',
              'sandboxBypassed': False, 'globalPolicyChanged': False, 'appImageMountVerified': False}
    diagnostics = {'stage': 'native-context', 'path': None}
    try:
        need(sys.platform == 'linux' and os.geteuid() != 0, 'ORDINARY_NATIVE_LINUX_USER_REQUIRED')
        M0_GUARDS.check_context(os.environ)
        expected = 'linux-x64' if M0_GUARDS.platform.machine() == 'x86_64' else 'linux-arm64'
        need(args.target == expected, 'NATIVE_ARCH_MISMATCH')
        root, helper, candidate = inspect_candidate(args, diagnostics)
        report.update(candidate)
        if helper is None:
            report.update(status='VERIFIED_CHROMIUM_USERNS_INPUTS', privilegedTargetCount=0, helperConfigured=False, sandboxRuntimeVerified=False)
        elif args.apply:
            diagnostics.update(stage='single-helper-privilege-change', path=portable_path(helper))
            identity = {**candidate['before'], 'requestingUid': os.geteuid()}
            result = subprocess.run(['/usr/bin/sudo', '-n', '--', '/usr/bin/python3', '-I', '-c', M0_GUARDS.PRIVILEGED_OPERATION,
                                     str(helper), str(root), json.dumps(identity)], capture_output=True, text=True, timeout=20)
            report['privilegedExitCode'] = result.returncode
            need(result.returncode == 0, 'EXACT_HELPER_CONFIGURATION_FAILED')
            after = M0_GUARDS.metadata(helper, M0_GUARDS.regular_file(helper, root))
            need(all(after[field] == candidate['before'][field] for field in ('sha256', 'device', 'inode', 'bytes')), 'HELPER_CONTENT_OR_IDENTITY_CHANGED')
            need(after['uid'] == after['gid'] == 0 and after['mode'] == '0o4755', 'HELPER_PERMISSION_VERIFICATION_FAILED')
            report.update(status='PASS_EXACT_HELPER_CONFIGURATION', after=after, privilegedTargetCount=1)
        else:
            report.update(status='READY_FOR_EXACT_HELPER_CONFIGURATION', privilegedTargetCount=0)
    except (RuntimeError, OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as error:
        reason = str(error) if isinstance(error, RuntimeError) else 'HELPER_BOUND_INPUT_MISSING' if isinstance(error, FileNotFoundError) else 'HELPER_PROOF_OR_OS_FAILURE'
        report.update(errorType=type(error).__name__, reasonCode=reason,
                      failure={**diagnostics, 'errno': getattr(error, 'errno', None), 'osPath': portable_path(getattr(error, 'filename', None))})
    report['sourceSha256'] = {'helper': digest(Path(__file__)), 'm0SingleDescriptorGuard': digest(M0 / 'configure-linux-sandbox.py'),
                            'chromiumInventoryGuard': digest(BASE / 'apparmor-policy.py')}
    report['limitations'] = ['SUID helper preparation does not override LinuxSandboxManager decisions',
        'Actual launch arguments and sandbox behavior require independent native verification',
        'No global sysctl/AppArmor change and no AppImage acceptance']
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    print(json.dumps(report))
    return 0 if report['status'].startswith(('READY_', 'PASS_')) or report['status'] == 'VERIFIED_CHROMIUM_USERNS_INPUTS' else 2


if __name__ == '__main__':
    raise SystemExit(main())
