import assert from 'node:assert/strict';
import {machine} from 'node:os';
import {readFile,writeFile,lstat,realpath,mkdir} from 'node:fs/promises';
import {join,resolve,dirname,relative,basename,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {executeBounded} from '../../../../../apps/desktop/scripts/xray/build-support.mjs';
import {requireNativeContext} from '../posix/contract.mjs';
import {childEnvironment} from '../posix/mac-baseline-ci.mjs';
import {hashFile,hashBytes,inside,inventory,inventoryHash} from '../posix/mac-package.mjs';

export {hashFile,hashBytes,inside,inventory,inventoryHash,childEnvironment};
export const here=dirname(fileURLToPath(import.meta.url)),root=resolve(here,'../../../../..'),desktopRoot=join(root,'apps/desktop');
export const MAX_JSON=8*1024*1024,MAX_LOG=2*1024*1024,MAX_TOTAL=48*1024*1024;
export const portable=path=>relative(root,path).split(sep).join('/');
export function paths(ctx) {return {evidence:join(here,'evidence',ctx.platformKey),upload:join(here,'.runtime/upload',ctx.platformKey),
  m4:join(root,'scripts/xray-cross-platform/evidence/m4/product-ci',ctx.platformKey),originalMac:join(here,'../posix/evidence/ci',ctx.platformKey)};}
export async function nativeContext() {
  const platformKey=process.platform+'-'+process.arch;
  requireNativeContext({target:platformKey,platform:process.platform,arch:process.arch,machine:machine(),node:process.versions.node,environment:process.env});
  assert.equal(process.platform,'darwin');assert.equal(process.env.GITHUB_JOB,'product');assert.equal(await realpath(process.env.GITHUB_WORKSPACE),root);
  assert.equal(process.env.GITHUB_REPOSITORY,'ice-juice/MultiZen_i18n');assert.equal(process.env.GITHUB_SERVER_URL,'https://github.com');
  const temp=await realpath(process.env.RUNNER_TEMP);assert.ok((await lstat(temp)).isDirectory());
  return {platformKey,arch:process.arch,sourceCommit:process.env.GITHUB_SHA,runId:process.env.GITHUB_RUN_ID,runAttempt:process.env.GITHUB_RUN_ATTEMPT,
    job:'product',workspace:root,temp,node:process.versions.node,nodeAbi:process.versions.modules,uid:process.getuid(),euid:process.geteuid(),homeSha256:hashBytes(process.env.HOME)};
}
export async function ordinary(path) {
  path=resolve(path);const stat=await lstat(path);assert.ok(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1);assert.equal(await realpath(path),path);return stat;
}
export async function json(path) {assert.ok((await ordinary(path)).size<=MAX_JSON);return JSON.parse(await readFile(path,'utf8'));}
export async function writeJson(path,value,{exclusive=false,compact=false}={}) {
  assert.ok(inside(here,path));await mkdir(dirname(path),{recursive:true});assert.equal(await realpath(dirname(path)),dirname(path));
  const text=JSON.stringify(value,null,compact?undefined:2)+'\n',bytes=Buffer.byteLength(text);
  assert.ok(bytes<=MAX_JSON,'EVIDENCE_JSON_TOO_LARGE:'+basename(path)+':'+bytes);await writeFile(path,text,exclusive?{flag:'wx'}:{});
}
export async function command(executable,args,{cwd=root,timeout=30000,env=childEnvironment(process.env),maxOutputBytes=MAX_LOG}={}) {
  const result=await executeBounded(executable,args,{cwd,env,timeout,closeGrace:5000,maxOutputBytes});
  assert.ok(result.closeConfirmed&&!result.timedOut&&!result.overflow,'Mac D command close unconfirmed');
  if(result.code!==0)throw Object.assign(new Error(result.stderr||'Mac D command failed'),{code:result.code,stdout:result.stdout,stderr:result.stderr});
  return result;
}
export async function writeLog(path,result) {
  const value=Buffer.from((result.stdout??'')+'\n'+(result.stderr??''));assert.ok(value.length<=MAX_LOG+8192);
  assert.ok(inside(here,path));await writeFile(path,value);return {file:relative(dirname(path),path),bytes:value.length,sha256:await hashFile(path)};
}
