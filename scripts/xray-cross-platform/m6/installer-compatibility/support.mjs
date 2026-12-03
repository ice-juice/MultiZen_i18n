import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir,readdir} from 'node:fs/promises';
import {join,dirname,resolve,relative,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {hostedContext,noLinks,writeJson,writeLog} from '../compatibility/baseline-support.mjs';
import {hashFile,projectRoot,desktopRoot} from '../../m4/product/support.mjs';
import {cleanEnvironment} from '../compatibility/disabled/source-variant.mjs';
import {verificationSources} from '../compatibility/baseline-ci.mjs';
export {assert,readFile,writeFile,mkdir,join,dirname,resolve,noLinks,writeJson,writeLog,hashFile,projectRoot,desktopRoot,cleanEnvironment};
export const here=dirname(fileURLToPath(import.meta.url)),evidence=join(here,'evidence/windows'),runtimeRoot=join(here,'.runtime');
export const execute=promisify(execFile),portable=path=>relative(projectRoot,path).split(sep).join('/');
export const json=async path=>JSON.parse(await readFile(await noLinks(path),'utf8'));
export const ref=async path=>({path:resolve(path),sha256:await hashFile(await noLinks(path))});
export async function context(){const ctx=await hostedContext();assert.equal(process.env.GITHUB_JOB,'product');return {GITHUB_SHA:ctx.sourceCommit,GITHUB_RUN_ID:ctx.runId,GITHUB_RUN_ATTEMPT:ctx.runAttempt};}
export async function sources(){
  const m4=await json(join(projectRoot,'scripts/xray-cross-platform/evidence/m4/product-ci/win32-x64/environment.json'));
  assert.equal(m4.sourceCommit,process.env.GITHUB_SHA);assert.equal(m4.runId,process.env.GITHUB_RUN_ID);assert.equal(m4.runAttempt,process.env.GITHUB_RUN_ATTEMPT);
  const names=(await readdir(here)).filter(name=>/\.(?:mjs|py)$/.test(name)).map(name=>portable(join(here,name)));
  names.push(...Object.keys(m4.sourceSha256),...Object.keys(await verificationSources()));
  names.push(...['run-windows.py','updater-config.mjs','crash-diagnostics.py','crash-events.ps1'].map(name=>'scripts/xray-cross-platform/m4/installation/windows/'+name),
    'scripts/xray-cross-platform/m6/compatibility/inputs.mjs','scripts/xray-cross-platform/m6/compatibility/baseline-support.mjs',
    'scripts/xray-cross-platform/m6/compatibility/disabled/source-variant.mjs','scripts/xray-cross-platform/m6/compatibility/disabled/runtime-contract.mjs',
    'scripts/xray-cross-platform/m6/compatibility/posix/ciphertext-snapshot.py','scripts/xray-cross-platform/m4/product/support.mjs',
    'apps/desktop/scripts/fixtures/xray-app-peers.mjs','apps/desktop/tests/fixtures/networkServers.ts',
    'apps/desktop/tests/fixtures/network-test-key.pem','apps/desktop/tests/fixtures/network-test-cert.pem','apps/desktop/tests/fixtures/network-geo-cert.pem');
  const unique=[...new Set(names)].sort();
  // Keep Windows CreateProcess command lines bounded; read only Git operations.
  for(let offset=0;offset<unique.length;offset+=48){const group=unique.slice(offset,offset+48);
    await execute('git',['ls-files','--error-unmatch','--',...group],{cwd:projectRoot,env:cleanEnvironment(),timeout:30000,maxBuffer:1024*1024});
    await execute('git',['diff','--exit-code','HEAD','--',...group],{cwd:projectRoot,env:cleanEnvironment(),timeout:30000,maxBuffer:1024*1024});}
  const actual=Object.fromEntries(await Promise.all(unique.map(async name=>[name,await hashFile(await noLinks(join(projectRoot,name)))])));
  for(const [name,sha]of Object.entries(m4.sourceSha256))assert.equal(actual[name],sha,'Original M4 source changed: '+name);
  return actual;
}
export async function frozen(){const saved=await json(join(evidence,'environment.json'));assert.deepEqual(saved.context,await context());assert.deepEqual(saved.sourceSha256,await sources());return saved;}
export async function command(name,executable,args,cwd=projectRoot,timeout=120000,extra={}){
  const row={name,executable:portable(executable),arguments:args,credentialEnvironmentAbsent:true,status:'RUNNING'};
  const env={...cleanEnvironment(),PYTHONDONTWRITEBYTECODE:'1',...extra};
  try{const result=await execute(executable,args,{cwd,env,windowsHide:true,timeout,maxBuffer:4*1024*1024});row.log=await writeLog(join(evidence,name+'.log'),result.stdout,result.stderr);row.status='PASS';return {row,result};}
  catch(error){row.log=await writeLog(join(evidence,name+'.log'),error.stdout??'',error.stderr??error.message);row.status='FAIL';throw error;}
  finally{const path=join(evidence,'commands.json');let rows=[];try{rows=await json(path);}catch(error){if(error.code!=='ENOENT')throw error;}rows.push(row);await writeJson(path,rows);}
}
export async function inventory(source,name){const path=join(evidence,name+'-inventory.json');await command(name+'-inventory','python',['-B',join(here,'installation.py'),'inventory','--source',source,'--output',path]);return ref(path);}
