/** Fetch/build/collect adapters; keeps credentials out of the genuine old build. */
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { mkdir, lstat, readdir, readFile, realpath, copyFile } from 'node:fs/promises';
import { join, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fetchBaseline } from '../baseline-ci.mjs';
import { scopedFetchExecutor, childEnvironment } from '../posix/mac-baseline-ci.mjs';
import { hashFile } from '../posix/mac-package.mjs';
import { reserveReceipt } from '../../../../../apps/desktop/scripts/xray/build-support.mjs';
import { BASELINE } from '../posix/contract.mjs';
import { here, root, nativeContext, prepareLinux, STEP_NAMES } from './prepare-linux-baseline.mjs';

const execute = promisify(execFile);
export const MAX_JSON = 8 * 1024 * 1024, MAX_LOG = 4 * 1024 * 1024 + 8192, MAX_TOTAL = 64 * 1024 * 1024;
export const EVIDENCE = new Set(['environment.json', 'baseline-fetch.json', 'baseline-build.json', 'old-source-files.json', 'm5-private-before.json', 'm5-private-after.json',
  'package-before-helper.json', 'helper.json', 'bundle-before-helper.json', 'bundle-after-helper.json', 'workspace-native-before.json', 'workspace-native-after.json',
  'workspace-native-guard.json', ...STEP_NAMES.map(name => name + '.log')]);
export async function collect(source, destination, ctx) {
  assert.equal(await realpath(source), resolve(source)); await mkdir(destination, { recursive: true }); assert.equal(await realpath(destination), resolve(destination));
  assert.deepEqual(await readdir(destination), []); const files = []; let bytes = 0;
  for (const name of (await readdir(source)).sort()) {
    assert.ok(EVIDENCE.has(name), 'UNKNOWN_LINUX_A_EVIDENCE'); const path = join(source, name), info = await lstat(path);
    assert.ok(info.isFile() && !info.isSymbolicLink() && info.nlink === 1); assert.equal(await realpath(path), resolve(path));
    assert.ok(info.size <= (extname(name) === '.json' ? MAX_JSON : MAX_LOG)); bytes += info.size; assert.ok(bytes <= MAX_TOTAL);
    if (extname(name) === '.json') JSON.parse(await readFile(path, 'utf8'));
    files.push({ file: name, bytes: info.size, sha256: await hashFile(path) });
  }
  assert.ok(files.length); const rawEnvironment = files.some(row => row.file === 'environment.json');
  if (rawEnvironment) { const value = JSON.parse(await readFile(join(source, 'environment.json'), 'utf8'));
    for (const key of ['sourceCommit', 'platformKey', 'runId', 'runAttempt']) assert.equal(value[key], ctx[key]); assert.notEqual(value.sourceCommit, BASELINE); }
  const index = { schemaVersion: 1, kind: 'M6_LINUX_A_PREPARATION_EVIDENCE_ONLY', ...ctx, baselineSourceCommit: BASELINE, files, totalBytes: bytes,
    rawCurrentEnvironmentPresent: rawEnvironment, compatibilityResult: 'NOT_EXECUTED', applicationLaunched: false, packagesUploaded: false, userDataUploaded: false,
    limits: { jsonBytes: MAX_JSON, logBytes: MAX_LOG, aggregateBytes: MAX_TOTAL, files: EVIDENCE.size + 1 } };
  assert.ok(bytes + Buffer.byteLength(JSON.stringify(index, null, 2)) + 1 <= MAX_TOTAL);
  for (const row of files) { await copyFile(join(source, row.file), join(destination, row.file), constants.COPYFILE_EXCL); assert.equal(await hashFile(join(destination, row.file)), row.sha256); }
  const receipt = await reserveReceipt(join(destination, 'evidence-index.json')); try { await receipt.write(index); } finally { await receipt.close(); }
  return index;
}
export async function main(action) {
  const ctx = await nativeContext({ fetch: action === 'fetch' }), evidence = join(here, 'evidence/ci', ctx.platformKey);
  await mkdir(evidence, { recursive: true }); assert.equal(await realpath(evidence), evidence);
  if (action === 'fetch') {
    const head = (await execute('git', ['rev-parse', 'HEAD'], { cwd: root, env: childEnvironment(process.env), timeout: 30000 })).stdout.trim(); assert.equal(head, ctx.sourceCommit);
    const output = join(evidence, 'baseline-fetch.json'); await assert.rejects(lstat(output), { code: 'ENOENT' });
    await fetchBaseline(ctx, process.env, scopedFetchExecutor(execute), output);
  } else if (action === 'prepare') {
    const value = await prepareLinux(join(evidence, 'baseline-build.json')); assert.equal(value.status, 'PASS_GENUINE_LINUX_BASELINE_PACKAGE');
  } else if (action === 'collect') await collect(evidence, join(here, '.runtime/ci-upload', ctx.platformKey), ctx);
  else throw new Error('Expected fetch, prepare or collect');
  console.log('Linux genuine A: ' + action + ' complete; compatibility NOT_EXECUTED');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv[2]);
