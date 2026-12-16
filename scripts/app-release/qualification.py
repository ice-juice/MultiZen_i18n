"""Choose the release checks from the committed delta to the last full release."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
STABLE = re.compile(r'v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)')
DESKTOP = 'apps/desktop/package.json'


def git(*args):
    return subprocess.check_output(['git', '-C', str(ROOT), *args], timeout=60)


def low_risk(name):
    return (name in ('README.md', 'CHANGELOG.md', 'apps/desktop/src/renderer/src/styles.css')
            or (name.startswith('docs/') and name.endswith('.md'))
            or (name.startswith('apps/desktop/src/shared/i18n/locales/') and name.endswith('.json')))


def select(request, operation, baseline, head, read=git):
    if request not in ('quick', 'standard', 'full'):
        raise ValueError('UNKNOWN_RELEASE_QUALIFICATION')
    if request == 'quick':
        if operation != 'build':
            raise ValueError('PREVIEW_CANNOT_PUBLISH')
        return 'quick'
    if request == 'full' or not STABLE.fullmatch(baseline or ''):
        return 'full'
    if not re.fullmatch('[0-9a-f]{64}', head):
        return 'full'
    try:
        base = read('rev-parse', '--verify', 'refs/tags/' + baseline + '^{commit}').decode().strip()
        if not re.fullmatch('[0-9a-f]{64}', base) or head == base:
            return 'full'
        read('merge-base', '--is-ancestor', base, head)
        files = read('diff', '--no-renames', '--name-only', '-z', base, head).decode().split('\0')
        if any(name and name != DESKTOP and not low_risk(name) for name in files):
            return 'full'
        old = json.loads(read('show', base + ':' + DESKTOP))
        new = json.loads(read('show', head + ':' + DESKTOP))
        version = new.pop('version')
        if 'v' + old.pop('version') != baseline or not STABLE.fullmatch('v' + version):
            return 'full'
        if tuple(map(int, version.split('.'))) <= tuple(map(int, baseline[1:].split('.'))):
            return 'full'
        return 'standard' if old == new else 'full'
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, AttributeError):
        return 'full'


def latest_full(client, required_tag=None):
    """Use published stable releases only, never the previous failed build tag."""
    prefix = '/repos/ice-juice/MultiZen_i18n/releases'
    if required_tag:
        if not STABLE.fullmatch(required_tag):
            raise ValueError('INVALID_BASELINE_TAG')
        releases = [client.request('GET', prefix + '/tags/' + required_tag)]
    else:
        releases = client.request('GET', prefix + '?per_page=100&page=1')
    for release in releases:
        tag = release.get('tag_name', '')
        if release.get('draft') is not False or release.get('prerelease') is not False or not STABLE.fullmatch(tag):
            continue
        if required_tag and tag != required_tag:
            continue
        if release.get('html_url') != 'https://github.com/ice-juice/MultiZen_i18n/releases/tag/' + tag:
            continue
        body = release.get('body') or ''
        marker = re.search(r'<!-- multizen-accepted-plan-sha256:([0-9a-f]{64}) -->', body)
        if not marker:
            continue
        if not body.endswith('<!-- multizen-qualification:full -->\n') and not body.endswith('<!-- multizen-qualification:full -->'):
            if tag != 'v0.4.17' or marker[1] != '95c84ce2d4acfea10c0311478757ef40bcf48b72915b703f97436dae4791afa4':
                continue
        candidate = re.search(r'^Candidate: `([0-9a-f]{64})`', body, re.MULTILINE)
        if not candidate:
            continue
        client.verify_ref(tag, candidate[1])
        if git('rev-parse', '--verify', 'refs/tags/' + tag + '^{commit}').decode().strip() != candidate[1]:
            raise ValueError('BASELINE_TAG_CHANGED')
        return tag
    return ''


def main():
    sys.path.insert(0, str(ROOT / 'scripts/xray-cross-platform/m6/publish'))
    from transport import GitHub
    request = os.environ.get('QUALIFICATION') or 'full'
    operation = os.environ.get('RELEASE_OPERATION') or 'build'
    baseline = ''
    if request == 'standard' and not operation.startswith('resume-'):
        try:
            baseline = latest_full(GitHub(os.environ['GH_TOKEN']))
        except (ValueError, OSError, subprocess.SubprocessError, KeyError, TypeError):
            print('Baseline unavailable. Running full qualification.')
    mode = select(request, operation, baseline, os.environ['GITHUB_SHA'])
    print(json.dumps({'requested': request, 'effective': mode, 'baseline': baseline}))
    with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf-8') as output:
        output.write(f"mode={mode}\nbaseline={baseline if mode == 'standard' else ''}\n")


if __name__ == '__main__':
    main()
