/** Exercise the installed builder's real AppImage desktop-entry generation. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const require = createRequire(join(root, 'apps/desktop/package.json'));
const yaml = require('js-yaml');
const { LinuxTargetHelper } = require('app-builder-lib/out/targets/LinuxTargetHelper');
const AppImageTarget = require('app-builder-lib/out/targets/AppImageTarget').default;
const metadata = JSON.parse(await readFile(join(root, 'apps/desktop/package.json'), 'utf8'));
const config = yaml.load(await readFile(join(root, 'apps/desktop/electron-builder.yml'), 'utf8'));
assert.equal(require('app-builder-lib/package.json').version, '25.1.8');

async function desktop(appImage) {
  const packager = { config: { ...config, appImage }, platformSpecificBuildOptions: config.linux, executableName: 'multizen', fileAssociations: [],
    appInfo: { productName: metadata.productName, productFilename: metadata.productName, version: metadata.version, buildVersion: metadata.version,
      description: metadata.description ?? '' } };
  return await new AppImageTarget('AppImage', packager, new LinuxTargetHelper(packager), '<not-used>').desktopEntry.value;
}

test('production AppImage desktop uses end-of-options, one URL placeholder and no sandbox bypass', async () => {
  const text = await desktop(config.appImage);
  const lines = text.split('\n').filter(line => line.startsWith('Exec='));
  assert.deepEqual(lines, ['Exec=AppRun -- %U']);
  assert.equal((text.match(/%U/g) ?? []).length, 1);
  assert.ok(!text.includes('--no-sandbox')); assert.ok(!text.includes('--enable-sandbox'));
});

test('the pinned builder really falls back to no-sandbox for absent and explicitly empty executableArgs', async () => {
  for (const options of [{}, { executableArgs: [] }, { executableArgs: [''] }]) {
    assert.match(await desktop(options), /^Exec=AppRun --no-sandbox %U$/m);
  }
});
