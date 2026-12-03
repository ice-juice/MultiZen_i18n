/** Hosted native Mac A preparation from immutable 6ff86 source. No GUI or publish. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, writeFile, lstat, readdir, realpath } from 'node:fs/promises';
import { dirname, join, resolve, relative, delimiter } from 'node:path';
import { machine } from 'node:os';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { executeBounded, reserveReceipt } from '../../../../../apps/desktop/scripts/xray/build-support.mjs';
import { withNativeWorkspaceGuard } from '../../../../../apps/desktop/scripts/xray/workspace-native.mjs';
import { BASELINE, BASELINE_VERSION, LOCKED_ELECTRON, requireNativeContext, ordinaryGitEntry,
  derivedBuilderConfiguration, nativeBuilderArguments } from './contract.mjs';
import { hashBytes, hashFile, inside, inspectMacPackage, dependencyExecutable, assertSigningOnly } from './mac-package.mjs';

const here = dirname(fileURLToPath(import.meta.url)), root = resolve(here, '../../../../..');
const execute = promisify(execFile);

function environment(overrides = {}) {
  const names = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'SHELL', 'CI', 'SDKROOT', 'DEVELOPER_DIR',
    'GITHUB_ACTIONS', 'GITHUB_WORKSPACE', 'GITHUB_SHA', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT', 'RUNNER_OS', 'RUNNER_ARCH',
    'RUNNER_ENVIRONMENT', 'RUNNER_TEMP', 'PRODUCT_PLATFORM', 'PRODUCT_PHASE'];
  const env = Object.fromEntries(names.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
  return { ...env, PATH: dirname(process.execPath) + delimiter + (env.PATH ?? ''), YARN_ENABLE_SCRIPTS: 'false',
    YARN_ENABLE_GLOBAL_CACHE: 'false', USE_HARD_LINKS: 'false', CSC_IDENTITY_AUTO_DISCOVERY: 'false', GIT_OPTIONAL_LOCKS: '0', ...overrides };
}

async function git(args, options = {}) {
  return (await execute('git', args, { cwd: root, env: environment(), encoding: 'buffer', timeout: 30000, maxBuffer: 32 * 1024 * 1024, ...options })).stdout;
}

async function repositoryState() {
  return { head: (await git(['rev-parse', 'HEAD'])).toString().trim(),
    refsSha256: hashBytes(await git(['for-each-ref', '--format=%(refname) %(objectname)'])) };
}

export async function sourceIdentity(path) {
  const item = await lstat(path); assert.ok(item.isFile() && !item.isSymbolicLink() && item.nlink === 1, 'BASELINE_SOURCE_FILE_REDIRECTED');
  const raw = createHash('sha256'), object = createHash('sha256').update(`blob ${item.size}\0`);
  for await (const bytes of createReadStream(path)) { raw.update(bytes); object.update(bytes); }
  return { sha256: raw.digest('hex'), gitBlob: object.digest('hex'), executable: !!(item.mode & 0o100) };
}

export async function bInputs(candidate) {
  const executable = resolve(root, candidate.executable), resources = resolve(root, candidate.resourceDirectory);
  assert.ok(inside(join(root, 'apps/desktop/release'), executable) && inside(join(root, 'apps/desktop/release'), resources));
  const files = { executableSha256: executable, appAsarSha256: join(dirname(resources), 'app.asar'),
    runtimeManifestSha256: join(resources, 'manifest.runtime.json'), coreSha256: join(resources, 'xray'), hostSha256: join(resources, 'xray-host'),
    packagedSqliteSha256: join(dirname(resources), 'app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node') };
  const result = {};
  for (const [field, path] of Object.entries(files)) {
    assert.equal(await realpath(path), path); result[field] = await hashFile(path); assert.equal(result[field], candidate[field]);
  }
  return result;
}

export async function prepare(values) {
  const wanted = requireNativeContext({ target: values.target, platform: process.platform, arch: process.arch,
    machine: machine(), node: process.versions.node, environment: process.env });
  assert.equal(wanted.platform, 'darwin', 'THIS_STAGE_PREPARES_ONLY_THE_TWO_NATIVE_MAC_TARGETS');
  assert.equal(await realpath(process.env.GITHUB_WORKSPACE), root);
  const output = resolve(values.output); assert.ok(inside(here, output) && output !== here);
  await mkdir(dirname(output), { recursive: true }); assert.equal(await realpath(dirname(output)), dirname(output));
  const receipt = await reserveReceipt(output);
  const report = { schemaVersion: 1, kind: 'M6_GENUINE_MAC_BASELINE_SOURCE_BUILD', status: 'RUNNING', target: values.target,
    baselineSourceCommit: BASELINE, verificationSourceCommit: process.env.GITHUB_SHA, runId: process.env.GITHUB_RUN_ID,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT, steps: [], sourceCodeChanged: null, applicationLaunched: false,
    nativeContext: { node: process.versions.node, platform: process.platform, arch: process.arch, machine: machine(),
      runnerOS: process.env.RUNNER_OS, runnerArch: process.env.RUNNER_ARCH, runnerEnvironment: process.env.RUNNER_ENVIRONMENT },
    compatibilityResult: 'NOT_EXECUTED', developerIdTrusted: false,
    scope: 'Genuine old-source complete native Mac A, explicit external runtime/build config and ad-hoc output signing. Not historic published Mac bytes or A/B/A/B acceptance.' };
  let owned, originalState, candidate, candidatePath, candidateSha, frozenSources, sourceEntries, exportedSource;
  const save = () => receipt.write(report);
  async function verifyOldSource() {
    const changed = [];
    for (const item of sourceEntries) {
      try {
        const actual = await sourceIdentity(join(exportedSource, item.path));
        if (actual.gitBlob !== item.object || actual.executable !== (item.mode === '100755')) changed.push(item.path);
      } catch (error) { changed.push(item.path + ':' + (error.code ?? error.message)); }
    }
    report.changedTrackedSource = changed; report.sourceCodeChanged = changed.length > 0;
    assert.deepEqual(changed, [], 'OLD_SOURCE_LOCK_OR_CONFIGURATION_CHANGED');
  }
  async function verifyOwner() {
    assert.equal(await realpath(owned.directory), owned.directory);
    assert.deepEqual(JSON.parse(await readFile(owned.marker, 'utf8')), owned.value, 'BASELINE_OWNER_MARKER_CHANGED');
  }
  async function command(name, executable, args, cwd, timeout, overrides = {}) {
    await verifyOwner(); const row = { name, status: 'RUNNING', timeoutMs: timeout }; report.steps.push(row); await save();
    console.log('MAC_BASELINE ' + name);
    try {
      const result = await executeBounded(executable, args, { cwd, env: environment(overrides), timeout, closeGrace: 5000, maxOutputBytes: 4 * 1024 * 1024 });
      const log = join(dirname(output), name + '.log');
      await writeFile(log, result.stdout + '\n' + result.stderr, { flag: 'wx' });
      row.log = relative(root, log); row.logSha256 = await hashFile(log);
      Object.assign(row, { exitCode: result.code, timedOut: result.timedOut, overflow: result.overflow, cleanupConfirmed: result.closeConfirmed });
      assert.ok(result.closeConfirmed && !result.timedOut && !result.overflow && result.code === 0, 'BASELINE_STEP_FAILED:' + name);
      row.status = 'PASS'; return result;
    } catch (error) { row.status = 'FAIL'; row.error = error.errorCode ?? error.message; throw error; }
    finally { await verifyOwner(); await save(); }
  }
  try {
    originalState = await repositoryState(); assert.equal(originalState.head, process.env.GITHUB_SHA);
    assert.equal((await git(['rev-parse', '--show-object-format'])).toString().trim(), 'sha256');
    assert.equal((await git(['rev-parse', '--verify', BASELINE + '^{commit}'])).toString().trim(), BASELINE, 'PINNED_BASELINE_OBJECT_REQUIRED');
    const gateDirectory = join(root, 'scripts/xray-cross-platform/evidence/m4/product-ci', values.target);
    const gate = JSON.parse(await readFile(join(gateDirectory, 'gate.json'), 'utf8'));
    assert.equal(gate.status, 'PASS_PRODUCT_AND_DIRECTORY_INSTALLATION'); assert.equal(gate.sourceCommit, process.env.GITHUB_SHA);
    assert.equal(gate.platformKey, values.target); assert.equal(gate.runId, process.env.GITHUB_RUN_ID); assert.equal(gate.runAttempt, process.env.GITHUB_RUN_ATTEMPT);
    assert.ok(gate.checks.length && gate.checks.every(row => row.passed === true));
    candidatePath = join(gateDirectory, 'candidate.json'); candidate = JSON.parse(await readFile(candidatePath, 'utf8')); candidateSha = await hashFile(candidatePath);
    assert.equal(candidate.sourceCommit, process.env.GITHUB_SHA); assert.equal(candidate.platformKey, values.target);
    report.candidateB = { receiptSha256: candidateSha, gateSha256: await hashFile(join(gateDirectory, 'gate.json')), files: await bInputs(candidate) };
    frozenSources = {};
    const sources = ['contract.mjs', 'prepare-macos-baseline.mjs', 'mac-package.mjs'].map(name => join(here, name));
    sources.push(...['build-support.mjs', 'workspace-native.mjs'].map(name => join(root, 'apps/desktop/scripts/xray', name)));
    for (const path of sources) {
      const relativePath = relative(root, path).split('\\').join('/');
      assert.deepEqual(await readFile(path), await git(['cat-file', 'blob', process.env.GITHUB_SHA + ':' + relativePath]), 'UNCOMMITTED_BASELINE_PREPARER');
      frozenSources[relativePath] = await hashFile(path);
    }
    const temp = await realpath(process.env.RUNNER_TEMP), directory = await realpath(await mkdtemp(join(temp, 'm6-mac-a-')));
    const source = join(directory, 'source'); await mkdir(source);
    const marker = join(directory, 'owner.json'), value = { kind: 'M6_PRIVATE_MAC_BASELINE', nonce: randomUUID(), baselineSourceCommit: BASELINE,
      verificationSourceCommit: process.env.GITHUB_SHA, runId: process.env.GITHUB_RUN_ID, runAttempt: process.env.GITHUB_RUN_ATTEMPT,
      target: values.target, sourceDirectory: source };
    await writeFile(marker, JSON.stringify(value) + '\n', { flag: 'wx' }); owned = { directory, marker, value };
    report.staging = owned; report.sourceSha256 = frozenSources; await save();
    const guarded = await withNativeWorkspaceGuard(root, [], dirname(output), async () => {
      const tree = await git(['ls-tree', '-rz', '--full-tree', BASELINE]);
      const entries = tree.toString().split('\0').filter(Boolean).map(line => {
        const tab = line.indexOf('\t'), [mode, type, object] = line.slice(0, tab).split(' '), path = line.slice(tab + 1);
        assert.equal(type, 'blob'); ordinaryGitEntry(mode, path); return { mode, object, path };
      });
      const archive = join(directory, 'baseline-source.tar');
      await command('export-genuine-source', 'git', ['archive', '--format=tar', '--output', archive, BASELINE], root, 60000);
      report.sourceArchiveSha256 = await hashFile(archive);
      await command('extract-genuine-source', '/usr/bin/tar', ['-xf', archive, '-C', source], directory, 60000);
      const original = [];
      for (const item of entries) {
        const actual = await sourceIdentity(join(source, item.path)); assert.equal(actual.gitBlob, item.object, 'EXPORTED_SOURCE_BYTES_DIFFER');
        assert.equal(actual.executable, item.mode === '100755'); original.push({ ...item, ...actual });
      }
      sourceEntries = original; exportedSource = source;
      const sourceManifest = join(dirname(output), 'old-source-files.json');
      await writeFile(sourceManifest, JSON.stringify(original, null, 2) + '\n', { flag: 'wx' });
      report.sourceManifest = { path: relative(root, sourceManifest), sha256: await hashFile(sourceManifest) };
      report.sourceTreeSha256 = hashBytes(tree); report.sourceFiles = original.length;
      const desktop = join(source, 'apps/desktop'), metadata = JSON.parse(await readFile(join(desktop, 'package.json'), 'utf8'));
      assert.equal(metadata.version, BASELINE_VERSION); assert.equal(metadata.productName, 'MultiZen');
      assert.equal(JSON.parse(await readFile(join(source, 'package.json'), 'utf8')).packageManager, 'yarn@4.5.0');
      const version = await command('yarn-version', 'corepack', ['yarn', '--version'], source, 120000); assert.equal(version.stdout.trim(), '4.5.0');
      await command('install-old-lock-without-scripts', 'corepack', ['yarn', 'install', '--immutable', '--mode=skip-build'], source, 600000);
      const sourceRequire = createRequire(join(desktop, 'package.json'));
      for (const [name, version] of [['electron', LOCKED_ELECTRON], ['electron-builder', '25.1.8'], ['better-sqlite3', '11.10.0']]) {
        const path = sourceRequire.resolve(name + '/package.json'); assert.ok(inside(source, await realpath(path))); assert.equal(JSON.parse(await readFile(path, 'utf8')).version, version);
      }
      await command('download-private-locked-electron', process.execPath, [sourceRequire.resolve('electron/install.js')], desktop, 300000);
      await command('build-original-application', process.execPath, [await dependencyExecutable(desktop, 'electron-vite', 'electron-vite'), 'build'], desktop, 300000);
      await command('original-workspace-link-strip', process.execPath, [join(desktop, 'scripts/strip-workspace-symlinks.cjs')], desktop, 60000);
      const outputDirectory = join(desktop, 'release/m6-native-a'), configuration = derivedBuilderConfiguration({ target: values.target,
        sourceDesktop: desktop, output: outputDirectory, electronDist: join(desktop, 'node_modules/electron/dist') });
      const configPath = join(directory, 'task-builder.json'); await writeFile(configPath, JSON.stringify(configuration, null, 2) + '\n', { flag: 'wx' });
      report.buildOverrides = { originalConfigElectron: '33.2.0', selectedOldLockElectron: LOCKED_ELECTRON, originalMacIdentity: '-',
        builderMacIdentity: null, standaloneSigningIdentity: '-', nativeTarget: values.target, applicationVersion: metadata.version,
        configurationSha256: await hashFile(configPath), originalSourceConfigEdited: false };
      await command('package-native-old-application', process.execPath, [await dependencyExecutable(desktop, 'electron-builder', 'electron-builder'), ...nativeBuilderArguments(values.target, configPath)], desktop, 900000);
      const apps = [];
      for (const entry of await readdir(outputDirectory, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const folder = join(outputDirectory, entry.name);
        for (const child of await readdir(folder, { withFileTypes: true })) if (child.isDirectory() && !child.isSymbolicLink() && child.name.endsWith('.app')) apps.push(join(folder, child.name));
      }
      assert.equal(apps.length, 1, 'ONE_NATIVE_BASELINE_APP_REQUIRED'); const bundle = apps[0];
      const preSign = await inspectMacPackage(bundle, desktop, wanted.arch); report.beforeSigning = preSign.evidence;
      const beforeInventory = join(dirname(output), 'bundle-before-signing.json');
      await writeFile(beforeInventory, JSON.stringify(preSign.inventory, null, 2) + '\n', { flag: 'wx' });
      report.beforeSigningInventory = { path: relative(root, beforeInventory), sha256: await hashFile(beforeInventory) };
      const signingReceipt = join(directory, 'adhoc-signing.json');
      await command('adhoc-sign-old-application', process.execPath, [join(here, 'mac-package.mjs'), '--target', values.target, '--desktop', desktop,
        '--app', bundle, '--receipt', signingReceipt], directory, 240000);
      report.signing = JSON.parse(await readFile(signingReceipt, 'utf8'));
      await command('codesign-deep-strict-verify', '/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', bundle], directory, 120000);
      const details = await command('codesign-identity', '/usr/bin/codesign', ['-d', '--verbose=4', bundle], directory, 30000);
      const identityText = details.stdout + details.stderr;
      assert.match(identityText, /^Signature=adhoc$/m); assert.match(identityText, /^Identifier=com\.multizen\.desktop$/m);
      const sealed = await inspectMacPackage(bundle, desktop, wanted.arch);
      assertSigningOnly(preSign.inventory, sealed.inventory);
      assert.equal(sealed.evidence.appAsarSha256, preSign.evidence.appAsarSha256); assert.equal(sealed.evidence.mainSha256, preSign.evidence.mainSha256);
      assert.equal(report.signing.status, 'ADHOC_SEALED_PENDING_NATIVE_VERIFY');
      assert.deepEqual(report.signing.before, preSign.evidence); assert.deepEqual(report.signing.after, sealed.evidence);
      const afterInventory = join(dirname(output), 'bundle-after-signing.json');
      await writeFile(afterInventory, JSON.stringify(sealed.inventory, null, 2) + '\n', { flag: 'wx' });
      report.afterSigningInventory = { path: relative(root, afterInventory), sha256: await hashFile(afterInventory) };
      const probe = "const a=require(process.argv[1]);if(typeof a.Database!=='function')throw Error('SQLITE_NATIVE_EXPORT_MISSING');console.log(JSON.stringify({electron:process.versions.electron,node:process.versions.node,abi:process.versions.modules,platform:process.platform,arch:process.arch,sqliteNativeLoaded:true}));";
      const abi = await command('actual-packaged-electron-sqlite-abi', sealed.executable, ['-e', probe, sealed.sqlite], directory, 30000, { ELECTRON_RUN_AS_NODE: '1' });
      report.embeddedRuntime = JSON.parse(abi.stdout.trim());
      assert.equal(report.embeddedRuntime.electron, LOCKED_ELECTRON); assert.equal(report.embeddedRuntime.abi, '130');
      assert.equal(report.embeddedRuntime.platform, 'darwin'); assert.equal(report.embeddedRuntime.arch, wanted.arch); assert.equal(report.embeddedRuntime.sqliteNativeLoaded, true);
      assert.deepEqual((await inspectMacPackage(bundle, desktop, wanted.arch)).evidence, sealed.evidence, 'ABI_PROBE_CHANGED_BASELINE');
      await verifyOldSource();
      report.package = sealed.evidence; report.app = bundle; report.executable = sealed.executable;
      report.signatureVerified = true; report.baselineApplicationBuilt = true;
      return sealed;
    });
    report.nativeWorkspaceFilesCompared = guarded.count;
    assert.deepEqual(await bInputs(candidate), report.candidateB.files); assert.equal(await hashFile(candidatePath), candidateSha);
    assert.deepEqual(await repositoryState(), originalState, 'VERIFICATION_HEAD_OR_REFS_CHANGED');
    for (const [name, hash] of Object.entries(frozenSources)) assert.equal(await hashFile(join(root, name)), hash, 'BASELINE_PREPARER_SOURCE_CHANGED');
    report.verificationCheckoutUnchanged = true; report.status = 'PASS_GENUINE_MAC_BASELINE_PACKAGE';
  } catch (error) {
    report.status = 'FAIL_GENUINE_MAC_BASELINE_PACKAGE'; report.error = { code: error.errorCode ?? error.code ?? null, message: error.message };
    if (sourceEntries) { try { await verifyOldSource(); report.oldSourceUnchangedOnFailure = true; } catch { report.oldSourceUnchangedOnFailure = false; } }
    if (candidate) { try { report.candidateBUnchangedOnFailure = JSON.stringify(await bInputs(candidate)) === JSON.stringify(report.candidateB.files); } catch { report.candidateBUnchangedOnFailure = false; } }
    if (candidateSha) { try { report.candidateReceiptUnchangedOnFailure = await hashFile(candidatePath) === candidateSha; } catch { report.candidateReceiptUnchangedOnFailure = false; } }
    if (originalState) { try { report.verificationRefsUnchangedOnFailure = JSON.stringify(await repositoryState()) === JSON.stringify(originalState); } catch { report.verificationRefsUnchangedOnFailure = false; } }
    process.exitCode = 2;
  } finally { await save(); await receipt.close(); }
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ strict: true, options: { target: { type: 'string' }, output: { type: 'string' } } });
  try { const result = await prepare(values); console.log(JSON.stringify({ status: result.status, target: result.target, compatibilityResult: result.compatibilityResult })); }
  catch (error) { console.error(JSON.stringify({ status: 'REFUSED_GENUINE_MAC_BASELINE', reason: error.message })); process.exitCode = 2; }
}
