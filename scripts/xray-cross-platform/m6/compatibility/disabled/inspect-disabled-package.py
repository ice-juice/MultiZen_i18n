"""Read-only D directory inventory using the existing native Windows inventory algorithm."""
import argparse
import json
import os
from pathlib import Path
import platform
import runpy
import sys

BASE = Path(__file__).resolve().parent
ROOT = BASE.parents[4]


def inspect(preparation, output):
    helper = runpy.run_path(str(ROOT / 'scripts/xray-cross-platform/m4/installation/windows/run-windows.py'))
    helper['check_context'](os.environ, sys.platform, platform.machine(), ROOT, True)
    need, no_links, read = helper['need'], helper['no_links'], helper['read']
    need(os.environ.get('GITHUB_JOB') == 'product' and os.environ.get('PRODUCT_PLATFORM') == 'win32-x64', 'SAME_WINDOWS_PRODUCT_JOB_REQUIRED')
    prepared_path = helper['owned_path'](preparation, BASE)
    output_path = helper['owned_path'](output, BASE, missing=True)
    need(output_path != prepared_path and output_path.suffix == '.json', 'SEPARATE_JSON_OUTPUT_REQUIRED')
    # Only the complete source preparation report has the inventory allowance.
    # The imported inventory helper keeps its 2 MiB bound for ordinary reports.
    info = prepared_path.stat()
    need(prepared_path.name == 'preparation.json' and info.st_nlink == 1 and info.st_size <= 8 * 1024 * 1024,
         'BOUNDED_SOURCE_PREPARATION_REQUIRED')
    prepared_bytes = prepared_path.read_bytes()
    need(len(prepared_bytes) <= 8 * 1024 * 1024, 'SOURCE_PREPARATION_TOO_LARGE')
    prepared = json.loads(prepared_bytes)
    need(prepared['kind'] == 'M6_DECLARED_DISABLED_PACKAGE_PREPARATION' and prepared['status'] == 'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION', 'DECLARED_D_PREPARATION_REQUIRED')
    for key, variable in [('sourceCommit', 'GITHUB_SHA'), ('runId', 'GITHUB_RUN_ID'), ('runAttempt', 'GITHUB_RUN_ATTEMPT')]:
        need(prepared[key] == os.environ[variable], 'D_PREPARATION_FROM_ANOTHER_JOB')
    source = prepared['source']
    need(source['soleParent'] == source['baseCommit'] == prepared['sourceCommit'] and source['disabledCommit'] == prepared['disabledCommit'], 'D_PARENT_PROVENANCE_INVALID')
    need(source['disabledCommit'] != source['baseCommit'] and source['policy']['disabledPlatforms'] == ['win32-x64'], 'D_POLICY_PROVENANCE_INVALID')
    staging = source['staging']
    directory, checkout = no_links(staging['directory']), no_links(staging['checkout'])
    need(directory.parent == no_links(os.environ['RUNNER_TEMP']) and checkout.parent == directory, 'D_STAGING_OUTSIDE_OWNED_TEMP')
    marker_path = no_links(staging['marker'])
    need(marker_path.parent == directory and helper['digest'](marker_path) == staging['markerSha256'], 'D_OWNER_MARKER_CHANGED')
    marker = read(marker_path)
    need(marker['kind'] == 'M6_DECLARED_DISABLED_PRIVATE_SOURCE' and marker['baseCommit'] == prepared['sourceCommit']
         and marker['runId'] == prepared['runId'] and marker['runAttempt'] == prepared['runAttempt'], 'D_OWNER_IDENTITY_CHANGED')
    executable = no_links(prepared['executable'])
    need(executable == checkout / 'apps/desktop/release/disabled-output/win-unpacked/MultiZen.exe', 'D_EXECUTABLE_OUTSIDE_DECLARED_PACKAGE')
    need(helper['digest'](executable) == prepared['package']['executableSha256'], 'D_EXECUTABLE_CHANGED')
    records = helper['inventory'](executable.parent)
    result = {'schemaVersion': 1, 'kind': 'M6_DECLARED_DISABLED_PACKAGE_INVENTORY', 'role': 'D',
              'sourceCommit': source['disabledCommit'], 'baseCommit': source['baseCommit'], 'runId': prepared['runId'], 'runAttempt': prepared['runAttempt'],
              'preparationSha256': helper['digest'](prepared_path), 'inventorySha256': helper['inventory_hash'](records),
              'files': sum(row['type'] == 'file' for row in records), 'totalBytes': sum(row.get('bytes', 0) for row in records)}
    helper['write'](output_path, result)
    print(json.dumps(result))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--preparation', required=True)
    parser.add_argument('--output', required=True)
    args = parser.parse_args()
    inspect(args.preparation, args.output)
