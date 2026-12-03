/** Mac owned descendant observation over the existing read-only C helper and B host identity observer. */
import assert from 'node:assert/strict';
import {realpath} from 'node:fs/promises';
import {join,basename} from 'node:path';
import {inspectProcess} from '../../../m4/product/support.mjs';
import {root,inside,command,hashFile} from './mac-support.mjs';

export function uniqueRoles(rows) {
  const values=new Map();for(const row of rows){const key=row.pid+':'+row.start;values.set(key,{...values.get(key),...row});}return [...values.values()];
}
export async function createProcessObserver(observer,run) {
  const source=join(root,'scripts/xray-cross-platform/m4/product/process-observer.c'),executable=join(run,'owned-process-observer'),flags=['-std=c11','-O2','-Wall','-Wextra','-Werror'];
  const compiler=(await command('cc',['--version'],{cwd:run})).stdout.trim();
  await command('cc',[...flags,source,'-o',executable],{cwd:run,timeout:60000});
  const evidence={sourceSha256:await hashFile(source),binarySha256:await hashFile(executable),compilerVersion:compiler,flags};
  async function details(pid) {
    assert.ok(Number.isInteger(pid)&&pid>1);const row=JSON.parse((await command(executable,[String(pid)],{cwd:run,timeout:3000})).stdout);assert.equal(row.pid,pid);return row;
  }
  async function remember(kind,pid,path,parentPid) {
    const before=await inspectProcess(observer,pid),row=await details(pid);assert.ok(before.start&&['same-running','different'].includes(before.status));
    assert.equal(await realpath(row.executable),await realpath(path));if(parentPid!==undefined)assert.equal(row.ppid,parentPid);
    assert.equal((await inspectProcess(observer,pid,before.start)).status,'same-running');
    return {kind,pid,start:before.start,parentPid:row.ppid,executable:await realpath(path)};
  }
  async function observe(main,product) {
    assert.equal((await inspectProcess(observer,main.pid,main.start)).status,'same-running');const pending=[main.pid],seen=new Set(),rows=[];
    while(pending.length) {
      const pid=pending.shift();if(seen.has(pid))continue;seen.add(pid);assert.ok(seen.size<128,'Owned Mac application tree bound exceeded');
      let parent;try{parent=await details(pid);}catch(error){if(pid!==main.pid&&[3,4].includes(error.code))continue;throw error;}
      if(pid===main.pid)assert.equal(await realpath(parent.executable),product.executable);
      for(const childPid of parent.children) {
        let child;try{child=await details(childPid);}catch(error){if([3,4].includes(error.code))continue;throw error;}
        if(child.ppid!==pid)continue;
        const path=await realpath(child.executable),host=path===product.runtime.assets.hostPath,core=path===product.runtime.assets.corePath;
        const runtime=host||core||inside(join(product.resources,'xray'),path)||['xray','xray-host','xray.exe','XrayHost.exe'].includes(basename(path));
        const kind=host?(pid===main.pid?'host':'guardian'):core?'core':runtime?'unexpected-runtime':'application-child';
        rows.push(await remember(kind,childPid,path,pid));pending.push(childPid);
      }
    }
    assert.equal((await inspectProcess(observer,main.pid,main.start)).status,'same-running');
    return {applicationActors:[main,...rows.filter(row=>row.kind==='application-child')],runtimeRoles:rows.filter(row=>row.kind!=='application-child'),observedProcesses:seen.size};
  }
  async function recover(product) {
    const actors=[];
    for(const childPid of (await details(process.pid)).children) {
      let child;try{child=await details(childPid);}catch(error){if([3,4].includes(error.code))continue;throw error;}
      if(child.ppid===process.pid&&await realpath(child.executable)===product.executable)actors.push(await remember('product-main',childPid,product.executable,process.pid));
    }
    assert.ok(actors.length<=1,'Ambiguous Mac launch recovery');return actors;
  }
  return {details,remember,observe,recover,evidence};
}
