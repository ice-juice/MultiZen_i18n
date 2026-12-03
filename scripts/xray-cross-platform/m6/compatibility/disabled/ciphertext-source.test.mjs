import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,writeFile,unlink,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname,basename} from 'node:path';
import {CIPHERTEXT_HELPER_SHA256} from './runtime-contract.mjs';
import {cleanEnvironment} from './source-variant.mjs';

const execute=promisify(execFile),source=new URL('../posix/ciphertext-snapshot.py',import.meta.url);
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');

test('the actual read-only ciphertext helper exactly matches the shared Windows/Mac pin',async()=>{
  const bytes=await readFile(source);
  assert.equal(sha256(bytes),CIPHERTEXT_HELPER_SHA256,'The checked-out helper bytes must match before any native B/D/B launch');
  assert.equal(bytes.includes(Buffer.from('\r\n')),false,'The pinned helper uses LF on every platform');
  assert.notEqual(sha256(Buffer.from(bytes.toString('utf8').replaceAll('\n','\r\n'))),CIPHERTEXT_HELPER_SHA256,
    'Runtime checks must continue rejecting CRLF bytes; normalization is a checkout rule only');
});

test('a real Git checkout with core.autocrlf=true preserves the exact pinned helper bytes',async()=>{
  const temporaryRoot=await realpath(tmpdir()),directory=await mkdtemp(join(temporaryRoot,'multizen-ciphertext-checkout-'));
  const git=async args=>execute('git',args,{cwd:directory,env:cleanEnvironment(),windowsHide:true,timeout:15000,maxBuffer:1024*1024});
  try {
    // Copy the real attribute and helper, not a synthetic rule or hard-coded source.
    await writeFile(join(directory,'.gitattributes'),await readFile(new URL('../posix/.gitattributes',import.meta.url)));
    await writeFile(join(directory,'ciphertext-snapshot.py'),await readFile(source));
    await git(['init','--quiet']);
    await git(['-c','core.autocrlf=true','-c','core.safecrlf=false','add','--','.gitattributes','ciphertext-snapshot.py']);
    await unlink(join(directory,'ciphertext-snapshot.py'));
    await git(['-c','core.autocrlf=true','checkout-index','--force','--','ciphertext-snapshot.py']);
    const checkedOut=await readFile(join(directory,'ciphertext-snapshot.py'));
    assert.equal(sha256(checkedOut),CIPHERTEXT_HELPER_SHA256,'Windows-style checkout must keep the frozen raw-byte pin');
    assert.deepEqual(checkedOut,await readFile(source));
    const attributes=await git(['check-attr','eol','--','ciphertext-snapshot.py']);
    assert.equal(attributes.stdout.trim(),'ciphertext-snapshot.py: eol: lf');
  }finally {
    assert.equal(await realpath(directory),directory);assert.equal(dirname(directory),temporaryRoot);
    assert.ok(basename(directory).startsWith('multizen-ciphertext-checkout-'));
    await rm(directory,{recursive:true,force:true});
  }
});
