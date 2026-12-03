/** Real electron-builder/Electron fixture. This does not substitute for product acceptance. */
import assert from 'node:assert/strict';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { DESKTOP_ROOT, PROJECT_ROOT, safePath, verifyDirectory } from '../assets.mjs';
import { executeBounded } from '../build-support.mjs';
import { nativeTarget } from '../runtime-preparation.mjs';

const { values } = parseArgs({ strict: true, options: { target: { type: 'string' }, 'electron-dist': { type: 'string' }, output: { type: 'string' }, offline: { type: 'boolean', default: false } } });
if (!values.target || !values['electron-dist'] || !values.output) throw Error('--target --electron-dist --output required');
const target = nativeTarget(values.target), directory = join(DESKTOP_ROOT, 'release/xray-packaging-fixtures', randomUUID());
const output = resolve(values.output), appDirectory = join(directory, 'app'), packageOutput = join(directory, 'output');
await safePath(PROJECT_ROOT, output, { allowMissing: true }); await mkdir(appDirectory, { recursive: true });
const portable = path => relative(PROJECT_ROOT, path).split(sep).join('/');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const report = { schemaVersion: 1, status: 'FAIL', platformKey: target, startedAtUtc: new Date().toISOString(), checks: [],
  scope: 'Real Electron 33.4.11 packaging/signing fixture with actual Xray resources; no main application, database, browser routing or installation acceptance' };
