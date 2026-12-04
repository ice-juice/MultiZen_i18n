/** Validate the original package file. This module never writes into a product. */
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {readFile,lstat,realpath} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
const require=createRequire(new URL('../../../../../apps/desktop/package.json',import.meta.url));
export function expectedUpdaterCacheName(){
  assert.equal(require('app-builder-lib/package.json').version,'25.1.8');
  const metadata=require('./package.json');
  assert.equal(metadata.name,'@multizen/desktop');
  return require('app-builder-lib/out/util/filename').sanitizeFileName(metadata.name).toLowerCase()+'-updater';
}
export function validateConfiguration(value) {
  assert.ok(value&&typeof value==='object'&&!Array.isArray(value));
  assert.deepEqual([value.provider,value.owner,value.repo],['github','ice-juice','MultiZen_i18n']);
  const allowed=new Set(['provider','owner','repo','releaseType','updaterCacheDirName','channel','publisherName']);
  assert.ok(Object.keys(value).every(key=>allowed.has(key)),'Unexpected updater setting or embedded credential');
  assert.equal(value.updaterCacheDirName,expectedUpdaterCacheName(),'Updater cache must retain the actual pinned builder default');
  if(value.releaseType!==undefined)assert.ok(['draft','release'].includes(value.releaseType));
  if(value.channel!==undefined)assert.equal(value.channel,'latest');
  // Current distribution is unsigned/ad-hoc. Do not invent a trusted publisher.
  assert.equal(value.publisherName,undefined);
  return value;
}
export async function inspectConfiguration(input) {
  const path=resolve(input),stat=await lstat(path);
  assert.ok(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1&&stat.size>0&&stat.size<=32768);
  assert.equal((await realpath(path)).toLowerCase(),path.toLowerCase());
  const bytes=await readFile(path),value=validateConfiguration(require('js-yaml').load(bytes.toString('utf8')));
  return {status:'PASS_PACKAGED_UPDATER_CONFIGURATION',sha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length,
    configuration:value,automaticUpdateExecuted:false,scope:'Original package configuration only; no download/install/update qualification'};
}
export function requireMatchingConfigurations(updater) {
  for(const value of [updater?.B,updater?.D]) {
    assert.equal(value?.status,'PASS_PACKAGED_UPDATER_CONFIGURATION');assert.match(value.sha256,/^[a-f0-9]{64}$/);
    assert.ok(Number.isInteger(value.bytes)&&value.bytes>0);assert.equal(value.automaticUpdateExecuted,false);
    validateConfiguration(value.configuration);
  }
  assert.deepEqual(updater.D,updater.B,'Policy-only D changed the original updater configuration bytes');
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try{assert.equal(process.argv.length,3);console.log(JSON.stringify(await inspectConfiguration(process.argv[2])));}
  catch(error){console.error(JSON.stringify({status:'FAIL_PACKAGED_UPDATER_CONFIGURATION',type:error.name}));process.exitCode=2;}
}
