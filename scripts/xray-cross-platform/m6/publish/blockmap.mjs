/** Derive an external map without ever appending to accepted distribution bytes. */
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {readFile,lstat} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {resolve} from 'node:path';

const require=createRequire(new URL('../../../../apps/desktop/package.json',import.meta.url));
async function hashes(path) {
  const before=await lstat(path,{bigint:true});assert.ok(before.isFile()&&!before.isSymbolicLink()&&before.nlink===1n);
  const identity=stat=>Object.fromEntries(['dev','ino','nlink','mode','size','mtimeNs','ctimeNs'].map(key=>[key,stat[key]]));
  const sha256=createHash('sha256'),sha512=createHash('sha512');
  for await(const bytes of createReadStream(path)){sha256.update(bytes);sha512.update(bytes);}
  const after=await lstat(path,{bigint:true});assert.deepEqual(identity(after),identity(before),'Accepted bytes changed during hashing');
  return {sha256:sha256.digest('hex'),sha512:sha512.digest('base64'),size:Number(before.size),stat:identity(before)};
}
let phase='arguments';
try {
  assert.equal(process.versions.node,'22.23.5');
  const [input,output]=process.argv.slice(2);assert.equal(process.argv.length,4);assert.ok(input&&output&&resolve(input)!==resolve(output));
  await assert.rejects(lstat(output),{code:'ENOENT'});
  const version=JSON.parse(await readFile(require.resolve('app-builder-bin/package.json'),'utf8')).version;
  assert.equal(version,'5.0.0-alpha.10');
  phase='hash-tool-and-source';
  const executable=require('app-builder-bin').appBuilderPath,builder=await hashes(executable),before=await hashes(input);
  // Explicit --output is essential. Omitting it can append a map to the input.
  phase='derive-external-map';const result=await promisify(execFile)(executable,['blockmap','--input',input,'--output',output],
    {windowsHide:true,timeout:120000,maxBuffer:1024*1024});
  phase='verify-source-and-tool';const measured=JSON.parse(result.stdout);assert.equal(measured.size,before.size);assert.equal(measured.sha512,before.sha512);
  assert.deepEqual(await hashes(input),before);assert.deepEqual(await hashes(executable),builder);
  phase='hash-map';const map=await hashes(output);
  process.stdout.write(JSON.stringify({tool:'app-builder-bin',version,builderSha256:builder.sha256,
    sourceSha256:before.sha256,sourceSha512:before.sha512,sourceBytes:before.size,sha256:map.sha256,bytes:map.size})+'\n');
}catch(error){process.stderr.write(JSON.stringify({status:'FAIL_EXTERNAL_BLOCKMAP',phase,type:error.constructor.name})+'\n');process.exitCode=2;}
