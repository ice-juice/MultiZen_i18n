import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeBounded, publishNoReplace, reserveReceipt } from '../../../../apps/desktop/scripts/xray/build-support.mjs';

test('an output created after the initial observation cannot be replaced', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xray-build-publish-'));
  const temporary = join(directory, 'owned.building'), output = join(directory, 'xray-host');
  await writeFile(temporary, 'validated-owned-host');
  await writeFile(output, 'concurrent-foreign-output', { flag: 'wx' });
  await assert.rejects(publishNoReplace(temporary, output), { errorCode: 'XRAY_BUILD_OUTPUT_EXISTS' });
  assert.equal(await readFile(output, 'utf8'), 'concurrent-foreign-output');
  await assert.rejects(readFile(temporary), { code: 'ENOENT' });
});
test('successful exclusive publication removes only the owned temporary name', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xray-build-publish-'));
  const temporary = join(directory, 'owned.building'), output = join(directory, 'xray-host');
  await writeFile(temporary, 'validated-owned-host'); await publishNoReplace(temporary, output);
  assert.equal(await readFile(output, 'utf8'), 'validated-owned-host');
  await assert.rejects(readFile(temporary), { code: 'ENOENT' });
});
test('a replaced receipt is never reopened or overwritten', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xray-build-receipt-'));
  const path = join(directory, 'receipt.json'), owned = await reserveReceipt(path);
  try {
    await owned.write({ status: 'BUILDING', long: 'initial-owned-content' });
    await assert.rejects(reserveReceipt(path), { errorCode: 'XRAY_BUILD_OUTPUT_EXISTS' });
    await rename(path, join(directory, 'retained-owned-receipt.json'));
    await writeFile(path, 'concurrent-foreign-receipt', { flag: 'wx' });
    await assert.rejects(owned.write({ status: 'PASS' }), { errorCode: 'XRAY_BUILD_RECEIPT_REPLACED' });
    assert.equal(await readFile(path, 'utf8'), 'concurrent-foreign-receipt');
  } finally { await owned.close(); }
});
test('owned receipt updates replace their complete contents through the same descriptor', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xray-build-receipt-'));
  const path = join(directory, 'receipt.json'), owned = await reserveReceipt(path);
  try { await owned.write({ status: 'BUILDING', long: 'initial-owned-content' }); await owned.write({ status: 'PASS' }); }
  finally { await owned.close(); }
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { status: 'PASS' });
});
test('stdout inherited by a child cannot hold execution beyond the deadline', { skip: process.platform === 'win32' }, async () => {
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  const unrelatedClosed = new Promise(resolve => unrelated.once('close', resolve));
  const script = `const {spawn}=require('node:child_process');const p=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore',1,2]});console.log(p.pid);process.exit(0);`;
  const began = Date.now();
  try {
    const result = await executeBounded(process.execPath, ['-e', script], { timeout: 600, closeGrace: 200 });
    assert.equal(result.timedOut, true); assert(Date.now() - began < 2500);
    const childPid = Number(result.stdout.trim()); assert(Number.isSafeInteger(childPid) && childPid > 1);
    const until = Date.now() + 2000; let stopped = false;
    do {
      try {
        process.kill(childPid, 0);
        if (process.platform === 'linux') stopped = /\) [ZX] /.test(await readFile(`/proc/${childPid}/stat`, 'utf8'));
      } catch (error) { if (['ESRCH', 'ENOENT'].includes(error.code)) stopped = true; else throw error; }
      if (!stopped) await new Promise(resolve => setTimeout(resolve, 20));
    } while (!stopped && Date.now() < until);
    assert(stopped, 'the owned compiler descendant must stop');
    assert.equal(unrelated.exitCode, null); process.kill(unrelated.pid, 0);
  } finally { unrelated.kill('SIGKILL'); await unrelatedClosed; }
});
test('output overflow terminates the owned command and returns a bounded failure', async () => {
  const result = await executeBounded(process.execPath, ['-e', 'process.stdout.write("x".repeat(8192));setInterval(()=>{},1000)'], { timeout: 3000, maxOutputBytes: 4096 });
  assert.equal(result.overflow, true); assert.equal(result.stdout, '');
});
