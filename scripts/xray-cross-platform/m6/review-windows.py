"""Independently verify one retained Windows M6 bundle. No product execution or network."""
import argparse
import importlib.util
import json
from pathlib import Path
import sys
import subprocess

HERE = Path(__file__).resolve().parent
RELEASE = HERE / 'release'
spec = importlib.util.spec_from_file_location('windows_m6_aggregate', RELEASE / 'aggregate.py')
A = importlib.util.module_from_spec(spec)
spec.loader.exec_module(A)
TOOL_FILES = [*('scripts/xray-cross-platform/m6/release/' + name for name in A.IMPLEMENTATION_FILES),
              'scripts/xray-cross-platform/m6/review-windows.py']


def read_receipt(root):
    path = A.owned_file(root, 'receipt.json')
    return A.referenced(root, {'path': 'receipt.json', 'sha256': A.digest(path)})


def verify_sources(root, receipt, repository):
    common = receipt['candidate']
    source, inputs = A.CANONICAL.source_manifest(repository, common['sourceCommit'])
    retained = A.referenced(root, receipt['sourceManifest'], max_bytes=A.CANONICAL.MAX_MANIFEST_BYTES)
    A.need(source == retained, 'CANONICAL_GIT_TREE_DIFFERS')
    A.need(common['gitObjectFormat'] == source['gitObjectFormat']
           and common['canonicalSourceManifestSha256'] == receipt['sourceManifest']['sha256'], 'CANONICAL_SOURCE_IDENTITY_DIFFERS')
    lock = A.referenced(root, receipt['lockfile'], as_json=False)
    A.need(lock.read_bytes() == inputs['yarn.lock'] and common['lockfileSha256'] == receipt['lockfile']['sha256'], 'CANONICAL_LOCKFILE_DIFFERS')
    A.need(common['version'] == json.loads(inputs['apps/desktop/package.json'])['version']
           and common['toolchain'] == A.CONTRACT['toolchain'], 'CANONICAL_VERSION_OR_TOOLCHAIN_DIFFERS')
    tool_root = HERE.parents[2]
    observed = {name: A.digest(A.owned_file(tool_root, name)) for name in TOOL_FILES}
    A.CANONICAL.validate_checkout({'sourceCommit': common['sourceCommit'], 'platformKey': 'win32-x64' if sys.platform == 'win32' else 'linux-x64',
                                  'sourceSha256': observed}, source)
    return source


def review(bundle, repository):
    result = {'schemaVersion': 1, 'kind': 'WINDOWS_M6_INDEPENDENT_REVIEW', 'status': 'BLOCKED_WINDOWS_M6',
              'platformKey': 'win32-x64', 'publicationAuthorized': False, 'automaticUpdateValidated': False,
              'minimumWindowsVersionValidated': False, 'allPlatformM6Complete': False, 'blockers': []}
    try:
        root = Path(bundle).resolve(strict=True)
        receipt = read_receipt(root)
        A.need(receipt.get('platformKey') == 'win32-x64', 'WINDOWS_ONLY_BUNDLE_REQUIRED')
        A.need(receipt.get('blockers') == [], 'NATIVE_RECEIPT_HAS_BLOCKERS')
        source = verify_sources(root, receipt, repository)
        checked = A.validate_target(root, 'win32-x64', receipt, receipt['candidate'], set(), source)
        result.update(sourceCommit=receipt['candidate']['sourceCommit'], version=receipt['candidate']['version'],
                      run=receipt['run'], native=receipt['native'], receiptSha256=A.digest(root / 'receipt.json'),
                      requirements=checked['requirements'], artifacts=receipt['artifacts'],
                      packagedUpdater=checked['packagedUpdater'], sourcePathsBound=len(source['files']))
        A.need(checked['status'] == 'PASS' and not checked['blockedRequirements'],
               'WINDOWS_REQUIREMENTS_FAILED:' + ','.join(checked['blockedRequirements']))
        result['status'] = 'PASS_WINDOWS_M6'
    except (ValueError, KeyError, TypeError, OSError, AttributeError, subprocess.SubprocessError) as error:
        result['blockers'].append(str(error)[:2000])
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bundle', type=Path, required=True)
    parser.add_argument('--source-repository', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    # Never overwrite raw evidence or an earlier independent verdict.
    if args.output.exists(): parser.error('NEW_REVIEW_OUTPUT_REQUIRED')
    value = review(args.bundle, args.source_repository)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open('x', encoding='utf-8', newline='\n') as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write('\n')
    print(json.dumps({key: value[key] for key in ('status', 'platformKey', 'blockers')}))
    return 0 if value['status'] == 'PASS_WINDOWS_M6' else 2


if __name__ == '__main__':
    raise SystemExit(main())
