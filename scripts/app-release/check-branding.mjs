import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const desktop = join(root, 'apps/desktop');
const require = createRequire(join(desktop, 'package.json'));
const asar = require('@electron/asar');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function windowsIcon(file) {
  const re = require('resedit');
  const executable = re.NtExecutable.from(readFileSync(file), { ignoreCert: true });
  const { entries } = re.NtExecutableResource.from(executable);
  const [group] = re.Resource.IconGroupEntry.fromEntries(entries);
  assert.ok(group?.icons.length, 'Missing primary executable icon');
  const primary = entries.find(row => row.type === 3 && row.id === group.icons[0].iconID);
  assert.ok(primary, 'Missing referenced Windows icon');
  return hash(Buffer.from(primary.bin));
}

export function verifyBranding({ resources, executable, installer, version }) {
  const archive = join(resources, 'app.asar');
  assert.equal(JSON.parse(asar.extractFile(archive, 'package.json')).version, version, 'Packaged version changed');
  for (const name of ['icon.png', 'logo.png']) {
    assert.equal(hash(asar.extractFile(archive, join('out', 'renderer', name))),
      hash(readFileSync(join(desktop, 'src/renderer/public', name))), `Renderer ${name} changed`);
  }
  for (const name of ['icon.ico', 'icon.png']) {
    assert.equal(hash(readFileSync(join(resources, 'tray', name))),
      hash(readFileSync(join(desktop, 'resources/tray', name))), `Tray ${name} changed`);
  }
  assert.equal(hash(readFileSync(join(resources, 'icon.png'))), hash(readFileSync(join(root, 'build/icon.png'))));
  if (installer) {
    const icon = windowsIcon(executable);
    assert.equal(windowsIcon(installer), icon, 'NSIS and application icons differ');
    // Primary 256px PNG extracted from the reviewed blue/violet Windows build.
    assert.equal(icon, '1143ee09637c94591a796c0a1a98d91739a44771c8b965a096e5dcdd3e185265',
      'Unexpected Windows brand icon');
  } else {
    assert.equal(hash(readFileSync(join(resources, 'icon.icns'))), hash(readFileSync(join(root, 'build/icon.icns'))));
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const target = process.env.PRODUCT_PLATFORM;
  assert.ok(['darwin-arm64', 'darwin-x64', 'win32-x64'].includes(target));
  const folder = join(root, 'scripts/xray-cross-platform/evidence/m4/product-ci', target);
  const candidate = JSON.parse(readFileSync(join(folder, 'candidate.json')));
  assert.equal(candidate.sourceCommit, process.env.GITHUB_SHA);
  assert.equal(candidate.platformKey, target);
  const version = JSON.parse(readFileSync(join(desktop, 'package.json'))).version;
  assert.equal(`v${version}`, process.env.GITHUB_REF_NAME);
  verifyBranding({
    version, resources: dirname(resolve(root, candidate.resourceDirectory)),
    executable: resolve(root, candidate.executable),
    installer: target === 'win32-x64' ? resolve(root, candidate.nsisInstaller.path) : undefined,
  });
  console.log(JSON.stringify({ status: 'PASS_PACKAGED_BRANDING', version, target }));
}
