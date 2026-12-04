"""Configure only the official Electron helper in an exact owned negative package copy."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import uuid

BASE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('m5_negative_copy_helper', BASE / 'sandbox-helpers.py')
HELPERS = importlib.util.module_from_spec(spec); spec.loader.exec_module(HELPERS)
ROOT, need = HELPERS.ROOT, HELPERS.need
CASES = {'baseline', 'manifest-missing', 'platform-mismatch', 'manifest-hash-mismatch', 'core-truncated', 'host-not-executable', 'resource-symlink-escape'}


def copy_scope(executable):
    base = ROOT / 'scripts/xray-cross-platform/m4/product/.runtime/package-negatives'
    relative = executable.relative_to(base)
    need(len(relative.parts) == 5 and relative.parts[1] in CASES and relative.parts[2] == 'product', 'EXACT_NEGATIVE_COPY_SCOPE_REQUIRED')
    run = uuid.UUID(relative.parts[0]); need(str(run) == relative.parts[0] and run.version == 4, 'NEGATIVE_RUN_UUID_REQUIRED')
    need(re.fullmatch(r'[A-Za-z0-9@._-]+', relative.parts[3]) and re.fullmatch(r'[A-Za-z0-9@._-]+', relative.parts[4]), 'NEGATIVE_COPY_NAME_INVALID')
    need(executable.resolve(strict=True) == executable, 'NEGATIVE_COPY_LINK_REFUSED')
    return executable.parent


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--executable', type=Path, required=True)
    parser.add_argument('--candidate', type=Path, required=True)
    parser.add_argument('--runtime-report', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args(argv)
    report = {'status': 'REFUSED', 'scope': 'One exact copied official Electron helper; no sandbox acceptance'}
    try:
        HELPERS.M0_GUARDS.check_context(os.environ)
        need(os.environ.get('PRODUCT_PHASE') == 'm5', 'EXPLICIT_M5_JOB_REQUIRED')
        target = os.environ['PRODUCT_PLATFORM']; candidate = HELPERS.read(args.candidate)
        need(candidate['platformKey'] == target and candidate['sourceCommit'] == os.environ['GITHUB_SHA'], 'EXACT_PRODUCT_CANDIDATE_REQUIRED')
        executable = args.executable.absolute(); root = copy_scope(executable)
        _prepared, _private, _electron, official_helper = HELPERS.pinned_electron(args.runtime_report, target)
        HELPERS.M0_GUARDS.regular_file(executable, root)
        need(HELPERS.digest(executable) == candidate['executableSha256']
             and HELPERS.digest(root / 'resources/app.asar') == candidate['appAsarSha256'], 'COPIED_PRODUCT_MAIN_BYTES_DIFFER')
        helper = root / 'chrome-sandbox'; observed = HELPERS.M0_GUARDS.regular_file(helper, root)
        need(HELPERS.digest(helper) == HELPERS.digest(official_helper), 'COPIED_HELPER_NOT_OFFICIAL_ELECTRON')
        HELPERS.elf(executable, target); HELPERS.elf(helper, target)
        before = HELPERS.M0_GUARDS.metadata(helper, observed)
        identity = {**before, 'requestingUid': os.geteuid()}
        result = subprocess.run(['/usr/bin/sudo', '-n', '--', '/usr/bin/python3', '-I', '-c', HELPERS.M0_GUARDS.PRIVILEGED_OPERATION,
                                 str(helper), str(root), json.dumps(identity)], capture_output=True, timeout=20, check=False)
        need(result.returncode == 0, 'COPIED_EXACT_HELPER_CONFIGURATION_FAILED')
        after = HELPERS.M0_GUARDS.metadata(helper, HELPERS.M0_GUARDS.regular_file(helper, root))
        need(all(before[name] == after[name] for name in ('sha256', 'device', 'inode', 'bytes'))
             and after['uid'] == after['gid'] == 0 and after['mode'] == '0o4755', 'COPIED_HELPER_READBACK_FAILED')
        report.update(status='PASS_COPIED_PRODUCT_HELPER', platformKey=target, sourceCommit=candidate['sourceCommit'],
                      executable=executable.relative_to(ROOT).as_posix(), executableSha256=candidate['executableSha256'],
                      candidateSha256=HELPERS.digest(args.candidate), officialHelperSha256=HELPERS.digest(official_helper), before=before, after=after)
    except Exception as error: report['reasonCode'] = str(error) if isinstance(error, RuntimeError) else type(error).__name__
    output = args.output.resolve(); need(output.is_relative_to(ROOT / 'scripts/xray-cross-platform'), 'TASK_EVIDENCE_PATH_REQUIRED')
    report['sourceSha256'] = HELPERS.digest(Path(__file__))
    output.parent.mkdir(parents=True, exist_ok=True); output.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    print(json.dumps(report)); return 0 if report['status'] == 'PASS_COPIED_PRODUCT_HELPER' else 2


if __name__ == '__main__': raise SystemExit(main())
