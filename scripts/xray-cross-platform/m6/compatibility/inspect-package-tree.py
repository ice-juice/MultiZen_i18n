"""Read-only complete A/B inventories using the existing Windows NSIS algorithm."""
import argparse
import json
import os
from pathlib import Path
import platform
import runpy
import sys

BASE = Path(__file__).resolve().parent
ROOT = BASE.parents[3]
M4 = ROOT / 'scripts/xray-cross-platform/evidence/m4/product-ci/win32-x64'
BASELINE = '6ff86bcc19811531477c9e3edd3fbfb38cb40ca69e7bfe8b93ae56d6250a06ee'


def inspect(input_name, output_name):
    helper = runpy.run_path(str(ROOT / 'scripts/xray-cross-platform/m4/installation/windows/run-windows.py'))
    helper['check_context'](os.environ, sys.platform, platform.machine(), ROOT, True)
    need, no_links, read = helper['need'], helper['no_links'], helper['read']
    need(os.environ.get('GITHUB_JOB') == 'product' and os.environ.get('PRODUCT_PLATFORM') == 'win32-x64', 'SAME_WINDOWS_PRODUCT_JOB_REQUIRED')
    input_path = helper['owned_path'](input_name, BASE)
    output_path = helper['owned_path'](output_name, BASE, missing=True)
    need(output_path.suffix == '.json' and output_path != input_path, 'SEPARATE_JSON_OUTPUT_REQUIRED')
    bound = read(input_path)
    need(bound['kind'] == 'M6_COMPLETE_APPLICATION_INPUT' and bound['role'] in ('baseline', 'candidate'), 'COMPLETE_BOUND_INPUT_REQUIRED')
    executable = no_links(bound['executable'])
    if bound['role'] == 'baseline':
        provenance = bound['provenance']
        need(provenance['kind'] == 'M6_GENUINE_BASELINE_SOURCE_BUILD' and provenance['sourceCommit'] == BASELINE, 'GENUINE_SOURCE_BASELINE_REQUIRED')
        receipt_path = no_links(provenance['receiptPath'])
        need(receipt_path.is_relative_to(BASE) and helper['digest'](receipt_path) == provenance['receiptSha256'], 'BASELINE_RECEIPT_BINDING_CHANGED')
        receipt = read(receipt_path)
        need(receipt['status'] == 'PASS_BASELINE_SOURCE_PACKAGE' and receipt['sourceCodeUnchanged'] is True, 'BASELINE_BUILD_NOT_VERIFIED')
        for name, env_name in [('sourceCommit', 'GITHUB_SHA'), ('runId', 'GITHUB_RUN_ID'), ('runAttempt', 'GITHUB_RUN_ATTEMPT')]:
            need(receipt['context'][name] == os.environ[env_name], 'BASELINE_BUILD_FROM_ANOTHER_JOB')
        staging = receipt['staging']
        directory, checkout = no_links(staging['directory']), no_links(staging['checkout'])
        need(directory.parent == no_links(os.environ['RUNNER_TEMP']) and checkout.parent == directory, 'BASELINE_STAGING_OUTSIDE_OWNED_TEMP')
        marker_path = no_links(staging['marker'])
        need(marker_path.parent == directory and helper['digest'](marker_path) == staging['markerSha256'], 'BASELINE_OWNER_MARKER_CHANGED')
        marker = read(marker_path)
        need(marker['kind'] == 'M6_BASELINE_PRIVATE_STAGING' and marker['sourceCommit'] == BASELINE
             and marker['runId'] == os.environ['GITHUB_RUN_ID'] and marker['runAttempt'] == os.environ['GITHUB_RUN_ATTEMPT'], 'BASELINE_OWNER_IDENTITY_CHANGED')
        need(executable.is_relative_to(checkout) and str(executable) == receipt['executable'], 'BASELINE_EXECUTABLE_CHANGED')
    else:
        need(bound['provenance']['kind'] == 'M4_CANDIDATE_RECEIPT'
             and bound['provenance']['sourceCommit'] == os.environ['GITHUB_SHA'], 'CURRENT_B_SOURCE_REQUIRED')
        installed = read(no_links(M4 / 'windows-installation/evidence.json'))
        need(installed['status'] == 'PASS_WINDOWS_NSIS_INSTALLATION' and installed['sourceCommit'] == os.environ['GITHUB_SHA'], 'CURRENT_NSIS_INSTALLATION_REQUIRED')
        selected = helper['owned_path'](installed['installed']['executable'], ROOT / 'apps/desktop/release/xray-installation/windows')
        need(executable == selected, 'B_MUST_BE_THE_REAL_NSIS_MATRIX_EXECUTABLE')
    records = helper['inventory'](executable.parent)
    result = {'schemaVersion': 1, 'kind': 'M6_COMPLETE_PACKAGE_DIRECTORY_INVENTORY', 'role': bound['role'],
              'sourceCommit': bound['provenance']['sourceCommit'], 'runId': os.environ['GITHUB_RUN_ID'], 'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'],
              'executable': str(executable), 'inputSha256': helper['digest'](input_path),
              'inventorySha256': helper['inventory_hash'](records), 'files': sum(row['type'] == 'file' for row in records),
              'totalBytes': sum(row.get('bytes', 0) for row in records)}
    helper['write'](output_path, result)
    print(json.dumps(result))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input', required=True, help='Repository-relative bound complete-package input')
    parser.add_argument('--output', required=True, help='Repository-relative task evidence JSON')
    options = parser.parse_args()
    inspect(options.input, options.output)
