/** Narrow same-M4-job Mac A adapter: no GUI, compatibility run or publication. */
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { mkdir, readFile, writeFile, readdir, lstat, realpath, copyFile } from 'node:fs/promises';
import { dirname, join, resolve, relative, sep, extname } from 'node:path';
import { machine } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { fetchBaseline } from '../baseline-ci.mjs';
import { executeBounded, reserveReceipt } from '../../../../../apps/desktop/scripts/xray/build-support.mjs';
import { BASELINE, BASELINE_VERSION, LOCKED_ELECTRON, requireNativeContext, ordinaryGitEntry, derivedBuilderConfiguration } from './contract.mjs';
import { hashBytes, hashFile, inside, inspectMacPackage, assertSigningOnly } from './mac-package.mjs';
import { prepare, bInputs, sourceIdentity } from './prepare-macos-baseline.mjs';

const here = dirname(fileURLToPath(import.meta.url)), root = resolve(here, '../../../../..');
const execute = promisify(execFile), portable = path => relative(root, path).split(sep).join('/');
export const MAX_JSON = 8 * 1024 * 1024, MAX_LOG = 4 * 1024 * 1024 + 8192, MAX_TOTAL = 64 * 1024 * 1024;
export const TESTS = ['contract.test.mjs', 'mac-package.test.mjs', 'mac-baseline-ci.test.mjs'];
export const BUILD_STEPS = ['export-genuine-source', 'extract-genuine-source', 'yarn-version', 'install-old-lock-without-scripts',
  'download-private-locked-electron', 'build-original-application', 'original-workspace-link-strip', 'package-native-old-application',
  'adhoc-sign-old-application', 'codesign-deep-strict-verify', 'codesign-identity', 'actual-packaged-electron-sqlite-abi'];
const m4Files = { environment: 'environment.json', gate: 'gate.json', candidate: 'candidate.json', product: 'product/product.json', shared: 'shared/shared.json' };
const ownSources = ['contract.mjs', 'mac-package.mjs', 'prepare-macos-baseline.mjs', 'mac-baseline-ci.mjs', ...TESTS,
  'ci-workflow-snippet.yml'].map(name => portable(join(here, name)));
const dependencies = ['.github/workflows/xray-product.yml', 'package.json', 'yarn.lock', '.yarnrc.yml', 'apps/desktop/package.json',
  'scripts/xray-cross-platform/m6/compatibility/baseline-ci.mjs', 'scripts/xray-cross-platform/m6/compatibility/baseline-support.mjs',
  'scripts/xray-cross-platform/m6/compatibility/inputs.mjs', 'scripts/xray-cross-platform/m4/product/support.mjs',
  'apps/desktop/scripts/xray/build-support.mjs', 'apps/desktop/scripts/xray/workspace-native.mjs',
  'apps/desktop/scripts/xray/assets.mjs', 'apps/desktop/scripts/xray/runtime-preparation.mjs', 'apps/desktop/src/shared/xray/asset-contract.mjs'];
export const PERMITTED = new Set(['environment.json', 'gate.json', 'baseline-fetch.json', 'pure-tests.json', 'pure-tests.log',
  'baseline-build.json', 'old-source-files.json', 'bundle-before-signing.json', 'bundle-after-signing.json',
  'workspace-native-before.json', 'workspace-native-after.json', 'workspace-native-guard.json',
  ...Object.keys(m4Files).map(key => 'm4-' + key + '.json'), ...BUILD_STEPS.map(name => name + '.log')]);

export function childEnvironment(environment) {
  const allowed = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'SHELL', 'CI', 'SDKROOT', 'DEVELOPER_DIR',
    'GITHUB_ACTIONS', 'GITHUB_WORKSPACE', 'GITHUB_SHA', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT', 'GITHUB_JOB', 'GITHUB_REPOSITORY',
    'GITHUB_SERVER_URL', 'RUNNER_OS', 'RUNNER_ARCH', 'RUNNER_ENVIRONMENT', 'RUNNER_TEMP', 'PRODUCT_PLATFORM', 'PRODUCT_PHASE'];
  return { ...Object.fromEntries(allowed.filter(key => environment[key] !== undefined).map(key => [key, environment[key]])),
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', YARN_ENABLE_SCRIPTS: 'false', YARN_ENABLE_GLOBAL_CACHE: 'false',
    USE_HARD_LINKS: 'false', CSC_IDENTITY_AUTO_DISCOVERY: 'false' };
}

