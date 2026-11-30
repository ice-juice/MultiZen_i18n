/** Inspect installer payloads without installing over an existing user app. */
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, resolve, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { _electron } from 'playwright-core';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(await readFile(join(root, 'release/installers/manifest.json'), 'utf8'));
const evidence = join(root, '../../docs/audit/evidence');
const report = { startedAt: new Date().toISOString(), installers: [], boundaries: ['Payload extraction and runtime smoke, not installation/uninstallation', 'ARM64 compatibility runtime needs Windows 11 ARM hardware', '7-Zip locates the embedded 7z payload and can report the surrounding installer as trailing data'] };
const temp = await mkdtemp(join(tmpdir(), 'multizen-installer-verify-'));
let app;
const hash = data => createHash('sha256').update(data).digest('hex');
function machine(data) { assert.equal(data.toString('ascii', 0, 2), 'MZ'); const pe = data.readUInt32LE(0x3c); assert.equal(data.readUInt32LE(pe), 0x4550); return data.readUInt16LE(pe + 4); }
async function files(directory) {
  const all = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) all.push(...await files(path));
    else all.push(path);
  }
  return all;
}
try {
  const sourceAsar = hash(await readFile(join(root, manifest.unpacked, 'resources/app.asar')));
  const sourceExe = hash(await readFile(join(root, manifest.unpacked, 'MultiZen.exe')));
  for (const item of manifest.installers) {
    const installer = join(root, 'release/installers', item.file);
    assert.equal(hash(await readFile(installer)), item.sha256);
    const destination = join(temp, item.target);
    await mkdir(destination);
    const extraction = await new Promise((resolve, reject) => {
      const child = spawn(join(root, 'node_modules/7zip-bin/win/x64/7za.exe'), ['x', installer, `-o${destination}`, '-y', '-bso0', '-bsp0'], { windowsHide: true });
      let stderr = '';
      child.stderr.on('data', data => { stderr += data.toString(); });
      child.once('error', reject);
      child.once('exit', code => code <= 1 ? resolve({ code, warning: stderr.trim() }) : reject(new Error(`Payload extraction failed (${code})`)));
    });
    assert.equal(hash(await readFile(join(destination, 'resources/app.asar'))), sourceAsar);
    const executable = join(destination, 'MultiZen.exe');
    assert.equal(hash(await readFile(executable)), sourceExe);
    assert.equal(machine(await readFile(executable)), 0x8664);
    const core=join(destination,'resources/xray');
    const pin=JSON.parse(await readFile(join(core,'manifest.json'),'utf8'));
    const hostPin=JSON.parse(await readFile(join(core,'host-integrity.json'),'utf8'));
    assert.equal(hash(await readFile(join(core,'xray.exe'))),pin.executableSha256);
    assert.equal(hash(await readFile(join(core,'XrayHost.exe'))),hostPin.sha256);
    assert.equal(machine(await readFile(join(core,'xray.exe'))),0x8664);
    assert.equal(machine(await readFile(join(core,'XrayHost.exe'))),0x8664);
    assert.match(await readFile(join(core,'LICENSE'),'utf8'),/Mozilla Public License Version 2/);
    assert.match(await readFile(join(core,'NOTICE.txt'),'utf8'),/Corresponding source/);
    assert.ok((await readFile(join(destination, 'resources/tray/icon.ico'))).length > 0);
    const natives = (await files(join(destination, 'resources/app.asar.unpacked'))).filter(path => path.endsWith('.node'));
    assert.ok(natives.some(path => path.includes('better_sqlite3')));
    assert.ok(natives.some(path => path.includes('impit')));
    for (const native of natives) assert.equal(machine(await readFile(native)), 0x8664, `Wrong native architecture: ${native}`);
    const result = { target: item.target, installerSha256Verified: true, payloadMatchesBuiltApplication: true, applicationMachine: 'AMD64', nativeModules: natives.map(path => path.slice(destination.length + 1)), extraction };
    if (item.target === 'x64') {
      const userData = join(temp, 'userData');
      await mkdir(userData);
      await writeFile(join(userData, 'settings.json'), JSON.stringify({ uiLanguage: 'zh-CN', closeToTray: false, startupInitialized: true, autoUpdate: false, engineAutoUpdate: false, usageReporting: false, mcpHttpEnabled: false }));
      const env = { ...process.env, MULTIZEN_USER_DATA_DIR: userData, MULTIZEN_SKIP_ENGINE_BOOTSTRAP: '1', MULTIZEN_NO_TELEMETRY: '1' };
      delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL; delete env.MULTIZEN_STARTUP_TEST_NAME;
      app = await _electron.launch({ executablePath: executable, args: [], env, timeout: 45000 });
      await app.context().route(/^https?:/, route => route.abort());
      const page = await app.firstWindow();
      await page.waitForFunction(() => document.documentElement.lang === 'zh-CN' && !!window.multizen?.startup);
      assert.match(page.url(), /^file:/);
      assert.equal((await page.evaluate(() => window.multizen.startup.get())).supported, false);
      assert.equal((await page.evaluate(() => window.multizen.settings.get())).closeToTray, false);
      await page.evaluate(() => window.multizen.language.set('zh-TW'));
      await page.waitForFunction(() => document.documentElement.lang === 'zh-TW');
      result.runtime = await app.evaluate(({ app }) => ({ packaged: app.isPackaged, electron: process.versions.electron, appVersion: app.getVersion() }));
      assert.equal(result.runtime.packaged, true);
      await app.close(); app = null;
      result.extractedApplicationSmoke = 'PASS';
    } else result.armHardwareRuntime = 'NOT_TESTED';
    report.installers.push(result);
    console.log(`PASS ${item.target}: SHA-256, embedded payload, AMD64 application and native modules`);
  }
  report.result = 'PASS';
} catch (error) { report.result = 'FAIL'; report.error = String(error); process.exitCode = 1; console.error(error); }
finally {
  if (app) await app.close().catch(() => {});
  report.finishedAt = new Date().toISOString();
  await mkdir(evidence, { recursive: true });
  await writeFile(join(evidence, 'windows-installer-verification.json'), JSON.stringify(report, null, 2));
  assert.ok(resolve(temp).startsWith(resolve(tmpdir()) + sep) && temp.split(sep).at(-1).startsWith('multizen-installer-verify-'));
  await rm(temp, { recursive: true, force: true });
}
