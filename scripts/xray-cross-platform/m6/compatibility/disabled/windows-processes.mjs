/** Observe only descendants of saved identities; never enumerate or kill by process name. */
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {realpath} from 'node:fs/promises';
import {join,relative,sep} from 'node:path';
import {inspectProcess,projectRoot} from '../../../m4/product/support.mjs';
const execute=promisify(execFile);
export const portable=path=>relative(projectRoot,path).split(sep).join('/');
export async function processQuery(pid,children=false) {
  assert.ok(Number.isInteger(pid)&&pid>1);
  const filter=(children?'ParentProcessId':'ProcessId')+' = '+pid;
  const script=`[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); @(Get-CimInstance Win32_Process -Filter '${filter}' | Select-Object ProcessId,ParentProcessId,ExecutablePath) | ConvertTo-Json -Compress`;
  const text=(await execute('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{timeout:5000,maxBuffer:32768,windowsHide:true})).stdout.trim();
  const parsed=text?JSON.parse(text):[];return Array.isArray(parsed)?parsed:[parsed];
}
export async function pathMatches(path,wanted) {
  if(!path)return false;
  try{return (await realpath(path)).toLowerCase()===(await realpath(wanted)).toLowerCase();}catch(error){if(error.code==='ENOENT')return false;throw error;}
}
export async function rememberRole(observer,kind,pid,path,parentPid) {
  const [identity,rows]=await Promise.all([inspectProcess(observer,pid),processQuery(pid)]);assert.equal(rows.length,1);const details=rows[0];
  assert.ok(identity.start&&['different','same-running'].includes(identity.status),'Unobservable '+kind);
  assert.equal(await pathMatches(details.ExecutablePath,path),true);if(parentPid!==undefined)assert.equal(details.ParentProcessId,parentPid);
  return {kind,pid,start:identity.start,parentPid:details.ParentProcessId,executable:portable(await realpath(path))};
}
export async function recoverLaunchActors(observer,product) {
  const actors=[];
  for(const child of await processQuery(process.pid,true)) {
    if(await pathMatches(child.ExecutablePath,product.executable))actors.push(await rememberRole(observer,'product-main',child.ProcessId,product.executable,process.pid));
    else if(await pathMatches(child.ExecutablePath,process.env.ComSpec??join(process.env.WINDIR??'C:/Windows','System32/cmd.exe'))) {
      const matching=[];for(const main of await processQuery(child.ProcessId,true))if(await pathMatches(main.ExecutablePath,product.executable))matching.push(main);
      if(matching.length){actors.push(await rememberRole(observer,'launch-wrapper',child.ProcessId,child.ExecutablePath,process.pid));
        for(const main of matching)actors.push(await rememberRole(observer,'product-main',main.ProcessId,product.executable,child.ProcessId));}
    }
  }
  return actors;
}
export async function ownedRuntimeChildren(observer,product,actors) {
  const roles=[];assert.ok(actors.some(row=>row.kind==='product-main'),'Runtime observation needs a saved main identity');
  for(const main of actors.filter(row=>row.kind==='product-main')) {
    assert.equal((await inspectProcess(observer,main.pid,main.start)).status,'same-running','Main identity changed during runtime observation');
    for(const child of await processQuery(main.pid,true)) {
      assert.ok(child.ExecutablePath,'Application child identity is not observable');
      if(await pathMatches(child.ExecutablePath,product.assets.corePath))roles.push(await rememberRole(observer,'configuration-core',child.ProcessId,product.assets.corePath,main.pid));
      else if(await pathMatches(child.ExecutablePath,product.assets.hostPath)) {
        const host=await rememberRole(observer,'host',child.ProcessId,product.assets.hostPath,main.pid);roles.push(host);
        for(const core of await processQuery(host.pid,true)) {
          assert.ok(core.ExecutablePath,'Host child identity is not observable');
          if(await pathMatches(core.ExecutablePath,product.assets.corePath))roles.push(await rememberRole(observer,'core',core.ProcessId,product.assets.corePath,host.pid));
        }
      }
    }
  }
  return roles;
}