const environment = { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' };
for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'MULTIZEN_XRAY_PREPARED_DIRECTORY']) delete environment[name];
try {
  await mkdir(join(appDirectory, 'out/main'), { recursive: true });
  await writeFile(join(appDirectory, 'package.json'), JSON.stringify({ name: 'xray-packaging-fixture', version: '1.0.0', main: 'out/main/index.cjs', description: 'Isolated packaging fixture', author: 'MultiZen', private: true }));
  await writeFile(join(appDirectory, 'out/main/index.cjs'), `
const {app}=require('electron');const fs=require('node:fs');const path=require('node:path');const crypto=require('node:crypto');const cp=require('node:child_process');
app.setPath('userData',process.env.MULTIZEN_XRAY_FIXTURE_USER_DATA);app.disableHardwareAcceleration();
app.whenReady().then(()=>{try{
 const directory=path.join(process.resourcesPath,'xray');const manifest=JSON.parse(fs.readFileSync(path.join(directory,'manifest.runtime.json'),'utf8'));
 if(!app.isPackaged||manifest.platformKey!==process.platform+'-'+process.arch)throw Error('packaged target mismatch');
 for(const entry of [manifest.core,manifest.host])if(crypto.createHash('sha256').update(fs.readFileSync(path.join(directory,entry.file))).digest('hex')!==entry.sha256)throw Error('resource digest mismatch');
 const version=JSON.parse(cp.execFileSync(path.join(directory,manifest.host.file),['--version','--json'],{encoding:'utf8',timeout:5000}));
 if(version.platformKey!==manifest.platformKey||version.hostProtocolVersion!==manifest.host.protocolVersion)throw Error('host identity mismatch');
 console.log(JSON.stringify({status:'PASS_PACKAGED_ELECTRON_FIXTURE',electron:process.versions.electron,platformKey:manifest.platformKey,packaged:app.isPackaged}));app.exit(0);
 }catch(error){console.error(error.message);app.exit(1);}});
`);
  const config = join(directory, 'builder-fixture.json');
  await writeFile(config, JSON.stringify({ appId: 'com.multizen.xray.packaging-fixture', productName: 'Xray Packaging Fixture',
    electronVersion: '33.4.11', electronDist: resolve(values['electron-dist']), npmRebuild: false, nodeGypRebuild: false,
    directories: { app: appDirectory, output: packageOutput }, files: ['out/**/*', 'package.json'],
    win: { signAndEditExecutable: false }, mac: { identity: '-', hardenedRuntime: false, notarize: false }, linux: { executableName: 'xray-packaging-fixture' }, publish: null }, null, 2));
  const packaged = await executeBounded(process.execPath, [join(DESKTOP_ROOT, 'scripts/xray/entry.mjs'), 'package', '--target', target, '--config', config,
    '--output', packageOutput, '--skip-build', '--dir', '--publish', 'never', ...(values.offline ? ['--offline'] : [])],
  { cwd: DESKTOP_ROOT, env: environment, timeout: 300000, maxOutputBytes: 2 * 1024 * 1024 });
  await writeFile(join(directory, 'builder.log'), packaged.stdout + packaged.stderr);
  assert.equal(packaged.code, 0, `Packaging failed; see ${portable(join(directory, 'builder.log'))}`);
  assert.equal(packaged.timedOut, false); assert.equal(packaged.overflow, false);
  const summary = packaged.stdout.split(/\r?\n/).map(line => { try { return JSON.parse(line); } catch { return null; } }).find(value => value?.status === 'PASS_PACKAGE_RESOURCES');
  assert(summary, 'entry must report completed package resource verification');
  const receipt = JSON.parse(await readFile(resolve(PROJECT_ROOT, summary.receipt), 'utf8'));
  const resources = resolve(PROJECT_ROOT, receipt.resourceDirectory);
  const verified = await verifyDirectory(resources, target); assert.equal(verified.manifestVersion, 2);
  const manifest = JSON.parse(await readFile(join(resources, 'manifest.runtime.json'), 'utf8'));
  assert.equal((await readdir(resources)).length, 5);
  report.checks.push({ name: 'real builder copied exactly five verified target resources', passed: true });
  report.runtime = manifest; report.resourceDirectory = portable(resources); report.packageReceipt = summary.receipt;
  if (process.platform === 'darwin') {
    const app = resolve(resources, '../../..');
    const verify = await executeBounded('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { timeout: 30000 });
    assert.equal(verify.code, 0); report.checks.push({ name: 'real Electron outer and nested signatures verify strictly', passed: true });
    const negative = join(directory, 'Tampered.app'); await cp(app, negative, { recursive: true, preserveTimestamps: true, dereference: false, verbatimSymlinks: true });
    const copied = await executeBounded('/usr/bin/codesign', ['--verify', '--deep', '--strict', negative], { timeout: 30000 });
    assert.equal(copied.code, 0, 'negative control must start with a valid copied seal');
    const negativeResources = join(negative, 'Contents/Resources/xray'), path = join(negativeResources, 'manifest.runtime.json');
    const original = await readFile(path), modified = Buffer.from(original), index = modified.indexOf(0x20);
    assert(index >= 0); modified[index] = 0x09; await writeFile(path, modified);
    await verifyDirectory(negativeResources, target); // Semantic metadata and binary digests still match.
    const denied = await executeBounded('/usr/bin/codesign', ['--verify', '--deep', '--strict', negative], { timeout: 30000 });
    assert.notEqual(denied.code, 0);
    assert.equal(sha(await readFile(join(resources, 'manifest.runtime.json'))), sha(original));
    report.checks.push({ name: 'one changed manifest whitespace byte breaks the outer seal while inner digests still match', passed: true, changedBytes: 1 });
  }
  const executable = process.platform === 'darwin' ? resolve(resources, '../../MacOS/Xray Packaging Fixture')
    : process.platform === 'win32' ? resolve(resources, '../../Xray Packaging Fixture.exe') : resolve(resources, '../../xray-packaging-fixture');
  const userData = join(directory, 'user-data'); await mkdir(userData);
  const launched = await executeBounded(executable, [], { env: { ...environment, MULTIZEN_XRAY_FIXTURE_USER_DATA: userData }, timeout: 30000, maxOutputBytes: 128 * 1024 });
  await writeFile(join(directory, 'launch.log'), launched.stdout + launched.stderr);
  assert.equal(launched.code, 0, `Packaged fixture failed; see ${portable(join(directory, 'launch.log'))}`);
  const runtime = launched.stdout.split(/\r?\n/).map(line => { try { return JSON.parse(line); } catch { return null; } }).find(value => value?.status === 'PASS_PACKAGED_ELECTRON_FIXTURE');
  assert(runtime); assert.equal(runtime.electron, '33.4.11'); assert.equal(runtime.platformKey, target);
  report.checks.push({ name: 'packaged Electron starts and verifies actual resource digests and native host identity', passed: true, runtime });
  report.status = 'PASS_NATIVE_PACKAGING_FIXTURE';
} catch (error) { report.error = { name: error.name, message: error.message }; process.exitCode = 1; }
finally {
  report.finishedAtUtc = new Date().toISOString(); report.fixtureDirectory = portable(directory);
  await mkdir(resolve(output, '..'), { recursive: true }); await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report));
}
