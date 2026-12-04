"""Recheck the same M4 Mac DMG/ZIP installed copies without mounting or installing."""
import argparse
import json
import os
from pathlib import Path
import runpy
import stat

BASE = Path(__file__).resolve().parent
ROOT = BASE.parents[4]


def inspect():
    helper = runpy.run_path(str(ROOT / 'scripts/xray-cross-platform/m4/installation/run-macos.py'))
    target = os.environ['PRODUCT_PLATFORM']
    if target not in ('darwin-arm64', 'darwin-x64') or os.environ.get('GITHUB_JOB') != 'product':
        raise ValueError('SAME_NATIVE_MAC_PRODUCT_JOB_REQUIRED')
    directory = ROOT / 'scripts/xray-cross-platform/evidence/m4/product-ci' / target
    candidate = helper['read'](directory / 'candidate.json')
    helper['check_context'](candidate)
    installation = helper['read'](directory / 'installation/evidence.json')
    matrix = helper['read'](directory / 'matrix-executables.json')
    need = helper['need']
    need(installation['status'] == 'PASS_MAC_DIRECTORY_INSTALLATION' and installation['platformKey'] == target
         and installation['sourceCommit'] == os.environ['GITHUB_SHA'], 'SAME_INSTALLED_MAC_B_REQUIRED')
    result = {'kind': 'M6_MAC_DISABLED_INSTALLED_B_INVENTORY', 'platformKey': target, 'sourceCommit': os.environ['GITHUB_SHA'],
              'runId': os.environ['GITHUB_RUN_ID'], 'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'], 'copies': {}}
    for kind, phase in [('dmg', 'product'), ('zip', 'shared')]:
        installed = installation['installed'][kind]
        executable = helper['owned_path'](installed['executable'], ROOT / 'apps/desktop/release/xray-installation')
        need(executable == helper['owned_path'](matrix[phase], ROOT / 'apps/desktop/release/xray-installation'), 'M4_MATRIX_EXECUTABLE_CHANGED')
        bundle = executable.parents[2]
        records = helper['inventory'](bundle)
        observed = helper['inventory_hash'](records)
        need(observed == installation['sourceInventorySha256'] == installed['inventorySha256'], 'M4_INSTALLED_B_DIRECTORY_CHANGED')
        for path in [bundle, *bundle.rglob('*')]:
            if not path.is_symlink():
                need(stat.S_IMODE(path.stat().st_mode) & 0o222 == 0, 'M4_INSTALLED_B_READONLY_CHANGED')
        result['copies'][kind] = {'executable': str(executable), 'bundle': str(bundle), 'inventorySha256': observed,
                                  'readonly': True, 'entries': len(records)}
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    output = args.output.absolute()
    if not output.is_relative_to(BASE) or output.suffix != '.json' or output.parent.resolve(strict=True) != output.parent:
        raise ValueError('OWNED_MAC_DISABLED_OUTPUT_REQUIRED')
    result = inspect()
    with output.open('x', encoding='utf-8') as stream:
        json.dump(result, stream, indent=2)
        stream.write('\n')
    print(json.dumps({'status': 'PASS_SAME_JOB_MAC_B_INVENTORY', 'copies': list(result['copies'])}))
