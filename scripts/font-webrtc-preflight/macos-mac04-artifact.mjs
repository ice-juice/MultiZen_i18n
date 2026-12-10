// MAC-04 artifact acceptance: DMG/ZIP integrity, ad-hoc signature, install copy,
// first-launch identity and Xray/package receipts. Does not notarize or publish.
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { access, cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { assertMacosPreflight } from './macos-artifact-contract.mjs';
const root = process.cwd();
const artifactDir = process.env.MAC04_ARTIFACT_DIR ? resolve(process.env.MAC04_ARTIFACT_DIR) : undefined;
const packageReceiptPath = process.env.MAC04_PACKAGE_RECEIPT ? resolve(process.env.MAC04_PACKAGE_RECEIPT) : undefined;
const work = resolve(process.env.MULTIZEN_MAC04_ARTIFACT_OUT ?? `.xiaojiu/font-webrtc-macos/mac04-artifact-${Date.now()}`);
const report = { schemaVersion: 1, task: 'MAC-04 macOS package/install acceptance', at: new Date().toISOString(), checks: [], findings: [] };
const command = (file, args, opts = {}) => {
  const result = spawnSync(file, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...opts });
  return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '', error: result.error ? String(result.error) : null };
};
const sha256 = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const sha512base64 = async path => createHash('sha512').update(await readFile(path)).digest('base64');
const size = async path => (await stat(path)).size;
const check = async (name, fn) => {
  try { await fn(); report.checks.push({ name, status: 'pass' }); console.log('PASS ' + name); }
  catch (error) { report.checks.push({ name, status: 'fail', error: String(error) }); throw error; }
};
try {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('Native macOS arm64 is required');
  if (!artifactDir) throw new Error('MAC04_ARTIFACT_DIR is required');
  if (!packageReceiptPath) throw new Error('MAC04_PACKAGE_RECEIPT is required for the exact candidate');
  const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  report.sourceCommit = sourceCommit;
  const dmg = join(artifactDir, 'MultiZen-mac-arm64.dmg');
  const zip = join(artifactDir, 'MultiZen-mac-arm64.zip');
  const ymlPath = join(artifactDir, 'latest-mac.yml');
  const sourceApp = join(artifactDir, 'mac-arm64/MultiZen.app');
  await mkdir(work, { recursive: true });
  await access(dmg); await access(zip); await access(sourceApp);
  const yml = (await readFile(ymlPath, 'utf8'));
  const expected = Object.fromEntries([...yml.matchAll(/- url: (MultiZen-mac-arm64\.(?:dmg|zip))\n\s+sha512: (.+)\n\s+size: (\d+)/g)].map(match => [match[1], { sha512: match[2], size: Number(match[3]) }]));
  report.artifacts = {};
  for (const [name, path] of [['dmg', dmg], ['zip', zip]]) {
    report.artifacts[name] = { path: path.replace(root + '/', ''), bytes: await size(path), sha256: await sha256(path), sha512: await sha512base64(path) };
  }
  await check('latest-mac.yml hashes and sizes match the DMG/ZIP', async () => {
    for (const [name, path] of [['dmg', dmg], ['zip', zip]]) {
      const entry = expected[`MultiZen-mac-arm64.${name}`];
      assertValue(entry, `missing ${name} entry`);
      assertValue(report.artifacts[name].sha512 === entry.sha512 && report.artifacts[name].bytes === entry.size, `${name} metadata mismatch`);
    }
  });
  await check('DMG checksum verifies', async () => {
    const result = command('hdiutil', ['verify', dmg], { timeout: 120000 });
    report.dmgVerify = { code: result.code, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
    assertValue(result.code === 0, result.stderr || result.stdout);
  });
  const mount = join(work, 'mnt'); await mkdir(mount, { recursive: true });
  const installed = join(work, 'Applications/MultiZen.app');
  await mkdir(join(work, 'Applications'), { recursive: true });
  await check('DMG mounts read-only and installs a copy', async () => {
    const attach = command('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mount, dmg], { timeout: 120000 });
    report.dmgAttach = { code: attach.code, stdout: attach.stdout.trim(), stderr: attach.stderr.trim() };
    assertValue(attach.code === 0, attach.stderr || attach.stdout);
    assertValue((await readdir(mount)).includes('MultiZen.app'), 'MultiZen.app missing from DMG');
    await rm(installed, { recursive: true, force: true });
    execFileSync('ditto', [join(mount, 'MultiZen.app'), installed], { timeout: 300000 });
    const detach = command('hdiutil', ['detach', mount, '-force'], { timeout: 120000 });
    report.dmgDetach = { code: detach.code, stderr: detach.stderr.trim() };
  });
  const installedBinary = join(installed, 'Contents/MacOS/MultiZen');
  await check('installed copy is a valid ad-hoc signed arm64 app', async () => {
    const verify = command('codesign', ['--verify', '--deep', '--strict', '--verbose=2', installed], { timeout: 120000 });
    report.signatureVerify = { code: verify.code, stderr: verify.stderr.trim().split('\n').slice(-3).join('\n') };
    assertValue(verify.code === 0, verify.stderr);
    const display = command('codesign', ['-dv', '--verbose=4', installed], { timeout: 60000 });
    report.signature = { code: display.code, stderr: display.stderr.trim() };
    assertValue(/Signature=adhoc/.test(display.stderr), 'signature is not ad-hoc');
    assertValue(/arm64/.test(display.stderr), 'signature output does not report arm64');
    const info = command('plutil', ['-p', join(installed, 'Contents/Info.plist')], { timeout: 30000 });
    report.infoPlist = info.stdout;
    for (const key of ['CFBundleIdentifier', 'CFBundleShortVersionString', 'LSMinimumSystemVersion']) assertValue(info.stdout.includes(key), `${key} missing`);
    const file = command('file', [installedBinary], { timeout: 30000 });
    report.binaryFile = file.stdout.trim();
    assertValue(/Mach-O 64-bit executable arm64/.test(file.stdout), file.stdout);
    const executableSha = await sha256(installedBinary);
    const sourceSha = await sha256(join(sourceApp, 'Contents/MacOS/MultiZen'));
    assertValue(executableSha === sourceSha, 'installed executable differs from package build');
    report.installedExecutableSha256 = executableSha;
  });
  await check('Gatekeeper and notarization status are recorded accurately', async () => {
    const spctl = command('spctl', ['--assess', '--type', 'execute', '--verbose=4', installed], { timeout: 60000 });
    const stapler = command('stapler', ['validate', installed], { timeout: 60000 });
    report.gatekeeper = { code: spctl.code, stderr: spctl.stderr.trim() };
    report.notarization = { code: stapler.code, stdout: stapler.stdout.trim(), stderr: stapler.stderr.trim() };
    report.findings.push({ id: 'unsigned-not-notarized', detail: 'Ad-hoc signed, not Developer ID signed, not notarized/stapled; spctl is expected to reject.' });
    assertValue(spctl.code !== 0, 'expected Gatekeeper rejection for an ad-hoc build');
  });
  await check('ZIP integrity, extraction and signature match the DMG copy', async () => {
    const test = command('unzip', ['-t', zip], { timeout: 300000 });
    report.zipTest = { code: test.code, tail: test.stdout.trim().split('\n').slice(-2).join('\n') };
    assertValue(test.code === 0, test.stderr || test.stdout);
    const extracted = join(work, 'zip-extracted');
    await rm(extracted, { recursive: true, force: true }); await mkdir(extracted, { recursive: true });
    const unzip = command('ditto', ['-x', '-k', zip, extracted], { timeout: 300000 });
    assertValue(unzip.code === 0, unzip.stderr || unzip.stdout);
    const app = join(extracted, 'MultiZen.app');
    await access(app);
    const verify = command('codesign', ['--verify', '--deep', '--strict', app], { timeout: 120000 });
    assertValue(verify.code === 0, verify.stderr);
    assertValue(await sha256(join(app, 'Contents/MacOS/MultiZen')) === report.installedExecutableSha256, 'ZIP executable differs');
    assertValue(await sha256(join(app, 'Contents/Info.plist')) === await sha256(join(installed, 'Contents/Info.plist')), 'ZIP Info.plist differs');
    report.zipExtracted = true;
  });
  await check('package receipt and Xray runtime manifest are present and coherent', async () => {
    const receipt = JSON.parse(await readFile(packageReceiptPath, 'utf8'));
    const xray = join(installed, 'Contents/Resources/xray');
    const manifest = JSON.parse(await readFile(join(xray, 'manifest.runtime.json'), 'utf8'));
    const files = await readdir(xray);
    report.packageReceipt = receipt;
    report.xray = { files, manifest, manifestSha256: await sha256(join(xray, 'manifest.runtime.json')), coreSha256: await sha256(join(xray, 'xray')), hostSha256: await sha256(join(xray, 'xray-host')) };
    assertValue(receipt.status === 'VERIFIED_PACKAGE_RESOURCES', 'package receipt not verified');
    assertValue(receipt.platformKey === 'darwin-arm64', 'package receipt platform mismatch');
    assertValue(receipt.sourceCommit === sourceCommit && manifest.sourceCommit === sourceCommit, 'package does not match the checked-out source commit');
    assertValue(manifest.schemaVersion === 2 && manifest.platformKey === 'darwin-arm64', 'runtime manifest mismatch');
    assertValue(report.xray.coreSha256 === manifest.core.sha256 && report.xray.hostSha256 === manifest.host.sha256, 'Xray resource hashes mismatch');
    assertValue(receipt.runtime.core.sha256 === manifest.core.sha256 && receipt.runtime.host.sha256 === manifest.host.sha256, 'receipt/binary mismatch');
  });
  await check('fresh installed application passes real storage and loopback preflight', async () => {
    const smokeOutput = join(work, 'product-smoke.json');
    const result = command(process.execPath, [resolve('apps/desktop/scripts/xray/tests/product-package-smoke.mjs'),
      '--target', 'darwin-arm64', '--executable', installedBinary, '--output', smokeOutput], { cwd: root, timeout: 180000 });
    report.productSmokeCommand = { code: result.code, error: result.error };
    try { report.productSmoke = JSON.parse(await readFile(smokeOutput, 'utf8')); }
    catch { throw new Error('Fresh packaged preflight did not produce a report'); }
    assertMacosPreflight(report.productSmoke, { exitCode: result.code, executableSha256: report.installedExecutableSha256, sourceCommit });
  });
  report.status = 'PASS';
} catch (error) {
  report.status = 'FAIL'; report.error = String(error); report.stack = error?.stack;
  console.error(error); process.exitCode = 1;
} finally {
  await mkdir(work, { recursive: true });
  await writeFile(join(work, 'artifact-report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ out: work, status: report.status, checks: report.checks.length, error: report.error?.slice(0, 240) }));
}
function assertValue(value, message) { if (!value) throw new Error(message); }
