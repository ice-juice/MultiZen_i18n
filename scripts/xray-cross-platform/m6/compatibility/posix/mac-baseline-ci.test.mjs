/** Mac CI contract fixtures: no native Mac build, network fetch or GUI run. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, link } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { BASELINE } from './contract.mjs';
import { childEnvironment, fetchA, validateM4, sameIdentity, validatePreparedBuild, BUILD_STEPS, collectEvidence, MAX_LOG } from './mac-baseline-ci.mjs';

const here = dirname(fileURLToPath(import.meta.url)), ctx = { platformKey: 'darwin-x64', arch: 'x64', sourceCommit: '2'.repeat(64), runId: '123', runAttempt: '2' };
async function fixture(t) { const path = await mkdtemp(join(here, '.fixture-')); t.after(() => rm(path, { recursive: true, force: true })); return path; }
const writeJson = (path, value) => writeFile(path, JSON.stringify(value));

test('build/test child environments discard tokens, tracing, injected code and inherited Git configuration', () => {
  const env = childEnvironment({ PATH: 'path', HOME: 'owned', PRODUCT_PHASE: 'm4', GH_TOKEN: 'secret', GITHUB_TOKEN: 'secret2',
    XRAY_ENGINE_GITHUB_TOKEN: 'secret3', ACTIONS_RUNTIME_TOKEN: 'secret4', GIT_TRACE_CURL: '1', GIT_CONFIG_COUNT: '99',
    GIT_CONFIG_VALUE_0: 'secret5', NODE_OPTIONS: '--require arbitrary', ELECTRON_RUN_AS_NODE: '1' });
  assert.equal(env.PATH, 'path'); assert.equal(env.HOME, 'owned'); assert.equal(env.PRODUCT_PHASE, 'm4');
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'XRAY_ENGINE_GITHUB_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'GIT_TRACE_CURL', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_VALUE_0', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE']) assert.equal(env[key], undefined);
});

function fakeGit({ changedRefs = false, origin = 'https://github.com/ice-juice/MultiZen_i18n.git' } = {}) {
  const calls = []; let count = 0;
  return { calls, execute: async (command, args, options) => {
    calls.push({ command, args, env: options.env });
    if (args[0] === 'remote') return { stdout: origin };
    if (args[0] === 'fetch') return { stdout: '' };
    if (args[0] === 'for-each-ref') return { stdout: ++count > 1 && changedRefs ? 'changed-ref' : 'same-ref' };
    if (args.includes('--show-object-format')) return { stdout: 'sha256' };
    if (args.at(-1) === 'HEAD') return { stdout: ctx.sourceCommit };
    if (args.at(-1) === BASELINE + '^{commit}') return { stdout: BASELINE };
    if (args.at(-1) === BASELINE + '^{tree}') return { stdout: '3'.repeat(64) };
    throw new Error('Unexpected fake command');
  } };
}
test('shared exact-object fetch authenticates only fetch, never CLI args or other Git children', async t => {
  const temp = await fixture(t), mock = fakeGit(), output = join(temp, 'fetch.json');
  const report = await fetchA(ctx, { GH_TOKEN: 'fixture-token', GITHUB_TOKEN: 'other', GIT_TRACE: '1', GIT_CONFIG_COUNT: '99' }, mock.execute, output);
  assert.equal(report.status, 'PASS_EXACT_BASELINE_OBJECT_PRESENT'); assert.equal(report.sourceCommit, BASELINE); sameIdentity(report.context, ctx);
  const fetch = mock.calls.find(row => row.args[0] === 'fetch');
  assert.deepEqual(fetch.args, ['fetch', '--no-tags', '--no-prune', '--no-write-fetch-head', '--no-recurse-submodules', '--no-auto-maintenance', '--refmap=', 'origin', BASELINE]);
  assert.equal(fetch.env.GIT_CONFIG_COUNT, '2');
  assert.equal(fetch.env.GIT_CONFIG_VALUE_0, 'AUTHORIZATION: basic ' + Buffer.from('x-access-token:fixture-token').toString('base64'));
  for (const row of mock.calls) {
    assert.equal(row.env.GH_TOKEN, undefined); assert.equal(row.env.GITHUB_TOKEN, undefined); assert.equal(row.env.GIT_TRACE, undefined);
    assert.ok(!JSON.stringify(row.args).includes('fixture-token'));
    if (row !== fetch) assert.equal(row.env.GIT_CONFIG_COUNT, undefined);
  }
  await assert.rejects(fetchA(ctx, { GH_TOKEN: 'fixture-token' }, mock.execute, output), /FETCH_RECEIPT_MUST_BE_NEW/);
  assert.ok(!(await readFile(output, 'utf8')).includes('fixture-token'));
});
test('shared fetch refuses foreign repository and any ref change', async t => {
  const temp = await fixture(t);
  for (const [name, options, pattern] of [['foreign', { origin: 'https://github.com/other/repo.git' }, /Unexpected baseline remote/], ['refs', { changedRefs: true }, /changed HEAD or a ref/]]) {
    const mock = fakeGit(options), output = join(temp, name + '.json');
    await assert.rejects(fetchA(ctx, { GH_TOKEN: 'fixture-token' }, mock.execute, output), pattern);
    assert.equal(JSON.parse(await readFile(output, 'utf8')).status, 'FAIL');
    if (name === 'foreign') assert.ok(!mock.calls.some(row => row.args[0] === 'fetch'));
  }
});

const m4Fixture = () => {
  const candidate = { sourceCommit: ctx.sourceCommit, platformKey: ctx.platformKey,
    ...Object.fromEntries(['executableSha256', 'appAsarSha256', 'runtimeManifestSha256', 'coreSha256', 'hostSha256'].map(name => [name, name])) };
  return { environment: { ...ctx, status: 'PASS_NATIVE_IDENTITY' }, gate: { ...ctx, status: 'PASS_PRODUCT_AND_DIRECTORY_INSTALLATION', checks: Array.from({ length: 14 }, () => ({ passed: true })) }, candidate,
    ...Object.fromEntries([['product', 22], ['shared', 9]].map(([key, count]) => [key, { result: 'PASS', platformKey: ctx.platformKey, packaged: true,
      checks: Array.from({ length: count }, (_, i) => String(i)), candidate: { ...candidate }, cleanupErrors: [], pageErrors: [] }])) };
};
test('Mac admission requires current same-run M4 14/22/9 and refuses source or candidate substitutions', () => {
  validateM4(m4Fixture(), ctx);
  for (const mutate of [v => { v.environment.sourceCommit = BASELINE; }, v => { v.gate.runAttempt = '1'; },
    v => { v.gate.checks.pop(); }, v => { v.product.checks.pop(); }, v => { v.shared.result = 'FAIL'; },
    v => { v.shared.candidate.appAsarSha256 = 'different'; }, v => { v.product.cleanupErrors.push('leftover'); }]) {
    const value = m4Fixture(); mutate(value); assert.throws(() => validateM4(value, ctx));
  }
  assert.throws(() => sameIdentity({ ...ctx, sourceCommit: BASELINE }, { ...ctx, sourceCommit: BASELINE }), /OLD_A_CANNOT/);
});

function preparedFixture() {
  const before = { version: '0.4.6', appId: 'com.multizen.desktop', appAsarSha256: 'same-asar', mainSha256: 'same-main', executableSha256: 'unsigned' };
  const after = { ...before, executableSha256: 'signed' };
  return { status: 'PASS_GENUINE_MAC_BASELINE_PACKAGE', baselineSourceCommit: BASELINE, verificationSourceCommit: ctx.sourceCommit,
    target: ctx.platformKey, runId: ctx.runId, runAttempt: ctx.runAttempt, compatibilityResult: 'NOT_EXECUTED', applicationLaunched: false,
    baselineApplicationBuilt: true, signatureVerified: true, sourceCodeChanged: false, changedTrackedSource: [], verificationCheckoutUnchanged: true,
    developerIdTrusted: false, package: after, beforeSigning: before,
    nativeContext: { node: '22.23.5', platform: 'darwin', arch: 'x64', machine: 'x86_64', runnerOS: 'macOS', runnerArch: 'X64', runnerEnvironment: 'github-hosted' },
    embeddedRuntime: { electron: '33.4.11', abi: '130', platform: 'darwin', arch: ctx.arch, sqliteNativeLoaded: true },
    steps: BUILD_STEPS.map(name => ({ name, status: 'PASS', exitCode: 0, cleanupConfirmed: true, timedOut: false, overflow: false })),
    signing: { status: 'ADHOC_SEALED_PENDING_NATIVE_VERIFY', identity: '-', tool: '@electron/osx-sign@1.3.1', before, after, sourceOrAsarPatched: false, developerIdTrusted: false } };
}
test('preparation admission requires real signature/ABI completion and never accepts a rollback PASS', () => {
  validatePreparedBuild(preparedFixture(), ctx);
  for (const mutate of [v => { v.signatureVerified = false; }, v => { v.embeddedRuntime.abi = '127'; },
    v => { v.embeddedRuntime.arch = 'arm64'; }, v => { v.nativeContext.runnerEnvironment = 'self-hosted'; }, v => { v.embeddedRuntime.sqliteNativeLoaded = false; },
    v => { v.steps.pop(); }, v => { v.steps[0].cleanupConfirmed = false; }, v => { v.sourceCodeChanged = true; },
    v => { v.compatibilityResult = 'PASS'; }, v => { v.runAttempt = '1'; }, v => { v.beforeSigning.mainSha256 = 'patched'; }]) {
    const value = preparedFixture(); mutate(value); assert.throws(() => validatePreparedBuild(value, ctx));
  }
});

test('bounded collection preserves raw current environment and reports only unexecuted compatibility', async t => {
  const temp = await fixture(t), source = join(temp, 'raw'), destination = join(temp, 'upload'); await mkdir(source);
  await writeJson(join(source, 'environment.json'), { ...ctx, sourceSha256: { 'verification.mjs': 'hash' } });
  await writeJson(join(source, 'gate.json'), { status: 'FAIL', stages: { preparation: 'NOT_EXECUTED', roundtrip: 'NOT_EXECUTED' } });
  const report = await collectEvidence(source, destination, ctx);
  assert.equal(report.compatibilityResult, 'NOT_EXECUTED'); assert.equal(report.roundtripExecuted, false); assert.equal(report.packagesUploaded, false); assert.equal(report.userDataUploaded, false);
  assert.deepEqual((await readdir(destination)).sort(), ['environment.json', 'evidence-index.json', 'gate.json']);
  assert.deepEqual(await readFile(join(source, 'environment.json')), await readFile(join(destination, 'environment.json')));
});
test('collection rejects unknown binaries, oversized logs, hardlinks and old-source environments before copying', async t => {
  const temp = await fixture(t);
  for (const name of ['binary', 'oversized', 'hardlink', 'old-source']) {
    const source = join(temp, name), destination = join(temp, name + '-upload'); await mkdir(source);
    await writeJson(join(source, 'environment.json'), { ...ctx, sourceCommit: name === 'old-source' ? BASELINE : ctx.sourceCommit });
    if (name === 'binary') await writeFile(join(source, 'MultiZen.dmg'), 'fixture');
    if (name === 'oversized') await writeFile(join(source, 'pure-tests.log'), Buffer.alloc(MAX_LOG + 1));
    if (name === 'hardlink') await link(join(source, 'environment.json'), join(source, 'gate.json'));
    await assert.rejects(collectEvidence(source, destination, ctx)); assert.deepEqual(await readdir(destination), []);
  }
});

test('merge snippet is Mac-only, fetch-scoped token and bounded upload after same-job M4', async () => {
  const require = createRequire(fileURLToPath(new URL('../../../../../apps/desktop/package.json', import.meta.url)));
  const steps = require('js-yaml').load(await readFile(join(here, 'ci-workflow-snippet.yml'), 'utf8'));
  assert.equal(steps.length, 7); assert.ok(steps.every(step => step.if.includes("startsWith(matrix.platform, 'darwin-')")));
  assert.deepEqual(steps.filter(step => step.env?.GH_TOKEN).map(step => step.id), ['mac_a_fetch']);
  assert.ok(steps.find(step => step.id === 'mac_a_gate').if.includes("steps.mac_a_record.outcome == 'success'"));
  assert.ok(steps.find(step => step.id === 'mac_a_collect').if.includes('!cancelled()'));
  const upload = steps.at(-1); assert.equal(upload.uses, 'actions/upload-artifact@v4');
  assert.ok(upload.with.path.includes('/posix/.runtime/ci-upload/')); assert.ok(!upload.with.path.includes('**'));
});
