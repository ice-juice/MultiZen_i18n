"""Select only this job's already tested distribution files for the receipt producer."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


CONTEXT = load('native_retention_context', HERE / 'collect-actions-context.py')


def digest(path):
    value = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(block)
    return value.hexdigest()


def read(path):
    if path.stat().st_size > 2 * 1024 * 1024:
        raise ValueError('BOUNDED_RECEIPT_REQUIRED')
    return json.loads(path.read_text(encoding='utf-8'))


def exact_file(root, relative):
    relative = Path(relative)
    if relative.is_absolute() or '..' in relative.parts:
        raise ValueError('OWNED_DISTRIBUTION_PATH_REQUIRED')
    path = root / relative
    if path.resolve(strict=True) != path or not path.is_file():
        raise ValueError('DISTRIBUTION_REDIRECTED_OR_MISSING')
    for parent in [path, *path.parents]:
        if parent == root:
            break
        item = parent.lstat()
        if parent.is_symlink() or getattr(item, 'st_file_attributes', 0) & 0x400:
            raise ValueError('DISTRIBUTION_LINK_OR_REPARSE_POINT')
    return path


def choose_artifacts(root, target, context, candidate, installation):
    if candidate['sourceCommit'] != context['sourceCommit'] or candidate['platformKey'] != target:
        raise ValueError('CANDIDATE_IDENTITY_MISMATCH')
    package_root = root / f"apps/desktop/release/xray-product-ci/product-ci-{context['runId']}-{context['runAttempt']}/{target}"
    executable = exact_file(root, candidate['executable'])
    if not executable.is_relative_to(package_root) or package_root.resolve(strict=True) != package_root:
        raise ValueError('SAME_JOB_NORMAL_PACKAGE_REQUIRED')
    if target == 'win32-x64':
        original, produced = candidate['nsisInstaller'], installation['producer']
        if produced['mode'] != 'normal-package-existing-installer' or original['path'] != produced['installer']:
            raise ValueError('ORIGINAL_NORMAL_NSIS_REQUIRED')
        if original['publish'] != 'never' or produced['publish'] != 'never':
            raise ValueError('NSIS_PUBLISH_MODE_CHANGED')
        path = exact_file(root, original['path'])
        if path.parent != package_root or len(list(package_root.glob('*.exe'))) != 1:
            raise ValueError('ONE_SAME_JOB_NORMAL_NSIS_REQUIRED')
        if (digest(path) != installation['installed']['installerSha256'] or digest(path) != original['sha256']
                or digest(path) != produced['installerSha256'] or path.stat().st_size != original['bytes']):
            raise ValueError('INSTALLED_NSIS_BYTES_CHANGED')
        config_file = exact_file(root, original['config'])
        config = read(config_file)
        if (digest(config_file) != original['configSha256'] or digest(config_file) != produced['configSha256']
                or 'publish' in config or Path(config['extends']) != root / 'apps/desktop/packaging/windows/x64.json'):
            raise ValueError('NORMAL_NSIS_CONFIGURATION_CHANGED')
        return {'nsis': path}
    hashes = {'appimage': installation['artifactSha256']} if target.startswith('linux-') else installation['artifactSha256']
    suffixes = {'appimage': '.AppImage', 'dmg': '.dmg', 'zip': '.zip'}
    selected = {}
    for role, expected in hashes.items():
        matches = []
        for item in package_root.iterdir():
            if item.name.endswith(suffixes[role]):
                file = exact_file(root, item.relative_to(root))
                if digest(file) == expected:
                    matches.append(file)
        if len(matches) != 1:
            raise ValueError('ONE_ALREADY_TESTED_DISTRIBUTION_REQUIRED:' + role)
        selected[role] = matches[0]
    return selected


def main(output, environment):
    expected = CONTEXT.context(environment)
    if any(environment.get(key) for key in ('GH_TOKEN', 'GITHUB_TOKEN', 'XRAY_ENGINE_GITHUB_TOKEN')):
        raise ValueError('RETENTION_MUST_NOT_INHERIT_API_TOKEN')
    if Path(environment['GITHUB_WORKSPACE']).resolve() != ROOT:
        raise ValueError('EXACT_WORKSPACE_REQUIRED')
    target = expected['platformKey']
    phase = 'm5' if target.startswith('linux-') else 'm4'
    reports = ROOT / f'scripts/xray-cross-platform/evidence/{phase}/product-ci/{target}'
    producer = load('native_receipt_producer', HERE / 'release/produce.py')
    candidate = read(reports / 'candidate.json')
    installation = read(reports / producer.layout(target)['installation'])
    artifacts = choose_artifacts(ROOT, target, expected, candidate, installation)
    context_root = ROOT / f'scripts/xray-cross-platform/evidence/m6/actions-context/{target}'
    roundtrip = (reports / 'm6-roundtrip' if target.startswith('linux-') else
                 HERE / ('compatibility/evidence/windows-roundtrip' if target == 'win32-x64' else f'compatibility/posix/evidence/keychain-roundtrip/{target}'))
    disabled = (HERE / 'compatibility/disabled/evidence/windows' if target == 'win32-x64'
                else HERE / f'compatibility/disabled-macos/evidence/{target}' if target.startswith('darwin-') else reports / 'm6-disabled')
    disabled_preparation = HERE / f'compatibility/disabled-linux/evidence/ci/{target}/preparation.json' if target.startswith('linux-') else None
    installer_roundtrip = HERE / 'installer-compatibility/evidence/windows' if target == 'win32-x64' else None
    mac_keychain = HERE / f'compatibility/posix/evidence/keychain-fixture/{target}/business-proof' if target.startswith('darwin-') else None
    mac_keychain_closure = HERE / f'compatibility/posix/evidence/keychain-business-admission/{target}' if target.startswith('darwin-') else None
    command = [sys.executable, '-B', str(HERE / 'release/produce.py'), '--source-repository', str(ROOT),
               '--reports', str(reports), '--target', target, '--output', str(output)]
    for role, path in artifacts.items():
        command += ['--artifact', role + '=' + str(path)]
    for flag, path in [('--run-record', context_root / 'run.json'), ('--job-record', context_root / 'job.json'),
                       ('--roundtrip', roundtrip), ('--disabled', disabled), ('--disabled-preparation', disabled_preparation),
                       ('--installer-roundtrip', installer_roundtrip), ('--mac-keychain', mac_keychain),
                       ('--mac-keychain-closure', mac_keychain_closure)]:
        if path is not None and path.exists():
            command += [flag, str(path)]
    return subprocess.run(command, check=False, timeout=600, env=dict(environment)).returncode


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    sys.exit(main(args.output, os.environ))
