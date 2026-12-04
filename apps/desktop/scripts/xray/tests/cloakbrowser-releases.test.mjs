/** Production public-release resolver with captured official metadata; zero network. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const source = fileURLToPath(new URL('../../../src/main/CloakBrowserReleaseResolver.ts', import.meta.url));
const compiled = await build({ entryPoints: [source], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' });
const { resolvePublicCloakBrowserManifest: resolveManifest, cloakBrowserReleasesUrl: pageUrl } = await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].text).toString('base64'));
const snapshot = JSON.parse(await readFile(new URL('../../../tests/fixtures/cloakbrowser-public-releases-2026-12-03.json', import.meta.url), 'utf8'));
const MAC = 'cloakbrowser-darwin-arm64.tar.gz', WINDOWS = 'cloakbrowser-windows-x64.zip';
const now = new Date('2026-12-03T12:00:00Z');
const mac = snapshot.releases.find(release => release.tag_name === 'chromium-v145.0.7632.109.2');
const clone = value => structuredClone(value);
function fixture(routes) {
  const calls = [];
  return { calls, fetch: async (url, options) => {
    calls.push(url); assert.ok(options.signal instanceof AbortSignal);
    assert.ok(Object.hasOwn(routes, url), 'Unexpected request: ' + url);
    const result = routes[url];
    return typeof result === 'function' ? result() : new Response(typeof result === 'string' ? result : JSON.stringify(result));
  } };
}
const realRoutes = () => ({ [pageUrl(1)]: snapshot.releases.slice(0, 30), [pageUrl(2)]: snapshot.releases.slice(30),
  [snapshot.macChecksum.url]: snapshot.macChecksum.text, [snapshot.windowsChecksum.url]: snapshot.windowsChecksum.text });

test('official capture places the first checksummed Mac ARM64 archive at position 31', async () => {
  assert.equal(snapshot.releases.length, 33);
  assert.match(snapshot.sourceKind, /HTML normalized.*not a raw REST capture/);
  assert.equal(snapshot.releases.findIndex(release => release.assets.some(asset => asset.name === MAC)), 30);
  const request = fixture(realRoutes()), result = await resolveManifest(request.fetch, MAC, now);
  assert.equal(result.version, '145.0.7632.109.2');
  assert.equal(result.sha256, '505582aa1bd3971c577f70e0cbbe016431702bdb693529abfd943b5bd9120c1c');
  assert.equal(result.release.publishedAt, '2026-03-04T00:09:02Z'); assert.equal(result.release.ageDays, 274);
  assert.equal(result.release.metadataPage, 2); assert.equal(result.release.inspectedReleases, 31);
  assert.equal(result.release.firstObservedTag, 'chromium-v158.0.8127.36.1-pro');
  assert.equal(result.release.archiveSha256, result.sha256); assert.equal(result.release.distribution, 'public-github-archive');
  assert.deepEqual(request.calls, [pageUrl(1), pageUrl(2), snapshot.macChecksum.url]);
});

test('Windows finds its actual public release in page one without a second metadata request', async () => {
  const request = fixture(realRoutes()), result = await resolveManifest(request.fetch, WINDOWS, now);
  assert.equal(result.version, '146.0.7680.177.5');
  assert.equal(result.sha256, 'b213795cb32c3169f766c74ce1d0275fc89d3df256de39c04da7fb4c23b7fdbe');
  assert.equal(result.release.metadataPage, 1);
  assert.deepEqual(request.calls, [pageUrl(1), snapshot.windowsChecksum.url]);
});

test('missing-platform synthetic metadata stops after two pages without switching to licensed Pro', async () => {
  const routes = realRoutes();
  for (const page of [1, 2]) routes[pageUrl(page)] = routes[pageUrl(page)].map(release => ({ ...release,
    assets: release.assets.filter(asset => asset.name !== 'cloakbrowser-linux-arm64.tar.gz') }));
  const request = fixture(routes);
  await assert.rejects(resolveManifest(request.fetch, 'cloakbrowser-linux-arm64.tar.gz', now), /2 page\(s\) \/ 33 release\(s\).*Licensed Pro downloads are not used/);
  assert.deepEqual(request.calls, [pageUrl(1), pageUrl(2)]);
});

test('Mac x64 selects its own official checksum from the same historical release', async () => {
  const request = fixture(realRoutes());
  const result = await resolveManifest(request.fetch, 'cloakbrowser-darwin-x64.tar.gz', now);
  assert.equal(result.sha256, 'a0a061b1945db55b3bbe95986a82b67803311c0fedabb3946e7ab0172273daac');
  assert.equal(result.release.metadataPage, 2); assert.equal(result.version, '145.0.7632.109.2');
});

test('draft, prerelease and Pro entries are ignored even if an archive is present', async () => {
  const rows = [{ ...clone(mac), draft: true }, { ...clone(mac), prerelease: true },
    { ...clone(mac), tag_name: mac.tag_name + '-pro' }, mac];
  const request = fixture({ [pageUrl(1)]: rows, [snapshot.macChecksum.url]: snapshot.macChecksum.text });
  const result = await resolveManifest(request.fetch, MAC, now);
  assert.equal(result.release.inspectedReleases, 4);
  assert.deepEqual(request.calls, [pageUrl(1), snapshot.macChecksum.url]);
});

test('an archive without SHA256SUMS is skipped, never returned without a checksum', async () => {
  const noHash = clone(mac); noHash.assets = noHash.assets.filter(asset => asset.name !== 'SHA256SUMS');
  const request = fixture({ [pageUrl(1)]: [noHash, mac], [snapshot.macChecksum.url]: snapshot.macChecksum.text });
  assert.equal((await resolveManifest(request.fetch, MAC, now)).release.inspectedReleases, 2);
  const missing = fixture({ [pageUrl(1)]: [noHash] });
  await assert.rejects(resolveManifest(missing.fetch, MAC, now), /No checksummed public/);
  assert.deepEqual(missing.calls, [pageUrl(1)]);
});

test('malformed, missing and duplicate checksum entries fail without falling back', async () => {
  for (const text of ['not-a-hash  ' + MAC, 'a'.repeat(64) + '  wrong.tar.gz', snapshot.macChecksum.text + snapshot.macChecksum.text]) {
    const request = fixture({ [pageUrl(1)]: [mac, mac], [snapshot.macChecksum.url]: text });
    await assert.rejects(resolveManifest(request.fetch, MAC, now), /exactly one checksum/);
    assert.deepEqual(request.calls, [pageUrl(1), snapshot.macChecksum.url]);
  }
});

test('metadata and checksum HTTP failures stop immediately and preserve phase/status', async () => {
  for (const failed of [pageUrl(1), pageUrl(2), snapshot.macChecksum.url]) {
    const routes = realRoutes(); routes[failed] = () => new Response('blocked', { status: 403 });
    const request = fixture(routes);
    await assert.rejects(resolveManifest(request.fetch, MAC, now), /HTTP 403 fetching CloakBrowser/);
    assert.equal(request.calls.at(-1), failed);
    assert.equal(request.calls.filter(url => url === failed).length, 1);
  }
});

test('two full pages have a hard stop and arbitrary Link URLs cannot redirect pagination', async () => {
  const rows = Array.from({ length: 30 }, () => ({ ...clone(mac), assets: [] }));
  const response = () => new Response(JSON.stringify(rows), { headers: { Link: '<https://untrusted.invalid/next>; rel="next"' } });
  const request = fixture({ [pageUrl(1)]: response, [pageUrl(2)]: response });
  await assert.rejects(resolveManifest(request.fetch, MAC, now), /2 page\(s\) \/ 60 release\(s\) \(limit 2 x 30\)/);
  assert.deepEqual(request.calls, [pageUrl(1), pageUrl(2)]);
  assert.throws(() => pageUrl(3), /bounded/); assert.throws(() => pageUrl(0), /bounded/);
});

test('a short or empty page stops without speculative additional pages', async () => {
  for (const rows of [[], [{ ...clone(mac), assets: [] }]]) {
    const request = fixture({ [pageUrl(1)]: rows });
    await assert.rejects(resolveManifest(request.fetch, MAC, now), /1 page\(s\)/);
    assert.deepEqual(request.calls, [pageUrl(1)]);
  }
});

test('asset and checksum URLs must be exact HTTPS downloads from the same official release', async () => {
  for (const assetName of [MAC, 'SHA256SUMS']) {
    const original = mac.assets.find(asset => asset.name === assetName).browser_download_url;
    for (const bad of [original.replace('https:', 'http:'), original.replace('github.com', 'github.com.invalid'),
      original.replace('github.com', 'user:pass@github.com'), original.replace(mac.tag_name, 'different-release'), original + '?extra=1']) {
      const row = clone(mac); row.assets.find(asset => asset.name === assetName).browser_download_url = bad;
      const request = fixture({ [pageUrl(1)]: [row] });
      await assert.rejects(resolveManifest(request.fetch, MAC, now), /official release asset/);
      assert.deepEqual(request.calls, [pageUrl(1)]);
    }
  }
});

test('duplicate assets and nonuploaded assets fail rather than choosing arbitrarily', async () => {
  const duplicate = clone(mac); duplicate.assets.push(clone(duplicate.assets.find(asset => asset.name === MAC)));
  const pending = clone(mac); pending.assets.find(asset => asset.name === MAC).state = 'starter';
  for (const row of [duplicate, pending]) {
    const request = fixture({ [pageUrl(1)]: [row] });
    await assert.rejects(resolveManifest(request.fetch, MAC, now), /Ambiguous|uploaded/);
  }
});

test('invalid API structures, invalid publication date and oversized metadata fail closed', async () => {
  for (const rows of [{ message: 'not an array' }, [{ ...clone(mac), assets: null }],
    [{ ...clone(mac), draft: undefined }], Array.from({ length: 31 }, () => clone(mac)), [{ ...clone(mac), published_at: 'unknown' }]]) {
    const request = fixture({ [pageUrl(1)]: rows });
    await assert.rejects(resolveManifest(request.fetch, MAC, now), /Invalid|valid publication date/);
  }
  const large = fixture({ [pageUrl(1)]: ' '.repeat(4 * 1024 * 1024 + 1) });
  await assert.rejects(resolveManifest(large.fetch, MAC, now), /bounded response size/);
});

test('unsupported platform names never initiate metadata requests', async () => {
  const request = fixture({});
  await assert.rejects(resolveManifest(request.fetch, '../archive.zip', now), /Unsupported/);
  assert.deepEqual(request.calls, []);
});
