/** Actual Linux-only copy/launch/cleanup hooks. No production state is substituted. */
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { readFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { hashFile, projectRoot, inside } from '../../m4/product/support.mjs';

const base=dirname(fileURLToPath(import.meta.url)),execute=promisify(execFile),python='/usr/bin/python3';
const read=async path=>JSON.parse(await readFile(path,'utf8'));
function context() {
  assert.equal(process.platform,'linux');assert.equal(process.env.PRODUCT_PHASE,'m5');
  assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
  for(const name of ['XRAY_LINUX_RUNTIME_REPORT','XRAY_LINUX_PREFLIGHT','XRAY_LINUX_PRODUCT_CANDIDATE'])
    assert.ok(process.env[name]&&inside(join(projectRoot,'scripts/xray-cross-platform/evidence/m5'),resolve(process.env[name])));
}
async function runPython(file,args,output,timeout=45000) {
  await mkdir(dirname(output),{recursive:true});
  let error;
  try {await execute(python,[join(base,file),...args,'--output',output],{timeout,maxBuffer:32768,env:process.env});}
  catch(value){error=value;}
  const report=await read(output);
  if(error)throw Object.assign(Error(report.reasonCode??'LINUX_CHECKPOINT_COMMAND_FAILED'),{report});
  return report;
}
export function checkpointChannel(child) {
  const queue=[],waiters=[];let ended=false,failure;
  function fail(error) {
    failure??=error;queue.length=0;
    for(const value of waiters.splice(0)){clearTimeout(value.timer);value.reject(failure);}
    if(!child.stdin.writableEnded)child.stdin.end();
  }
  const lines=createInterface({input:child.stdout});
  lines.on('line',line=>{
    if(failure)return;
    try {
      assert.ok(Buffer.byteLength(line)<131072,'Linux checkpoint message too large');
      const value=JSON.parse(line),waiting=waiters.shift();
      if(waiting){clearTimeout(waiting.timer);waiting.resolve(value);}else{assert.ok(queue.length<32);queue.push(value);}
    }catch(error){fail(error);}
  });
  child.once('error',fail);lines.once('error',fail);child.stdin.on('error',fail);
  child.once('close',()=>{ended=true;for(const value of waiters.splice(0)){clearTimeout(value.timer);value.reject(Error('LINUX_CHECKPOINT_EXITED'));}});
  return {
    async next(timeout=45000){
      if(failure)throw failure;
      if(queue.length)return queue.shift();if(ended)throw Error('LINUX_CHECKPOINT_EXITED');
      return await new Promise((resolve,reject)=>{
        const value={resolve,reject,timer:setTimeout(()=>{const at=waiters.indexOf(value);if(at>=0)waiters.splice(at,1);reject(Error('LINUX_CHECKPOINT_TIMEOUT'));},timeout)};
        waiters.push(value);
      });
    },
    send(value){child.stdin.write(JSON.stringify(value)+'\n');},
  };
}
async function observation(record,engine,executable,checksum,directory,mode='main') {
  const output=join(directory,`${engine}-${mode}-${record.pid}-${randomUUID()}.json`);
  return await runPython('sandbox-observer.py',['--pid',String(record.pid),'--start',record.start,
    '--executable',executable,'--sha256',checksum,'--engine',engine,'--mode',mode],output,20000);
}

export async function prepareCopiedLinuxHelper(executable,directory) {
  context();return await runPython('copied-product-helper.py',['--executable',executable,
    '--candidate',process.env.XRAY_LINUX_PRODUCT_CANDIDATE,'--runtime-report',process.env.XRAY_LINUX_RUNTIME_REPORT],join(directory,'linux-copy-helper.json'));
}
export async function observeLinuxApplication(actors,candidate,directory) {
  context();const main=actors.find(value=>value.kind==='product-main');assert.ok(main);
  return await observation(main,'application',candidate.executable,candidate.evidence.executableSha256,directory);
}

export async function openLinuxEngineCheckpoint({data,engineSource,candidate,evidence,mountedSession}) {
  context();const directory=join(evidence,'linux-sandbox');await mkdir(directory,{recursive:true});
  const preflight=await read(process.env.XRAY_LINUX_PREFLIGHT),source=await read(join(engineSource,'engine-cache.json'));
  assert.equal(preflight.status,'PASS_LINUX_SANDBOX_PREFLIGHT');assert.equal(preflight.sourceCommit,process.env.GITHUB_SHA);
  assert.equal(preflight.platformKey,process.platform+'-'+process.arch);
  const proof={status:'RUNNING',strategy:preflight.engineStrategy,globalPolicyChanged:false,mains:[],applications:[],contentSamples:[],apparmor:null,
    preflightSha256:await hashFile(process.env.XRAY_LINUX_PREFLIGHT),
    uiRendererSandbox:'Existing application UI sandbox=false is retained; it is not accepted engine sandbox evidence',
    sourceSha256:Object.fromEntries(await Promise.all(['engine-checkpoint.mjs','sandbox-observer.py','sandbox-helpers.py','apparmor-checkpoint.py','apparmor-policy.py']
      .map(async name=>[name,await hashFile(join(base,name))])))};
  proof.helper=await runPython('sandbox-helpers.py',['--role','copied-chromium','--target',preflight.platformKey,
    '--engine-cache',engineSource,'--copied-user-data',data,'--preflight',process.env.XRAY_LINUX_PREFLIGHT,'--apply'],join(directory,'copied-helper.json'));
  assert.ok(['PASS_EXACT_HELPER_CONFIGURATION','VERIFIED_CHROMIUM_USERNS_INPUTS'].includes(proof.helper.status));
  assert.ok(['native-userns','scoped-apparmor'].includes(proof.strategy));
  let child,pipe,failed=false;const mains=new Map();
  if(mountedSession) {
    proof.mountedSession=mountedSession.evidence.receiptSha256;
    proof.coordinatedLease=await mountedSession.call('begin-suite',{data,engineSource});
  }else if(proof.strategy==='scoped-apparmor') {
    child=spawn(python,[join(base,'apparmor-checkpoint.py'),'--target',preflight.platformKey,'--engine-cache',engineSource,
      '--copied-user-data',data,'--preflight',process.env.XRAY_LINUX_PREFLIGHT,'--output',join(directory,'apparmor.json'),'--max-seconds','1800','--apply'],
      {env:process.env,stdio:['pipe','pipe','pipe']});
    let diagnostic='';child.stderr.on('data',bytes=>{diagnostic=(diagnostic+bytes.toString()).slice(-8192);});pipe=checkpointChannel(child);
    try {const ready=await pipe.next(90000);assert.equal(ready.event,'ready');assert.equal(ready.status,'ACTIVE_TASK_APPARMOR');}
    catch(error){child.stdin.end();throw Object.assign(error,{diagnostic});}
  }else assert.equal(proof.strategy,'native-userns');
  return {
    proof,
    async application(actors){try{
      const main=actors.find(value=>value.kind==='product-main');assert.ok(main);
      proof.applications.push(mountedSession?await mountedSession.call('observe-electron',{pid:main.pid,start:main.start}):await observeLinuxApplication(actors,candidate,directory));
    }catch(error){failed=true;throw error;}},
    async main(record){
      try {
        const engine=record.engine,input=source.provenance.engines[engine],executable=join(data,input.binaryRelative);
        if(mountedSession)await mountedSession.call('register-browser',{pid:record.pid,start:record.start,engine});
        const observed=await observation(record,engine,executable,input.binarySha256,directory);
        if(!proof.mains.some(row=>row.pid===observed.pid&&row.start===observed.start))proof.mains.push(observed);
        mains.set(record.profileId,{...record,executable,checksum:input.binarySha256});
        if(mountedSession&&proof.strategy==='scoped-apparmor'&&engine==='cloakbrowser')
          await mountedSession.call('observe-cloak',{pid:record.pid,start:record.start});
        if(pipe&&engine==='cloakbrowser'){pipe.send({op:'observe',pid:record.pid,start:record.start});const value=await pipe.next();assert.equal(value.event,'observed');}
      }catch(error){failed=true;throw error;}
    },
    async content(profileId){
      try {
        const record=mains.get(profileId);assert.ok(record,'Saved real browser main required for content observation');
        if(proof.contentSamples.some(row=>row.pid===record.pid&&row.start===record.start))return;
        proof.contentSamples.push(await observation(record,record.engine,record.executable,record.checksum,directory,'content'));
      }catch(error){failed=true;throw error;}
    },
    async close(){
      try {
        if(mountedSession) {
          proof.coordinatedCleanup=await mountedSession.call('end-suite');
          assert.equal(proof.coordinatedCleanup.confirmed,true);
        }else if(pipe){pipe.send({op:'release'});const value=await pipe.next(50000);assert.equal(value.event,'finished');
          proof.apparmor=await read(join(directory,'apparmor.json'));assert.equal(proof.apparmor.status,'PASS_TASK_APPARMOR_LIFECYCLE');assert.equal(proof.apparmor.cleanup.confirmed,true);}
        proof.status=failed?'FAIL':'PASS_LINUX_ENGINE_SANDBOX';return proof;
      }catch(error){proof.status='FAIL';throw error;}finally{child?.stdin.end();}
    },
  };
}
