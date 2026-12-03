/** Explicit read-only import of previously verified engine caches, never profiles. */
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { readFile, writeFile, mkdir, cp, realpath, lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { hashFile, inside, desktopRoot, taskRoot, sealOwnedEngineCache, engineInventory } from './support.mjs';

const { values } = parseArgs({ strict: true, options: { 'chromium-cache': { type: 'string' }, 'camoufox-cache': { type: 'string' },
  'camoufox-receipt': { type: 'string' }, 'output-cache': { type: 'string' } } });
assert.ok(Object.values(values).length === 4 && values['chromium-cache'] && values['camoufox-cache'] && values['camoufox-receipt'] && values['output-cache']);
const destination = resolve(values['output-cache']);
assert.ok(inside(taskRoot, destination) || inside(join(desktopRoot, 'release/network-acceptance'), destination));
const chromium = await realpath(values['chromium-cache']), camoufox = await realpath(values['camoufox-cache']);
const currentBytes = await readFile(join(chromium, 'current.json')), current = JSON.parse(currentBytes);
assert.match(current.version, /^\d+(?:\.\d+){3,5}$/);assert.match(current.sha256, /^[0-9a-f]{64}$/);
const chromiumVersion = await realpath(join(chromium, current.version));
assert.ok(inside(chromium, chromiumVersion));
const chromiumBinary = await realpath(join(chromiumVersion, current.binaryRelative));
assert.ok(inside(chromiumVersion, chromiumBinary));assert.ok((await lstat(chromiumBinary)).isFile());
const token = process.platform === 'win32' ? 'windows' : process.platform;
const asset = `cloakbrowser-${token}-${process.arch}.${process.platform === 'win32' ? 'zip' : 'tar.gz'}`;
const checksumUrl = `https://github.com/CloakHQ/CloakBrowser/releases/download/chromium-v${current.version}/SHA256SUMS`;
const response = await fetch(checksumUrl, { signal: AbortSignal.timeout(20000) });
assert.ok(response.ok, 'Pinned Chromium checksum unavailable');
const text = await response.text();assert.ok(text.length < 1024 * 1024);
const expected = text.split(/\r?\n/).map(line => line.trim().split(/\s+/)).find(parts => parts[1]?.replace(/^\*/, '') === asset)?.[0];
assert.equal(current.sha256, expected, 'Cached Chromium receipt does not match the exact public release checksum');

const receiptPath = resolve(values['camoufox-receipt']), camoufoxReceipt = JSON.parse(await readFile(receiptPath, 'utf8'));
const installed = JSON.parse(await readFile(join(camoufox, 'version.json'), 'utf8'));
const bootstrap = await readFile(join(desktopRoot, 'src/main/CamoufoxBootstrap.ts'), 'utf8');
const pinnedVersion = /const CAMOUFOX_PIN\s*=\s*\{[\s\S]*?version:\s*"([^"]+)"/.exec(bootstrap)?.[1];
const pinnedRelease = /const CAMOUFOX_PIN\s*=\s*\{[\s\S]*?release:\s*"([^"]+)"/.exec(bootstrap)?.[1];
assert.equal(installed.version, pinnedVersion);assert.equal(installed.release, pinnedRelease);
assert.equal(camoufoxReceipt.engine, 'camoufox');assert.equal(camoufoxReceipt.result, 'verified-download');
assert.equal(camoufoxReceipt.version, `${installed.version}-${installed.release}`);
const camoufoxBinary = await realpath(camoufoxReceipt.binary);assert.ok(inside(camoufox, camoufoxBinary));
const provenance = { verified: true, source: 'explicit-prior-verified-engine-caches',
  boundary: 'Prior verified extraction plus exact release receipt and current copy hashes; no user profile or settings imported',
  chromium: { version: current.version, archiveSha256: expected, checksumUrl, binarySha256: await hashFile(chromiumBinary) },
  camoufox: { version: camoufoxReceipt.version, priorReceiptSha256: await hashFile(receiptPath), binarySha256: await hashFile(camoufoxBinary) } };
await mkdir(destination, { recursive: false });
await mkdir(join(destination, 'chromium/cloakbrowser'), { recursive: true });
await cp(chromiumVersion, join(destination, 'chromium/cloakbrowser', current.version), { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
await writeFile(join(destination, 'chromium/cloakbrowser/current.json'), currentBytes);
await cp(camoufox, join(destination, 'camoufox'), { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
assert.equal(await hashFile(join(destination, 'chromium/cloakbrowser', current.version, current.binaryRelative)), provenance.chromium.binarySha256);
assert.equal(await hashFile(chromiumBinary), provenance.chromium.binarySha256, 'Source binary changed during copy');
assert.equal(await hashFile(camoufoxBinary), provenance.camoufox.binarySha256, 'Source binary changed during copy');
const sealed = await sealOwnedEngineCache(destination, provenance);
assert.ok((await engineInventory(destination)).length === sealed.files.length);
console.log(JSON.stringify({ status: 'PASS_OWNED_ENGINE_CACHE_IMPORT', platformKey: sealed.platformKey, entries: sealed.files.length,
  cacheReceiptSha256: await hashFile(join(destination, 'engine-cache.json')), provenance }));
