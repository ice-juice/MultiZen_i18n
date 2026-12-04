/** Fixed paths, source binding and pre-session preparation environment. */
import assert from 'node:assert/strict';
import {readFile,readdir,lstat,realpath} from 'node:fs/promises';
import {join,resolve,dirname,relative,sep,delimiter} from 'node:path';
import {fileURLToPath} from 'node:url';
import {nativeContext} from '../linux/prepare-linux-baseline.mjs';
import {ordinaryGitEntry} from '../posix/contract.mjs';
import {hashFile,hashBytes,inside} from '../posix/mac-package.mjs';
import {git,cleanEnvironment} from '../disabled/source-variant.mjs';
export {nativeContext,hashFile,hashBytes,inside,git};
export const here=dirname(fileURLToPath(import.meta.url)),root=resolve(here,'../../../../..');
export const CONTRACT=JSON.parse(await readFile(join(here,'contract.json'),'utf8'));
export const portable=path=>relative(root,path).split(sep).join('/');
export const paths=ctx=>({evidence:join(here,'evidence/ci',ctx.platformKey),m5:join(root,'scripts/xray-cross-platform/evidence/m5/product-ci',ctx.platformKey)});
export function childEnvironment(overrides={}) {
  return {...cleanEnvironment(),PATH:dirname(process.execPath)+delimiter+(process.env.PATH??''),YARN_ENABLE_SCRIPTS:'false',
    YARN_ENABLE_GLOBAL_CACHE:'false',USE_HARD_LINKS:'false',PYTHONDONTWRITEBYTECODE:'1',...overrides};
}
export async function json(path) {const stat=await lstat(path);assert.ok(stat.isFile()&&!stat.isSymbolicLink()&&stat.size<=8*1024*1024);return JSON.parse(await readFile(path,'utf8'));}
export async function frozenSources(ctx,prepared) {
  const names=new Set(Object.keys(prepared.sourceSha256));
  for(const folder of [here,resolve(here,'../linux')])for(const entry of await readdir(folder,{withFileTypes:true}))
    if(entry.isFile()&&/\.(?:py|mjs|json)$/.test(entry.name))names.add(portable(join(folder,entry.name)));
  for(const name of ['disabled/source-variant.mjs','disabled/runtime-contract.mjs','inputs.mjs','roundtrip-contract.mjs','baseline-support.mjs',
    'posix/contract.mjs','posix/mac-package.mjs','posix/ciphertext-snapshot.py','posix/prepare-macos-baseline.mjs','posix/mac-baseline-ci.mjs'])
    names.add('scripts/xray-cross-platform/m6/compatibility/'+name);
  for(const name of ['scripts/xray-cross-platform/m4/product/support.mjs','scripts/xray-cross-platform/m4/product/process-observer.c',
    'scripts/xray-cross-platform/m4/installation/windows/updater-config.mjs',
    'scripts/xray-cross-platform/m5/linux/lifecycle.py','scripts/xray-cross-platform/m5/linux/sandbox-helpers.py',
    'scripts/xray-cross-platform/m0/platform-acceptance/configure-linux-sandbox.py'])names.add(name);
  const sourceSha256={};
  assert.equal((await git(root,['rev-parse','HEAD'])).trim(),ctx.sourceCommit);
  for(const name of [...names].sort()) {
    ordinaryGitEntry('100644',name);const path=join(root,name);assert.equal(await realpath(path),path);
    sourceSha256[name]=await hashFile(path);
    if(prepared.sourceSha256[name])assert.equal(sourceSha256[name],prepared.sourceSha256[name]);
    assert.equal((await git(root,['hash-object','--no-filters',path])).trim(),(await git(root,['rev-parse',ctx.sourceCommit+':'+name])).trim(),'D verifier source differs: '+name);
  }
  return sourceSha256;
}