export function scopedFetchExecutor(exec = execute) {
  return async (command, args, options) => {
    assert.equal(command, 'git');
    const env = childEnvironment(options.env ?? process.env);
    if (args[0] === 'fetch') {
      assert.equal(options.env.GIT_CONFIG_COUNT, '2');
      for (const key of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1']) env[key] = options.env[key];
    }
    return exec(command, args, { ...options, env });
  };
}

const paths = ctx => ({ evidence: join(here, 'evidence/ci', ctx.platformKey), upload: join(here, '.runtime/ci-upload', ctx.platformKey),
  m4: join(root, 'scripts/xray-cross-platform/evidence/m4/product-ci', ctx.platformKey) });
async function ordinary(path) {
  const value = await lstat(path); assert.ok(value.isFile() && value.nlink === 1 && !value.isSymbolicLink(), 'ORDINARY_PRIVATE_EVIDENCE_REQUIRED');
  assert.equal(await realpath(path), resolve(path), 'EVIDENCE_PATH_REDIRECTED'); return value;
}
async function json(path) { assert.ok((await ordinary(path)).size <= MAX_JSON, 'EVIDENCE_JSON_TOO_LARGE'); return JSON.parse(await readFile(path, 'utf8')); }
async function newJson(path, value) {
  assert.ok(Buffer.byteLength(JSON.stringify(value, null, 2)) + 1 <= MAX_JSON);
  const receipt = await reserveReceipt(path); try { await receipt.write(value); } finally { await receipt.close(); }
}
async function git(args) { return (await execute('git', args, { cwd: root, env: childEnvironment(process.env), encoding: 'buffer', timeout: 30000, maxBuffer: 32 * 1024 * 1024 })).stdout; }
async function refs() { return { head: (await git(['rev-parse', 'HEAD'])).toString().trim(), refsSha256: hashBytes((await git(['for-each-ref', '--format=%(refname) %(objectname)'])).toString().trim()) }; }
async function context() {
  const target = process.env.PRODUCT_PLATFORM;
  requireNativeContext({ target, platform: process.platform, arch: process.arch, machine: machine(), node: process.versions.node, environment: process.env });
  assert.equal(process.platform, 'darwin'); assert.equal(process.env.GITHUB_JOB, 'product'); assert.equal(process.env.GITHUB_REPOSITORY, 'ice-juice/MultiZen_i18n');
  assert.equal(process.env.GITHUB_SERVER_URL, 'https://github.com'); assert.equal(await realpath(process.env.GITHUB_WORKSPACE), root);
  return { platformKey: target, sourceCommit: process.env.GITHUB_SHA, runId: process.env.GITHUB_RUN_ID, runAttempt: process.env.GITHUB_RUN_ATTEMPT,
    platform: process.platform, arch: process.arch, machine: machine(), node: process.versions.node, nodeAbi: process.versions.modules,
    workspace: root, temp: await realpath(process.env.RUNNER_TEMP), job: 'product', runnerEnvironment: process.env.RUNNER_ENVIRONMENT };
}
export function sameIdentity(value, ctx) {
  for (const key of ['sourceCommit', 'platformKey', 'runId', 'runAttempt']) assert.equal(value[key], ctx[key], 'CURRENT_RUN_IDENTITY_DIFFERS:' + key);
  assert.notEqual(value.sourceCommit, BASELINE, 'OLD_A_CANNOT_REPLACE_CURRENT_VERIFIER_SOURCE');
}
export function validateM4(reports, ctx) {
  sameIdentity(reports.environment, ctx); sameIdentity(reports.gate, ctx);
  assert.equal(reports.environment.status, 'PASS_NATIVE_IDENTITY'); assert.equal(reports.gate.status, 'PASS_PRODUCT_AND_DIRECTORY_INSTALLATION');
  assert.equal(reports.gate.checks.length, 14); assert.ok(reports.gate.checks.every(row => row.passed === true));
  assert.equal(reports.candidate.sourceCommit, ctx.sourceCommit); assert.equal(reports.candidate.platformKey, ctx.platformKey);
  for (const [key, count] of [['product', 22], ['shared', 9]]) {
    const value = reports[key]; assert.equal(value.result, 'PASS'); assert.equal(value.platformKey, ctx.platformKey);
    assert.equal(value.packaged, true); assert.equal(value.checks.length, count); assert.deepEqual(value.cleanupErrors, []); assert.deepEqual(value.pageErrors, []);
    for (const name of ['executableSha256', 'appAsarSha256', 'runtimeManifestSha256', 'coreSha256', 'hostSha256']) assert.equal(value.candidate[name], reports.candidate[name]);
  }
}
async function currentSources(m4Environment) {
  const names = [...new Set([...Object.keys(m4Environment.sourceSha256), ...ownSources, ...dependencies])].sort(), result = {};
  for (const name of names) {
    ordinaryGitEntry('100644', name); const path = join(root, name); await ordinary(path); result[name] = await hashFile(path);
    if (m4Environment.sourceSha256[name]) assert.equal(result[name], m4Environment.sourceSha256[name], 'M4_SOURCE_CHANGED:' + name);
  }
  return result;
}
async function freeze(ctx) {
  const { evidence, m4 } = paths(ctx), reports = {};
  for (const [name, file] of Object.entries(m4Files)) reports[name] = await json(join(m4, file));
  validateM4(reports, ctx); assert.equal((await refs()).head, ctx.sourceCommit);
  const sourceSha256 = await currentSources(reports.environment);
  for (const name of [...ownSources, ...dependencies]) assert.equal(hashBytes(await git(['cat-file', 'blob', ctx.sourceCommit + ':' + name])), sourceSha256[name], 'VERIFIER_MUST_BE_COMMITTED:' + name);
  const m4ReceiptSha256 = {};
  for (const [name, file] of Object.entries(m4Files)) {
    const from = join(m4, file), to = join(evidence, 'm4-' + name + '.json'); await copyFile(from, to, constants.COPYFILE_EXCL);
    m4ReceiptSha256[name] = await hashFile(from); assert.equal(await hashFile(to), m4ReceiptSha256[name]);
  }
  await newJson(join(evidence, 'environment.json'), { schemaVersion: 1, kind: 'M6_SAME_JOB_MAC_BASELINE_CONTEXT', status: 'PASS_NATIVE_IDENTITY',
    ...ctx, sourceSha256, m4ReceiptSha256, baselineSourceCommit: BASELINE, compatibilityResult: 'NOT_EXECUTED', applicationLaunched: false });
}
async function frozen(ctx) {
  const { evidence, m4 } = paths(ctx), environment = await json(join(evidence, 'environment.json')); sameIdentity(environment, ctx);
  const reports = {};
  for (const [name, file] of Object.entries(m4Files)) {
    assert.equal(await hashFile(join(m4, file)), environment.m4ReceiptSha256[name], 'SAME_JOB_M4_RECEIPT_CHANGED');
    assert.equal(await hashFile(join(evidence, 'm4-' + name + '.json')), environment.m4ReceiptSha256[name]);
    reports[name] = await json(join(m4, file));
  }
  validateM4(reports, ctx); assert.equal((await refs()).head, ctx.sourceCommit);
  assert.deepEqual(await currentSources(reports.environment), environment.sourceSha256, 'VERIFIER_SOURCE_CHANGED');
  return { environment, reports };
}

export async function fetchA(ctx, environment = process.env, exec = execute, output = join(paths(ctx).evidence, 'baseline-fetch.json')) {
  await assert.rejects(lstat(output), { code: 'ENOENT' }, 'FETCH_RECEIPT_MUST_BE_NEW');
  return fetchBaseline(ctx, environment, scopedFetchExecutor(exec), output);
}
async function pureTests(ctx) {
  const out = paths(ctx).evidence;
  const result = await executeBounded(process.execPath, ['--test', ...TESTS.map(name => join(here, name))],
    { cwd: root, env: childEnvironment(process.env), timeout: 120000, closeGrace: 5000, maxOutputBytes: 4 * 1024 * 1024 });
  await writeFile(join(out, 'pure-tests.log'), result.stdout + '\n' + result.stderr, { flag: 'wx' });
  const passed = result.code === 0 && result.closeConfirmed && !result.timedOut && !result.overflow;
  await newJson(join(out, 'pure-tests.json'), { status: passed ? 'PASS_PURE_CHECKS' : 'FAIL', tests: TESTS, productExecuted: false,
    exitCode: result.code, closeConfirmed: result.closeConfirmed, timedOut: result.timedOut, overflow: result.overflow, logSha256: await hashFile(join(out, 'pure-tests.log')) });
  assert.ok(passed, 'MAC_BASELINE_PURE_TESTS_FAILED');
}

export function validatePreparedBuild(build, ctx) {
  assert.equal(build.status, 'PASS_GENUINE_MAC_BASELINE_PACKAGE'); assert.equal(build.baselineSourceCommit, BASELINE);
  assert.equal(build.verificationSourceCommit, ctx.sourceCommit); assert.equal(build.target, ctx.platformKey);
  assert.equal(build.runId, ctx.runId); assert.equal(build.runAttempt, ctx.runAttempt); assert.equal(build.compatibilityResult, 'NOT_EXECUTED');
  assert.equal(build.applicationLaunched, false); assert.equal(build.baselineApplicationBuilt, true); assert.equal(build.signatureVerified, true);
  assert.equal(build.sourceCodeChanged, false); assert.deepEqual(build.changedTrackedSource, []); assert.equal(build.verificationCheckoutUnchanged, true);
  assert.equal(build.developerIdTrusted, false); assert.equal(build.package.version, BASELINE_VERSION); assert.equal(build.package.appId, 'com.multizen.desktop');
  assert.deepEqual(build.nativeContext, { node: '22.23.5', platform: 'darwin', arch: ctx.arch,
    machine: ctx.arch === 'arm64' ? 'arm64' : 'x86_64', runnerOS: 'macOS', runnerArch: ctx.arch === 'arm64' ? 'ARM64' : 'X64', runnerEnvironment: 'github-hosted' });
  assert.equal(build.embeddedRuntime.electron, LOCKED_ELECTRON); assert.equal(build.embeddedRuntime.abi, '130');
  assert.equal(build.embeddedRuntime.platform, 'darwin'); assert.equal(build.embeddedRuntime.arch, ctx.arch); assert.equal(build.embeddedRuntime.sqliteNativeLoaded, true);
  assert.deepEqual(build.steps.map(row => row.name), BUILD_STEPS);
  for (const row of build.steps) assert.ok(row.status === 'PASS' && row.exitCode === 0 && row.cleanupConfirmed === true && row.timedOut === false && row.overflow === false);
  assert.equal(build.signing.status, 'ADHOC_SEALED_PENDING_NATIVE_VERIFY'); assert.equal(build.signing.identity, '-'); assert.equal(build.signing.tool, '@electron/osx-sign@1.3.1');
  assert.equal(build.signing.sourceOrAsarPatched, false); assert.equal(build.signing.developerIdTrusted, false);
  assert.deepEqual(build.signing.before, build.beforeSigning); assert.deepEqual(build.signing.after, build.package);
  for (const name of ['appAsarSha256', 'mainSha256']) assert.equal(build.beforeSigning[name], build.package[name]);
}
async function gate(ctx) {
  const { evidence } = paths(ctx), report = { schemaVersion: 1, kind: 'M6_SAME_JOB_MAC_BASELINE_GATE', status: 'FAIL', ...ctx,
    baselineSourceCommit: BASELINE, compatibilityResult: 'NOT_EXECUTED', applicationLaunched: false, roundtripExecuted: false,
    stages: { tests: 'NOT_EXECUTED', fetch: 'NOT_EXECUTED', preparation: 'NOT_EXECUTED', roundtrip: 'NOT_EXECUTED' }, checks: [] };
  let binding, build;
  const check = async (name, action) => { try { await action(); report.checks.push({ name, passed: true }); }
    catch (error) { report.checks.push({ name, passed: false, error: String(error.message).slice(0, 1500) }); } };
  await check('current frozen source and same-job complete M4 14/22/9', async () => { binding = await frozen(ctx); report.sourceSha256 = binding.environment.sourceSha256; });
  await check('exact same-repository old object fetched with HEAD and refs unchanged', async () => {
    const fetched = await json(join(evidence, 'baseline-fetch.json')); report.stages.fetch = fetched.status;
    assert.equal(fetched.status, 'PASS_EXACT_BASELINE_OBJECT_PRESENT'); assert.equal(fetched.sourceCommit, BASELINE); sameIdentity(fetched.context, ctx);
    assert.equal(fetched.refsUnchanged, true); assert.deepEqual(fetched.after, fetched.before); assert.deepEqual(await refs(), fetched.after);
    assert.equal((await git(['rev-parse', '--verify', BASELINE + '^{commit}'])).toString().trim(), BASELINE);
  });
  await check('pure checks completed without product execution', async () => {
    const tests = await json(join(evidence, 'pure-tests.json')); report.stages.tests = tests.status;
    assert.equal(tests.status, 'PASS_PURE_CHECKS'); assert.deepEqual(tests.tests, TESTS); assert.equal(tests.productExecuted, false);
    assert.equal(tests.exitCode, 0); assert.equal(tests.closeConfirmed, true); assert.equal(tests.timedOut, false); assert.equal(tests.overflow, false);
    assert.equal(tests.logSha256, await hashFile(join(evidence, 'pure-tests.log')));
  });
  await check('genuine complete A with actual strict signature and packaged SQLite ABI', async () => {
    build = await json(join(evidence, 'baseline-build.json')); report.stages.preparation = build.status; validatePreparedBuild(build, ctx);
    assert.ok(Object.keys(build.sourceSha256).length >= 5);
    for (const [name, digest] of Object.entries(build.sourceSha256)) assert.equal(digest, binding.environment.sourceSha256[name], 'BUILD_VERIFIER_SOURCE_DIFFERS');
    for (const row of build.steps) { const log = join(evidence, row.name + '.log'); assert.equal(resolve(root, row.log), log); assert.equal(await hashFile(log), row.logSha256); }
    const details = await readFile(join(evidence, 'codesign-identity.log'), 'utf8');
    assert.match(details, /^Signature=adhoc$/m); assert.match(details, /^Identifier=com\.multizen\.desktop$/m);
    report.baselineBuildSha256 = await hashFile(join(evidence, 'baseline-build.json')); report.package = build.package; report.embeddedRuntime = build.embeddedRuntime;
  });
  await check('owned baseline, byte-identical source and file-level signing differences', async () => {
    assert.ok(build); const owned = build.staging;
    assert.equal(dirname(owned.directory), ctx.temp); assert.equal(await realpath(owned.directory), owned.directory);
    assert.equal(owned.marker, join(owned.directory, 'owner.json')); assert.deepEqual(await json(owned.marker), owned.value);
    assert.equal(owned.value.sourceDirectory, join(owned.directory, 'source')); assert.equal(owned.value.kind, 'M6_PRIVATE_MAC_BASELINE');
    assert.equal(owned.value.baselineSourceCommit, BASELINE); assert.equal(owned.value.verificationSourceCommit, ctx.sourceCommit);
    assert.equal(owned.value.runId, ctx.runId); assert.equal(owned.value.runAttempt, ctx.runAttempt); assert.equal(owned.value.target, ctx.platformKey);
    assert.equal(await hashFile(join(owned.directory, 'baseline-source.tar')), build.sourceArchiveSha256);
    for (const [name, field] of [['old-source-files.json', 'sourceManifest'], ['bundle-before-signing.json', 'beforeSigningInventory'], ['bundle-after-signing.json', 'afterSigningInventory']]) {
      assert.equal(resolve(root, build[field].path), join(evidence, name)); assert.equal(await hashFile(join(evidence, name)), build[field].sha256);
    }
    const original = await json(join(evidence, 'old-source-files.json')); assert.equal(original.length, build.sourceFiles); assert.ok(original.length > 0);
    for (const row of original) { ordinaryGitEntry(row.mode, row.path); const actual = await sourceIdentity(join(owned.value.sourceDirectory, row.path));
      assert.equal(actual.gitBlob, row.object); assert.equal(actual.sha256, row.sha256); assert.equal(actual.executable, row.mode === '100755'); }
    const before = await json(join(evidence, 'bundle-before-signing.json')), after = await json(join(evidence, 'bundle-after-signing.json')); assertSigningOnly(before, after);
    const desktop = join(owned.value.sourceDirectory, 'apps/desktop'); assert.ok(inside(join(desktop, 'release'), build.app));
    const configPath = join(owned.directory, 'task-builder.json'); assert.equal(await hashFile(configPath), build.buildOverrides.configurationSha256);
    assert.deepEqual(await json(configPath), derivedBuilderConfiguration({ target: ctx.platformKey, sourceDesktop: desktop,
      output: join(desktop, 'release/m6-native-a'), electronDist: join(desktop, 'node_modules/electron/dist') }));
    const actual = await inspectMacPackage(build.app, desktop, ctx.arch); assert.deepEqual(actual.inventory, after); assert.deepEqual(actual.evidence, build.package);
    assert.equal(actual.executable, build.executable);
  });
  await check('verification native modules and same B package remain unchanged', async () => {
    const guard = await json(join(evidence, 'workspace-native-guard.json')); assert.equal(guard.status, 'PASS_NATIVE_WORKSPACE_GUARD'); assert.deepEqual(guard.changed, []);
    assert.deepEqual(await json(join(evidence, 'workspace-native-before.json')), await json(join(evidence, 'workspace-native-after.json')));
    assert.equal(guard.beforeCount, build.nativeWorkspaceFilesCompared); assert.equal(guard.afterCount, guard.beforeCount);
    assert.deepEqual(await bInputs(binding.reports.candidate), build.candidateB.files);
    assert.equal(build.candidateB.receiptSha256, binding.environment.m4ReceiptSha256.candidate); assert.equal(build.candidateB.gateSha256, binding.environment.m4ReceiptSha256.gate);
  });
  if (report.checks.every(row => row.passed)) report.status = 'PASS_GENUINE_MAC_BASELINE_PREPARATION';
  await newJson(join(evidence, 'gate.json'), report); assert.equal(report.status, 'PASS_GENUINE_MAC_BASELINE_PREPARATION');
}

export async function collectEvidence(source, destination, ctx) {
  assert.equal(await realpath(source), resolve(source)); await mkdir(destination, { recursive: true });
  assert.equal(await realpath(destination), resolve(destination)); assert.deepEqual(await readdir(destination), [], 'UPLOAD_DIRECTORY_MUST_BE_FRESH');
  const records = []; let total = 0;
  for (const name of (await readdir(source)).sort()) {
    assert.ok(PERMITTED.has(name), 'UNEXPECTED_EVIDENCE_FILE:' + name); const file = join(source, name), info = await ordinary(file);
    assert.ok(info.size <= (extname(name) === '.json' ? MAX_JSON : MAX_LOG), 'EVIDENCE_FILE_TOO_LARGE');
    total += info.size; assert.ok(total <= MAX_TOTAL && records.length < PERMITTED.size, 'EVIDENCE_TOTAL_TOO_LARGE');
    if (extname(name) === '.json') await json(file);
    records.push({ file: name, bytes: info.size, sha256: await hashFile(file) });
  }
  assert.ok(records.some(row => row.file === 'environment.json'), 'RAW_CURRENT_ENVIRONMENT_REQUIRED');
  sameIdentity(await json(join(source, 'environment.json')), ctx);
  const report = { schemaVersion: 1, kind: 'M6_MAC_BASELINE_PREPARATION_EVIDENCE_ONLY', ...ctx, baselineSourceCommit: BASELINE,
    files: records, totalBytes: total, compatibilityResult: 'NOT_EXECUTED', roundtripExecuted: false, applicationLaunched: false,
    packagesUploaded: false, userDataUploaded: false, limits: { jsonBytes: MAX_JSON, logBytes: MAX_LOG, totalBytes: MAX_TOTAL, files: PERMITTED.size + 1 } };
  assert.ok(total + Buffer.byteLength(JSON.stringify(report, null, 2)) + 1 <= MAX_TOTAL, 'EVIDENCE_WITH_INDEX_TOO_LARGE');
  for (const row of records) { await copyFile(join(source, row.file), join(destination, row.file), constants.COPYFILE_EXCL); assert.equal(await hashFile(join(destination, row.file)), row.sha256); }
  await newJson(join(destination, 'evidence-index.json'), report); return report;
}
export async function main(action) {
  const ctx = await context(), out = paths(ctx); await mkdir(out.evidence, { recursive: true });
  assert.equal(await realpath(out.evidence), out.evidence);
  if (action === 'record') { assert.deepEqual(await readdir(out.evidence), []); await freeze(ctx); }
  else if (action === 'gate') await gate(ctx);
  else if (action === 'collect') await collectEvidence(out.evidence, out.upload, ctx);
  else {
    await frozen(ctx);
    if (action === 'test') await pureTests(ctx);
    else if (action === 'fetch') await fetchA(ctx);
    else if (action === 'prepare') {
      for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'XRAY_ENGINE_GITHUB_TOKEN']) assert.ok(!process.env[key], 'TOKEN_MUST_NOT_ENTER_OLD_SOURCE_BUILD');
      const value = await prepare({ target: ctx.platformKey, output: join(out.evidence, 'baseline-build.json') }); assert.equal(value.status, 'PASS_GENUINE_MAC_BASELINE_PACKAGE');
    } else throw new Error('Expected record, test, fetch, prepare, gate or collect');
  }
  console.log('M6 Mac baseline step complete: ' + action + '; compatibility NOT_EXECUTED');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv[2]);
