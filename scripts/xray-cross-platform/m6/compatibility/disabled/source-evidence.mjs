/** Full source inventories have a separate bound; runtime reports stay at 2 MiB. */
import assert from 'node:assert/strict';
import {lstat,readFile,writeFile} from 'node:fs/promises';
import {basename,dirname} from 'node:path';
import {noLinks,MAX_JSON_BYTES} from '../baseline-support.mjs';

export const MAX_SOURCE_EVIDENCE_BYTES=8*1024*1024;
const names=new Set(['preparation.json','original-b.json']);
export const sourceEvidenceLimit=name=>names.has(name)?MAX_SOURCE_EVIDENCE_BYTES:MAX_JSON_BYTES;
function validate(path,value){
  const name=basename(path);assert.ok(names.has(name),'Fixed source evidence name required');
  if(name==='preparation.json')assert.equal(value.kind,'M6_DECLARED_DISABLED_PACKAGE_PREPARATION');
  else{assert.ok(Array.isArray(value.files)&&Array.isArray(value.nativeFiles)&&Array.isArray(value.refs));assert.match(value.head,/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);}
  return value;
}
export async function writeSourceEvidence(path,value){
  validate(path,value);await noLinks(dirname(path));
  const data=Buffer.from(JSON.stringify(value)+'\n');assert.ok(data.length<=MAX_SOURCE_EVIDENCE_BYTES,'Source evidence exceeds its limit');
  await writeFile(path,data);
}
export async function readSourceEvidence(path){
  assert.ok(names.has(basename(path)),'Fixed source evidence name required');await noLinks(path);
  const info=await lstat(path);assert.ok(info.isFile()&&info.nlink===1&&info.size<=MAX_SOURCE_EVIDENCE_BYTES,'Only bounded original source evidence');
  const bytes=await readFile(path);assert.ok(bytes.length<=MAX_SOURCE_EVIDENCE_BYTES,'Source evidence exceeds its limit');
  return validate(path,JSON.parse(bytes));
}
