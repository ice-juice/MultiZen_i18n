"""One bounded public metadata capture; no credentials, binaries or license APIs.

GitHub REST was anonymously rate-limited during this investigation. This tool
normalizes official public HTML into the subset of REST fields our fixture uses;
it does not claim that the fixture is a raw REST response.
"""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import hashlib
import html
import json
from pathlib import Path
import re
import urllib.request

ROOT = Path(__file__).resolve().parents[5]
BASE = Path(__file__).resolve().parent
ORIGIN = 'https://github.com/CloakHQ/CloakBrowser'


def fetch(url):
    request = urllib.request.Request(url, headers={'User-Agent': 'MultiZen-public-release-research'})
    with urllib.request.urlopen(request, timeout=25) as response:
        data = response.read(2 * 1024 * 1024 + 1)
        if len(data) > 2 * 1024 * 1024:
            raise RuntimeError('PUBLIC_METADATA_TOO_LARGE')
        return data.decode('utf-8'), {'url': url, 'status': response.status, 'sha256': hashlib.sha256(data).hexdigest(),
                                     'serverDate': response.headers.get('Date')}


def capture():
    releases, sources = [], []
    for page in range(1, 5):  # Four HTML pages observed in official navigation; never unbounded.
        text, provenance = fetch(ORIGIN + '/releases?page=' + str(page))
        sources.append(provenance)
        titles = list(re.finditer(r'<a href="/CloakHQ/CloakBrowser/releases/tag/([^"]+)"[^>]*class="Link--primary Link"[^>]*>(.*?)</a>', text, re.S))
        for index, match in enumerate(titles):
            block = text[match.end():titles[index + 1].start() if index + 1 < len(titles) else len(text)]
            published = re.search(r'<relative-time[^>]*datetime="([0-9TZ:-]+)"', block)
            if not published:
                raise RuntimeError('PUBLISHED_DATE_NOT_OBSERVED')
            releases.append({'tag_name': html.unescape(match.group(1)), 'published_at': published.group(1),
                             'draft': False, 'prerelease': bool(re.search(r'>\s*Pre-release\s*<', block)), 'assets': []})
    if len(releases) != 33 or len({r['tag_name'] for r in releases}) != 33:
        raise RuntimeError('PUBLIC_RELEASE_SET_CHANGED_REVIEW_BEFORE_CAPTURE')

    def assets(release):
        text, provenance = fetch(ORIGIN + '/releases/expanded_assets/' + release['tag_name'])
        links = list(dict.fromkeys(re.findall(r'href="(/CloakHQ/CloakBrowser/releases/download/[^\"]+)"', text)))
        release['assets'] = [{'name': html.unescape(link.rsplit('/', 1)[1]), 'browser_download_url': 'https://github.com' + html.unescape(link),
                              'state': 'uploaded'} for link in links]
        return release, provenance
    with ThreadPoolExecutor(max_workers=4) as pool:
        captured = list(pool.map(assets, releases))
    sources.extend(item[1] for item in captured)
    releases = [item[0] for item in captured]
    tag = 'chromium-v145.0.7632.109.2'
    checksum_url = ORIGIN + '/releases/download/' + tag + '/SHA256SUMS'
    checksums, provenance = fetch(checksum_url); sources.append(provenance)
    windows_checksum_url = ORIGIN + '/releases/download/chromium-v146.0.7680.177.5/SHA256SUMS'
    windows_checksums, provenance = fetch(windows_checksum_url); sources.append(provenance)
    readme, provenance = fetch('https://raw.githubusercontent.com/CloakHQ/CloakBrowser/main/README.md'); sources.append(provenance)
    snapshot = {'schemaVersion': 1, 'observedAtUtc': datetime.now(timezone.utc).isoformat(),
                'sourceKind': 'Official public release HTML normalized to REST field subset; not a raw REST capture',
                'restProbe': {'status': 403, 'remaining': 0, 'retried': False, 'credentialsUsed': False},
                'sources': sources, 'releases': releases, 'macChecksum': {'url': checksum_url, 'text': checksums},
                'windowsChecksum': {'url': windows_checksum_url, 'text': windows_checksums},
                'currentUpstreamLicenseStatements': [{'line': i + 1, 'text': line} for i, line in enumerate(readme.splitlines())
                    if line.startswith('**License key:') or line.startswith('- **CloakBrowser Pro Stable**')]}
    output = ROOT / 'apps/desktop/tests/fixtures/cloakbrowser-public-releases-2026-12-03.json'
    output.write_text(json.dumps(snapshot, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    print(json.dumps({'output': output.relative_to(ROOT).as_posix(), 'releases': len(releases),
                      'macArm64': [{'index': i + 1, 'tag': r['tag_name'], 'publishedAt': r['published_at']} for i, r in enumerate(releases)
                                   if any(a['name'] == 'cloakbrowser-darwin-arm64.tar.gz' for a in r['assets'])]}))


if __name__ == '__main__':
    capture()
