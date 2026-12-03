/** OS identity capture for Firefox's intentional informational IPC pid=0. */
import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { hashFile, inspectProcess, inside } from './support.mjs';

const execute=promisify(execFile),here=dirname(fileURLToPath(import.meta.url));
export async function createBrowserIdentityObserver({candidate,data,stage}) {
  const receipt=JSON.parse(await readFile(join(data,'engine-cache.json'),'utf8'));
  assert.equal(receipt.task,'xray-cross-platform');assert.equal(receipt.platformKey,process.platform+'-'+process.arch);
  const pattern=process.platform==='win32'?/^camoufox\/camoufox\.exe$/:
    process.platform==='darwin'?/^camoufox\/[^/]+\.app\/Contents\/MacOS\/camoufox$/:/^camoufox\/camoufox-bin$/;
  const entries=receipt.files.filter(entry=>entry.type==='file'&&pattern.test(entry.path));
  assert.equal(entries.length,1,'Exactly one receipt-bound Camoufox executable required');
  const binary=await realpath(resolve(data,entries[0].path));assert.ok(inside(await realpath(data),binary));
  const binarySha256=await hashFile(binary);assert.equal(binarySha256,entries[0].sha256,'Camoufox executable differs from verified copy receipt');
  const normalize=value=>process.platform==='win32'?value.toLowerCase():value;
  const canonical=async value=>normalize(await realpath(value));
  let observer, nativeObserver;
  if(process.platform!=='win32') {
    observer=join(stage,'browser-process-observer');
    const flags=['-std=c11','-O2','-Wall','-Wextra','-Werror'];
    const version=await execute('cc',['--version'],{timeout:5000,maxBuffer:8192});
    await execute('cc',[...flags,join(here,'process-observer.c'),'-o',observer],{timeout:30000,maxBuffer:8192});
    nativeObserver={compiler:'cc',compilerVersion:version.stdout.trim(),flags,sha256:await hashFile(observer)};
  }
  async function children(parent) {
    assert.equal((await inspectProcess(candidate.runtime.assets,parent.pid,parent.start)).status,'same-running','Browser parent identity changed');
    let details;
    if(process.platform==='win32') {
      const script=`[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${parent.pid}'; if (!$p) { exit 3 }; $c=@(Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${parent.pid}' | Select-Object ProcessId,ParentProcessId,ExecutablePath); @{executable=$p.ExecutablePath;children=$c} | ConvertTo-Json -Depth 4 -Compress`;
      const result=JSON.parse((await execute('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{timeout:4000,maxBuffer:32768,windowsHide:true})).stdout);
      details={executable:result.executable,children:result.children.map(child=>({pid:child.ProcessId,ppid:child.ParentProcessId,executable:child.ExecutablePath}))};
    } else {
      const parentDetails=JSON.parse((await execute(observer,[String(parent.pid)],{timeout:1000,maxBuffer:16384})).stdout);
      const descendants=await Promise.all(parentDetails.children.map(async pid=>{
        try{return JSON.parse((await execute(observer,[String(pid)],{timeout:1000,maxBuffer:16384})).stdout);}
        catch(error){if([3,4].includes(error.code))return null;throw error;}
      }));
      details={executable:parentDetails.executable,children:descendants.filter(Boolean)};
    }
    assert.equal(await canonical(details.executable),await canonical(candidate.executable),'Browser parent executable changed');
    const matches=[];
    for(const child of details.children) {
      if(child.ppid!==parent.pid||!child.executable)continue;
      let childPath;
      try {childPath=await canonical(child.executable);}catch(error){if(error.code==='ENOENT')continue;throw error;}
      if(childPath!==normalize(binary))continue;
      const identity=await inspectProcess(candidate.runtime.assets,child.pid);
      if(identity.start&&['same-running','different'].includes(identity.status))matches.push({pid:child.pid,start:identity.start});
    }
    assert.equal((await inspectProcess(candidate.runtime.assets,parent.pid,parent.start)).status,'same-running','Browser parent changed during observation');
    return matches;
  }
  return {
    evidence:{engine:'camoufox',binarySha256,receiptPath:entries[0].path,nativeObserver:nativeObserver??null,scope:'Exact executable and direct children of saved application main'},
    snapshot:children,
    async afterLaunch(parent,before,ipcPid) {
      assert.equal(ipcPid,0,'Firefox fallback is only valid for the explicit unknown-pid contract');
      const previous=new Set(before.map(value=>value.pid+':'+value.start)),started=performance.now();
      do {
        const current=(await children(parent)).filter(value=>!previous.has(value.pid+':'+value.start));
        assert.ok(current.length<=1,'Ambiguous new Camoufox children');
        if(current.length===1) {
          assert.equal(await hashFile(binary),binarySha256,'Camoufox executable changed during launch');
          const role=current[0];assert.equal((await inspectProcess(candidate.runtime.assets,role.pid,role.start)).status,'same-running');
          return {...role,identitySource:'os-direct-child',ipcPid,parentPid:parent.pid,parentStart:parent.start,binarySha256,receiptPath:entries[0].path};
        }
        await new Promise(yes=>setTimeout(yes,50));
      }while(performance.now()-started<5000);
      throw Error('PRODUCT_CAMOUFOX_MAIN_IDENTITY_UNOBSERVABLE');
    },
  };
}
