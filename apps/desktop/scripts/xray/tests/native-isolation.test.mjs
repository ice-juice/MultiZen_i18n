import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DESKTOP_ROOT } from '../assets.mjs';
import { discoverNativeModules, isolatedRebuildOptions } from '../rebuild-stage.mjs';
import { compareNativeSnapshots, snapshotNativeFiles, withNativeWorkspaceGuard } from '../workspace-native.mjs';
const require = createRequire(import.meta.url);
const fresh = () => mkdtemp(join(DESKTOP_ROOT, 'release/m4-native-isolation-'));

test('explicit rebuild root stops the real library from discovering ancestor workspace modules', async () => {
  const root = await fresh(), app = join(root, 'run/app');
  await mkdir(join(root, 'node_modules/shared-native'), { recursive: true });
  await mkdir(join(app, 'node_modules/shared-native'), { recursive: true });
  await writeFile(join(root, 'yarn.lock'), '# isolated regression fixture\n');
  const { getProjectRootPath, searchForModule, searchForNodeModules } = require('@electron/rebuild/lib/search-module.js');
  assert.equal(await getProjectRootPath(app), root, 'automatic discovery reproduces the unsafe ancestor choice');
  const options = isolatedRebuildOptions(app, `${process.platform}-${process.arch}`, ['shared-native']);
  assert.deepEqual(await searchForNodeModules(options.buildPath, options.projectRootPath), [join(app, 'node_modules')]);
  assert.deepEqual(await searchForModule(app, 'shared-native', options.projectRootPath), [join(app, 'node_modules/shared-native')]);
  assert.deepEqual(options.onlyModules, ['shared-native']); assert.equal(options.electronVersion, '33.4.11');
});
test('native discovery records real package roots and scoped module basenames', async () => {
  const app = await fresh();
  for (const [folder, name] of [['better-sqlite3', 'better-sqlite3'], ['@native/sample', '@native/sample']]) {
    const directory = join(app, 'node_modules', folder); await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
    await writeFile(join(directory, 'binding.gyp'), '{}');
  }
  const modules = await discoverNativeModules(app);
  assert.deepEqual(modules.map(module => module.name).sort(), ['@native/sample', 'better-sqlite3']);
  assert.equal(modules.find(module => module.name === '@native/sample').onlyName, 'sample');
});
test('native discovery refuses a package junction outside its stage', async () => {
  const root = await fresh(), app = join(root, 'app'), outside = join(root, 'outside');
  await mkdir(join(app, 'node_modules'), { recursive: true }); await mkdir(outside);
  await symlink(outside, join(app, 'node_modules/linked-package'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(discoverNativeModules(app), { errorCode: 'XRAY_DEPENDENCY_LINK_UNSUPPORTED' });
});
test('worktree snapshots include packages and omit only owned output and duplicate links', async () => {
  const root = await fresh(), output = join(root, 'run');
  for (const path of ['apps/desktop/native.node', 'packages/profile-manager/native.node', 'run/owned.node']) {
    const file = join(root, path); await mkdir(join(file, '..'), { recursive: true }); await writeFile(file, path);
  }
  await symlink(join(root, 'packages/profile-manager'), join(root, 'package-alias'), process.platform === 'win32' ? 'junction' : 'dir');
  const before = await snapshotNativeFiles(root, [output]);
  assert.deepEqual(before.map(file => file.path), ['apps/desktop/native.node', 'packages/profile-manager/native.node']);
  await writeFile(join(root, 'packages/profile-manager/native.node'), 'changed');
  await writeFile(join(root, 'apps/desktop/added.node'), 'added');
  const changes = compareNativeSnapshots(before, await snapshotNativeFiles(root, [output]));
  assert.deepEqual(changes.map(change => change.kind).sort(), ['added', 'changed']);
});
test('workspace guard fails even after a successful action when a package binding changes', async () => {
  const root = await fresh(), run = join(root, 'run'); await mkdir(run);
  const file = join(root, 'native.node'); await writeFile(file, 'before');
  await assert.rejects(withNativeWorkspaceGuard(root, [run], run, async () => { await writeFile(file, 'after'); return 'successful task'; }), { errorCode: 'XRAY_WORKSPACE_NATIVE_CHANGED' });
  const receipt = JSON.parse(await readFile(join(run, 'workspace-native-guard.json'), 'utf8'));
  assert.equal(receipt.status, 'FAIL'); assert.deepEqual(receipt.changed, [{ path: 'native.node', kind: 'changed' }]);
});
