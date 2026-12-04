/** Build real old Linux A before M5's private session; never launches its GUI. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, readdir, realpath } from 'node:fs/promises';
import { dirname, join, resolve, relative, sep, delimiter } from 'node:path';
import { machine } from 'node:os';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify, parseArgs } from 'node:util';
import { reserveReceipt, executeBounded } from '../../../../../apps/desktop/scripts/xray/build-support.mjs';
import { withNativeWorkspaceGuard } from '../../../../../apps/desktop/scripts/xray/workspace-native.mjs';
import { BASELINE, BASELINE_VERSION, LOCKED_ELECTRON, ordinaryGitEntry, nativeBuilderArguments, derivedBuilderConfiguration } from '../posix/contract.mjs';
import { sourceIdentity } from '../posix/prepare-macos-baseline.mjs';
import { childEnvironment } from '../posix/mac-baseline-ci.mjs';
import { hashBytes, hashFile, inside, dependencyExecutable } from '../posix/mac-package.mjs';
import { preparationContext, validateM5Preparation } from './contract.mjs';
import { inspectLinuxPackage, assertHelperMetadataOnly } from './package.mjs';

export const here = dirname(fileURLToPath(import.meta.url)), root = resolve(here, '../../../../..');
const execute = promisify(execFile), portable = path => relative(root, path).split(sep).join('/');
export const STEP_NAMES = ['verify-m5-private-before', 'export-genuine-source', 'extract-genuine-source', 'yarn-version', 'install-old-lock-without-scripts',
  'download-private-locked-electron', 'build-original-application', 'original-workspace-link-strip', 'package-native-old-application',
  'configure-one-official-a-helper', 'actual-packaged-electron-sqlite-abi', 'verify-m5-private-after'];
export async function nativeContext({ fetch = false } = {}) {
  const release = Object.fromEntries((await readFile('/etc/os-release', 'utf8')).split('\n').filter(line => /^[A-Z_]+=/.test(line))
    .map(line => { const split = line.indexOf('='); return [line.slice(0, split), line.slice(split + 1).replace(/^"|"$/g, '')]; }));
  const env = { ...process.env }; if (fetch) delete env.GH_TOKEN;
  preparationContext({ target: env.PRODUCT_PLATFORM, platform: process.platform, arch: process.arch, machine: machine(), node: process.versions.node,
    uid: process.getuid?.(), ubuntuId: release.ID, ubuntuVersion: release.VERSION_ID, environment: env });
  assert.equal(await realpath(env.GITHUB_WORKSPACE), root);
  return { platformKey: env.PRODUCT_PLATFORM, sourceCommit: env.GITHUB_SHA, runId: env.GITHUB_RUN_ID, runAttempt: env.GITHUB_RUN_ATTEMPT,
    arch: process.arch, machine: machine(), node: process.versions.node, ubuntuVersion: release.VERSION_ID, job: env.GITHUB_JOB, temp: await realpath(env.RUNNER_TEMP) };
}
const environment = overrides => ({ ...childEnvironment(process.env), PATH: dirname(process.execPath) + delimiter + (process.env.PATH ?? ''), ...overrides });
async function git(args) { return (await execute('git', args, { cwd: root, env: environment(), encoding: 'buffer', timeout: 30000, maxBuffer: 32 * 1024 * 1024 })).stdout; }
async function refs() { return { head: (await git(['rev-parse', 'HEAD'])).toString().trim(), refsSha256: hashBytes(await git(['for-each-ref', '--format=%(refname) %(objectname)'])) }; }
async function newJson(path, value) { const reservation = await reserveReceipt(path); try { await reservation.write(value); } finally { await reservation.close(); } }

export async function prepareLinux(output) {
  const ctx = await nativeContext(); output = resolve(output); assert.ok(inside(join(here, 'evidence'), output));
  await mkdir(dirname(output), { recursive: true }); assert.equal(await realpath(dirname(output)), dirname(output));
  const receipt = await reserveReceipt(output), out = dirname(output);
  const report = { schemaVersion: 1, kind: 'M6_GENUINE_LINUX_BASELINE_SOURCE_BUILD', status: 'RUNNING', ...ctx, baselineSourceCommit: BASELINE,
    verificationSourceCommit: ctx.sourceCommit, steps: [], compatibilityResult: 'NOT_EXECUTED', applicationLaunched: false, sandboxRuntimeVerified: false,
    safeStorageVerified: false, sessionBound: false, appArmorGrantObtained: false, candidateB: 'NOT_REQUIRED_BEFORE_M5_SESSION', sourceCodeChanged: null,
    scope: 'Genuine old-source native Linux A package, one official helper permission change and Node-mode ABI probe; no GUI/keyring/roundtrip/AppImage or minimum-OS acceptance.' };
  let owned, original, exported, beforeRefs, frozen, preparedPath, preparedHash;
  const save = () => receipt.write(report);
  async function owner() { assert.equal(await realpath(owned.directory), owned.directory); assert.deepEqual(JSON.parse(await readFile(owned.marker, 'utf8')), owned.value); }
  async function command(name, executable, args, cwd, timeout, overrides = {}) {
    if (owned) await owner(); const row = { name, status: 'RUNNING', timeoutMs: timeout }; report.steps.push(row); await save();
    try {
      const result = await executeBounded(executable, args, { cwd, env: environment(overrides), timeout, closeGrace: 5000, maxOutputBytes: 4 * 1024 * 1024 });
      const log = join(out, name + '.log'); await writeFile(log, result.stdout + '\n' + result.stderr, { flag: 'wx' });
      Object.assign(row, { log: portable(log), logSha256: await hashFile(log), exitCode: result.code, cleanupConfirmed: result.closeConfirmed, timedOut: result.timedOut, overflow: result.overflow });
      assert.ok(result.code === 0 && result.closeConfirmed && !result.timedOut && !result.overflow, 'LINUX_A_STEP_FAILED:' + name); row.status = 'PASS'; return result;
    } catch (error) { row.status = 'FAIL'; row.error = error.message; throw error; }
    finally { if (owned) await owner(); await save(); }
  }
  async function oldSourceUnchanged() {
    const changed = [];
    for (const entry of original) try { const actual = await sourceIdentity(join(exported, entry.path)); if (actual.gitBlob !== entry.object || actual.executable !== (entry.mode === '100755')) changed.push(entry.path); }
    catch (error) { changed.push(entry.path + ':' + (error.code ?? error.message)); }
    report.changedTrackedSource = changed; report.sourceCodeChanged = changed.length > 0; assert.deepEqual(changed, [], 'OLD_SOURCE_LOCK_OR_CONFIG_CHANGED');
  }
  try {
    beforeRefs = await refs(); assert.equal(beforeRefs.head, ctx.sourceCommit); assert.equal((await git(['rev-parse', '--show-object-format'])).toString().trim(), 'sha256');
    assert.equal((await git(['rev-parse', '--verify', BASELINE + '^{commit}'])).toString().trim(), BASELINE);
    const m5 = join(root, 'scripts/xray-cross-platform/evidence/m5/product-ci', ctx.platformKey); preparedPath = join(m5, 'prepared-runtime.json');
    const prepared = JSON.parse(await readFile(preparedPath, 'utf8')), runtime = JSON.parse(await readFile(join(m5, 'electron-runtime.json'), 'utf8'));
    validateM5Preparation(prepared, runtime, ctx); preparedHash = await hashFile(preparedPath);
    const names = new Set([...Object.keys(prepared.sourceSha256), ...['prepare-linux-baseline.mjs', 'package.mjs', 'contract.mjs', 'baseline-helper.py', 'baseline-ci.mjs', 'contract.test.mjs', 'test_helper.py'].map(name => portable(join(here, name))),
      ...['contract.mjs', 'mac-package.mjs', 'prepare-macos-baseline.mjs', 'mac-baseline-ci.mjs'].map(name => portable(join(here, '../posix', name))),
      ...['baseline-ci.mjs', 'baseline-support.mjs', 'inputs.mjs'].map(name => portable(join(here, '..', name)))]);
    frozen = {};
    for (const name of [...names].sort()) {
      ordinaryGitEntry('100644', name); const path = join(root, name); frozen[name] = await hashFile(path);
      if (prepared.sourceSha256[name]) assert.equal(frozen[name], prepared.sourceSha256[name], 'M5_SOURCE_CHANGED_BEFORE_A_BUILD');
      assert.equal(hashBytes(await git(['cat-file', 'blob', ctx.sourceCommit + ':' + name])), frozen[name], 'LINUX_A_VERIFIER_MUST_BE_COMMITTED');
    }
    report.sourceSha256 = frozen; report.m5PreparedRuntimeSha256 = preparedHash;
    await newJson(join(out, 'environment.json'), { schemaVersion: 1, status: 'PASS_NATIVE_IDENTITY', kind: 'M6_LINUX_A_PRE_SESSION_CONTEXT', ...ctx,
      sourceSha256: frozen, baselineSourceCommit: BASELINE, m5PreparedRuntimeSha256: preparedHash, compatibilityResult: 'NOT_EXECUTED', sessionBound: false });
    const helperScript = join(here, 'baseline-helper.py'), privateBefore = join(out, 'm5-private-before.json');
    await command('verify-m5-private-before', '/usr/bin/python3', ['-I', '-B', helperScript, 'inspect', '--output', privateBefore], root, 30000);
    assert.deepEqual(JSON.parse(await readFile(privateBefore, 'utf8')).privateInputs, prepared.privateInputs);
    const directory = await realpath(await mkdtemp(join(ctx.temp, 'm6-linux-a-'))), source = join(directory, 'source'); await mkdir(source);
    const marker = join(directory, 'owner.json'), value = { kind: 'M6_PRIVATE_LINUX_BASELINE', nonce: randomUUID(), baselineSourceCommit: BASELINE,
      verificationSourceCommit: ctx.sourceCommit, runId: ctx.runId, runAttempt: ctx.runAttempt, target: ctx.platformKey, sourceDirectory: source };
    await writeFile(marker, JSON.stringify(value) + '\n', { flag: 'wx' }); owned = { directory, marker, value }; report.staging = owned; exported = source;
    const guarded = await withNativeWorkspaceGuard(root, [], out, async () => {
      const tree = await git(['ls-tree', '-rz', '--full-tree', BASELINE]);
      const entries = tree.toString().split('\0').filter(Boolean).map(line => { const tab = line.indexOf('\t'), [mode, type, object] = line.slice(0, tab).split(' '), path = line.slice(tab + 1);
        assert.equal(type, 'blob'); ordinaryGitEntry(mode, path); return { mode, object, path }; });
      const archive = join(directory, 'baseline-source.tar'); await command('export-genuine-source', 'git', ['archive', '--format=tar', '--output', archive, BASELINE], root, 60000);
      await command('extract-genuine-source', '/usr/bin/tar', ['-xf', archive, '-C', source], directory, 60000);
      const sourceFiles = [];
      for (const entry of entries) { const actual = await sourceIdentity(join(source, entry.path)); assert.equal(actual.gitBlob, entry.object); assert.equal(actual.executable, entry.mode === '100755'); sourceFiles.push({ ...entry, ...actual }); }
      original = sourceFiles; report.sourceFiles = original.length; report.sourceTreeSha256 = hashBytes(tree); report.sourceArchiveSha256 = await hashFile(archive);
      await newJson(join(out, 'old-source-files.json'), original); report.sourceManifestSha256 = await hashFile(join(out, 'old-source-files.json'));
      const desktop = join(source, 'apps/desktop'), metadata = JSON.parse(await readFile(join(desktop, 'package.json'), 'utf8'));
      assert.equal(metadata.version, BASELINE_VERSION); assert.equal(metadata.productName, 'MultiZen'); assert.equal(metadata.name, '@multizen/desktop');
      assert.equal(JSON.parse(await readFile(join(source, 'package.json'), 'utf8')).packageManager, 'yarn@4.5.0');
      const yarn = await command('yarn-version', 'corepack', ['yarn', '--version'], source, 120000); assert.equal(yarn.stdout.trim(), '4.5.0');
      await command('install-old-lock-without-scripts', 'corepack', ['yarn', 'install', '--immutable', '--mode=skip-build'], source, 600000);
      const require = createRequire(join(desktop, 'package.json'));
      for (const [name, version] of [['electron', LOCKED_ELECTRON], ['electron-builder', '25.1.8'], ['better-sqlite3', '11.10.0']]) {
        const path = require.resolve(name + '/package.json'); assert.ok(inside(source, await realpath(path))); assert.equal(JSON.parse(await readFile(path, 'utf8')).version, version);
      }
      await command('download-private-locked-electron', process.execPath, [require.resolve('electron/install.js')], desktop, 300000);
      await command('build-original-application', process.execPath, [await dependencyExecutable(desktop, 'electron-vite', 'electron-vite'), 'build'], desktop, 300000);
      await command('original-workspace-link-strip', process.execPath, [join(desktop, 'scripts/strip-workspace-symlinks.cjs')], desktop, 60000);
      const packageOutput = join(desktop, 'release/m6-native-a'), configuration = derivedBuilderConfiguration({ target: ctx.platformKey, sourceDesktop: desktop,
        output: packageOutput, electronDist: join(desktop, 'node_modules/electron/dist') }), configPath = join(directory, 'task-builder.json');
      await newJson(configPath, configuration); report.buildOverrides = { configurationSha256: await hashFile(configPath), oldConfigElectron: '33.2.0', oldLockedElectron: LOCKED_ELECTRON,
        explicitTarget: ctx.platformKey, outputKind: 'dir', publish: 'never', oldConfigurationEdited: false, historicalAppImageReproduced: false };
      await command('package-native-old-application', process.execPath, [await dependencyExecutable(desktop, 'electron-builder', 'electron-builder'), ...nativeBuilderArguments(ctx.platformKey, configPath)], desktop, 900000);
      const directoryName = ctx.arch === 'x64' ? 'linux-unpacked' : 'linux-arm64-unpacked';
      const subdirectories = (await readdir(packageOutput, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name);
      assert.deepEqual(subdirectories, [directoryName], 'ONLY_ONE_NATIVE_A_PACKAGE_ALLOWED'); const packaged = join(packageOutput, directoryName);
      const before = await inspectLinuxPackage(packaged, desktop, ctx.platformKey); report.beforeHelper = before.evidence;
      assert.equal(before.evidence.executableSha256, prepared.privateInputs.electronSha256); assert.equal(before.evidence.helperSha256, prepared.privateInputs.helper.sha256);
      await newJson(join(out, 'bundle-before-helper.json'), before.inventory);
      const packageReceipt = join(out, 'package-before-helper.json'); await newJson(packageReceipt, { kind: 'M6_UNSIGNED_GENUINE_LINUX_BASELINE', baselineSourceCommit: BASELINE,
        verificationSourceCommit: ctx.sourceCommit, ownerMarker: marker, executable: before.executable, package: before.evidence });
      await command('configure-one-official-a-helper', '/usr/bin/python3', ['-I', '-B', helperScript, 'apply', '--package-receipt', packageReceipt, '--output', join(out, 'helper.json')], directory, 60000);
      const helper = JSON.parse(await readFile(join(out, 'helper.json'), 'utf8')); assert.equal(helper.status, 'PASS_GENUINE_A_HELPER_CONFIGURATION'); report.helper = helper;
      const sealed = await inspectLinuxPackage(packaged, desktop, ctx.platformKey); assertHelperMetadataOnly(before.inventory, sealed.inventory);
      await newJson(join(out, 'bundle-after-helper.json'), sealed.inventory);
      report.bundleBeforeHelperSha256 = await hashFile(join(out, 'bundle-before-helper.json')); report.bundleAfterHelperSha256 = await hashFile(join(out, 'bundle-after-helper.json'));
      const probe = "const a=require(process.argv[1]);if(typeof a.Database!=='function')throw Error('SQLITE_NATIVE_EXPORT_MISSING');console.log(JSON.stringify({electron:process.versions.electron,node:process.versions.node,abi:process.versions.modules,platform:process.platform,arch:process.arch,sqliteNativeLoaded:true}));";
      const abi = await command('actual-packaged-electron-sqlite-abi', sealed.executable, ['-e', probe, sealed.sqlite], directory, 30000, { ELECTRON_RUN_AS_NODE: '1' });
      report.embeddedRuntime = JSON.parse(abi.stdout.trim()); assert.equal(report.embeddedRuntime.electron, LOCKED_ELECTRON); assert.equal(report.embeddedRuntime.abi, '130');
      assert.equal(report.embeddedRuntime.platform, 'linux'); assert.equal(report.embeddedRuntime.arch, ctx.arch); assert.equal(report.embeddedRuntime.sqliteNativeLoaded, true);
      assert.deepEqual((await inspectLinuxPackage(packaged, desktop, ctx.platformKey)).evidence, sealed.evidence); await oldSourceUnchanged();
      report.package = sealed.evidence; report.executable = sealed.executable; report.packageDirectory = packaged; report.baselineApplicationBuilt = true; report.helperConfigured = true;
    });
    report.nativeWorkspaceFilesCompared = guarded.count;
    const privateAfter = join(out, 'm5-private-after.json'); await command('verify-m5-private-after', '/usr/bin/python3', ['-I', '-B', helperScript, 'inspect', '--output', privateAfter], root, 30000);
    assert.deepEqual(JSON.parse(await readFile(privateAfter, 'utf8')).privateInputs, prepared.privateInputs); assert.equal(await hashFile(preparedPath), preparedHash);
    assert.deepEqual(await refs(), beforeRefs); for (const [name, expected] of Object.entries(frozen)) assert.equal(await hashFile(join(root, name)), expected);
    assert.deepEqual(report.steps.map(row => row.name), STEP_NAMES); assert.ok(report.steps.every(row => row.status === 'PASS'));
    report.verificationCheckoutUnchanged = true; report.status = 'PASS_GENUINE_LINUX_BASELINE_PACKAGE';
  } catch (error) {
    report.status = 'FAIL_GENUINE_LINUX_BASELINE_PACKAGE'; report.error = { code: error.code ?? null, message: error.message };
    if (original) try { await oldSourceUnchanged(); } catch { report.oldSourceGuardFailed = true; }
    if (beforeRefs) try { report.refsUnchangedOnFailure = JSON.stringify(await refs()) === JSON.stringify(beforeRefs); } catch { report.refsUnchangedOnFailure = false; }
  } finally { await save(); await receipt.close(); }
  return report;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ strict: true, options: { output: { type: 'string' } } });
  const result = await prepareLinux(values.output); console.log(JSON.stringify({ status: result.status, compatibilityResult: result.compatibilityResult }));
  if (result.status !== 'PASS_GENUINE_LINUX_BASELINE_PACKAGE') process.exitCode = 2;
}
