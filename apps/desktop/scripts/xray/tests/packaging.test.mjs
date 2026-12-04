import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DESKTOP_ROOT } from '../assets.mjs';
import { entryOptions, launchDevelopment } from '../entry.mjs';
import { nativeTarget } from '../runtime-preparation.mjs';
import { assertIsolatedApplication, finalizingOptionsForFile, selectResources } from '../packaging-hooks.mjs';

const native = `${process.platform}-${process.arch}`;
test('entry requires an explicit target and rejects cross-target native builds', () => {
  assert.throws(() => entryOptions(['package']), { errorCode: 'XRAY_ARGUMENT_INVALID' });
  assert.equal(entryOptions(['package', '--target', 'native']).target, native);
  assert.throws(() => nativeTarget(process.platform === 'linux' ? 'darwin-x64' : 'linux-x64'), { errorCode: 'XRAY_NATIVE_BUILD_REQUIRED' });
});
test('native platform aliases cannot accidentally select another OS', () => {
  assert.throws(() => entryOptions(['package', '--target', 'native', '--platform', process.platform === 'darwin' ? 'linux' : 'darwin']), { errorCode: 'XRAY_BUILD_TARGET_MISMATCH' });
});
test('publishing is explicit and development cannot inherit packaging switches', () => {
  assert.equal(entryOptions(['package', '--target', 'native']).publish, 'never');
  assert.equal(entryOptions(['package', '--target', 'native', '--publish', 'always']).publish, 'always');
  assert.throws(() => entryOptions(['dev', '--target', 'native', '--publish', 'always']), { errorCode: 'XRAY_ARGUMENT_INVALID' });
  assert.throws(() => entryOptions(['dev', '--target', 'native', '--dir']), { errorCode: 'XRAY_ARGUMENT_INVALID' });
  assert.throws(() => entryOptions(['package', '--target', 'native', '--publish', 'sometimes']), { errorCode: 'XRAY_ARGUMENT_INVALID' });
});
test('resource selection replaces the legacy source wildcard with one exact target', () => {
  const existing = [{ from: 'resources/xray', to: 'xray', filter: ['*.exe', '*.json'] }, { from: 'resources/tray', to: 'tray' }];
  const windows = selectResources(existing, '/owned/stage/package/xray', 'win32-x64');
  assert.deepEqual(windows, [{ from: 'resources/tray', to: 'tray' }, { from: '/owned/stage/package/xray', to: 'xray', filter: ['xray.exe', 'XrayHost.exe', 'manifest.runtime.json', 'LICENSE', 'NOTICE.txt'] }]);
  const mac = selectResources(existing, '/owned/mac/package/xray', 'darwin-arm64');
  assert.deepEqual(mac[1].filter, ['xray', 'xray-host', 'manifest.runtime.json', 'LICENSE', 'NOTICE.txt']);
});
test('ambiguous or nested Xray resource rules cannot bypass the whitelist', () => {
  for (const entries of [['resources/xray/**'], [{ from: 'elsewhere', to: 'xray/raw' }], [{ from: 'resources/xray', to: 'other' }]]) {
    assert.throws(() => selectResources(entries, '/owned/xray', native), { errorCode: 'XRAY_PACKAGE_RESOURCE_CONFIG_INVALID' });
  }
});
test('manifest finalization runs synchronously only when signing the outer app', () => {
  const events = [], state = { outerCallbackCount: 0 }, app = join(DESKTOP_ROOT, 'release', 'Fixture.app');
  const options = finalizingOptionsForFile({ app, state, finalize: () => events.push('manifest-finalized'), original: file => { events.push(file === app ? 'outer-options' : 'inner-options'); return { entitlements: 'fixed.plist', hardenedRuntime: false }; } });
  assert.deepEqual(options(join(app, 'Contents/Frameworks/Inner')), { entitlements: 'fixed.plist', hardenedRuntime: false, timestamp: 'none' });
  assert.deepEqual(events, ['inner-options']); options(app);
  assert.deepEqual(events, ['inner-options', 'manifest-finalized', 'outer-options']); assert.equal(state.outerCallbackCount, 1);
  assert.throws(() => options(app), { errorCode: 'XRAY_OUTER_SIGN_ORDER_INVALID' });
});
test('failed manifest finalization prevents the outer signing callback from continuing', () => {
  let outerOptions = false; const app = join(DESKTOP_ROOT, 'release', 'Fixture.app');
  const options = finalizingOptionsForFile({ app, state: { outerCallbackCount: 0 }, finalize: () => { throw Error('expected finalize rejection'); }, original: () => { outerOptions = true; } });
  assert.throws(() => options(app), /expected finalize rejection/); assert.equal(outerOptions, false);
});
test('all public desktop development and build scripts route through the controlled entry', async () => {
  const pkg = JSON.parse(await readFile(join(DESKTOP_ROOT, 'package.json'), 'utf8'));
  for (const [name, command] of Object.entries(pkg.scripts)) {
    if (name.endsWith(':publish')) {
      assert.equal(command, 'node ../../scripts/app-release/direct-publish-disabled.mjs', name);
      continue;
    }
    if (name === 'dev' || name === 'preview' || name === 'build' || name.startsWith('build:')) {
      assert(command.includes('scripts/xray/entry.mjs'), name); assert(command.includes('--target '), name);
      assert(!command.includes('strip-workspace-symlinks'), name);
    }
  }
  const builder = await readFile(join(DESKTOP_ROOT, 'electron-builder.yml'), 'utf8');
  assert(!builder.includes('from: resources/xray')); assert.match(builder, /beforePack: .*packaging-hooks/); assert.match(builder, /afterSign: .*packaging-hooks/);
});
test('packaging refuses the workspace app or an isolated app that still references workspace packages', async () => {
  await assert.rejects(assertIsolatedApplication(DESKTOP_ROOT), { errorCode: 'XRAY_PACKAGE_APP_NOT_ISOLATED' });
  const directory = await mkdtemp(join(DESKTOP_ROOT, 'release/m4-isolation-test-'));
  await writeFile(join(directory, 'package.json'), JSON.stringify({ dependencies: { '@multizen/types': 'workspace:*' } }));
  await assert.rejects(assertIsolatedApplication(directory), { errorCode: 'XRAY_WORKSPACE_LINKS_UNSAFE' });
  await writeFile(join(directory, 'package.json'), JSON.stringify({ dependencies: {} }));
  await assertIsolatedApplication(directory);
  await mkdir(join(directory, 'node_modules/@multizen/types'), { recursive: true });
  await assert.rejects(assertIsolatedApplication(directory), { errorCode: 'XRAY_WORKSPACE_LINKS_UNSAFE' });
});
test('development passes only the newly verified directory to its actual child without mutating parent options', async () => {
  const directory = await mkdtemp(join(DESKTOP_ROOT, 'release/m4-dev-test-')), script = join(directory, 'child.mjs'), capture = join(directory, 'capture.json');
  await writeFile(script, `import {writeFileSync} from 'node:fs';writeFileSync(process.env.XRAY_CAPTURE,JSON.stringify({prepared:process.env.MULTIZEN_XRAY_PREPARED_DIRECTORY,args:process.argv.slice(2)}));`);
  const environment = { ...process.env, XRAY_CAPTURE: capture, MULTIZEN_XRAY_PREPARED_DIRECTORY: 'old-untrusted-directory' };
  const prepared = { status: 'VERIFIED_RUNTIME', directory: join(directory, 'verified') };
  await launchDevelopment({ command: 'dev', prepared, environment, script });
  assert.deepEqual(JSON.parse(await readFile(capture, 'utf8')), { prepared: prepared.directory, args: ['dev', '--watch'] });
  assert.equal(environment.MULTIZEN_XRAY_PREPARED_DIRECTORY, 'old-untrusted-directory');
});
test('development rejects unfinished resources and preserves a real child exit code', async () => {
  const directory = await mkdtemp(join(DESKTOP_ROOT, 'release/m4-dev-test-')), script = join(directory, 'child.mjs');
  await writeFile(script, 'process.exit(24);');
  await assert.rejects(launchDevelopment({ command: 'dev', prepared: { status: 'PREPARED_FOR_SIGNING', directory }, environment: process.env, script }), { errorCode: 'XRAY_PACKAGE_PREPARATION_MISSING' });
  await assert.rejects(launchDevelopment({ command: 'preview', prepared: { status: 'VERIFIED_RUNTIME', directory }, environment: process.env, script }), { errorCode: 'XRAY_ENTRY_CHILD_FAILED', childExitCode: 24 });
});
