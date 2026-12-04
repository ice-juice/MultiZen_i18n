/** Disposable packaged-product asset rejection tests. Never changes the source candidate. */
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { createServer, connect } from 'node:net';
import { cp, mkdir, readFile, writeFile, readdir, lstat, realpath, readlink, unlink, truncate, chmod, rename, symlink } from 'node:fs/promises';
import { basename, dirname, join, resolve, relative, sep } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { inspectProduct, inspectProcess, captureApplicationProcesses, captureProductCores, waitProductCoresStopped, captureLinuxElectronLaunch, assertLinuxElectronLaunch,
  waitApplicationProcessesStopped, terminateApplicationProcesses, inside, hashFile, projectRoot, desktopRoot, taskRoot } from './support.mjs';
import { ownedServer, within } from '../../../../apps/desktop/scripts/fixtures/xray-app-peers.mjs';

const here=dirname(fileURLToPath(import.meta.url)),execute=promisify(execFile);
export function negativePlan(platform=process.platform) {
  return [
    {name:'manifest-missing',expectedCode:'XRAY_ASSET_MISSING'},
    {name:'platform-mismatch',expectedCode:'XRAY_ARCH_MISMATCH'},
    {name:'manifest-hash-mismatch',expectedCode:'XRAY_INTEGRITY_FAILED'},
    {name:'core-truncated',expectedCode:'XRAY_ASSET_SIZE_INVALID'},
    ...(platform==='win32'?[]:[{name:'host-not-executable',expectedCode:'XRAY_EXEC_PERMISSION_DENIED'}]),
    {name:'resource-symlink-escape',expectedCode:'XRAY_ASSET_PATH_INVALID'},
  ];
}
export function uiErrorCode(message) {
  if(typeof message!=='string')return null;
  if(/^XRAY_[A-Z_]+$/.test(message))return message;
  const marker='MULTIZEN_UI_ERROR:',offset=message.indexOf(marker);
  if(offset<0)return null;
  try {const value=JSON.parse(message.slice(offset+marker.length));return typeof value.errorCode==='string'&&/^XRAY_[A-Z_]+$/.test(value.errorCode)?value.errorCode:null;}
  catch{return null;}
}
export function assertRuntimeRejection({expectedCode,preflight,create,fixture,enable,states,observedRuntimeRoles}) {
  assert.equal(preflight.ok,false,'Invalid package passed preflight');assert.equal(preflight.errorCode,expectedCode);
  if(fixture) {
    assert.equal(create,null,'A seeded case must not pretend to execute create');assert.equal(fixture.producerCase,'baseline');
    assert.equal(fixture.byteIdenticalCopy,true);assert.match(fixture.snapshotSha256,/^[a-f0-9]{64}$/);
    assert.ok(fixture.instanceId);assert.equal(enable?.ok,false,'Invalid package enabled the seeded instance');assert.equal(enable.errorCode,expectedCode);
  }else if(create.ok) {assert.ok(create.id);assert.equal(enable?.ok,false,'Invalid package enabled an instance');assert.equal(enable.errorCode,expectedCode);}
  else {assert.equal(create.errorCode,expectedCode);assert.equal(enable,null,'Enable must not run after rejected create');}
  assert.ok(Array.isArray(states));
  assert.ok(states.every(state=>!state.pid&&!state.port&&!state.enabled&&!state.generation&&['stopped','failed'].includes(state.status)),'Invalid package retained a running or enabled instance');
  if(fixture){assert.equal(states.length,1);assert.equal(states[0].id,fixture.instanceId);}
  else if(!create.ok)assert.equal(states.length,0,'Rejected create persisted an instance');
  assert.deepEqual(observedRuntimeRoles,[],'Invalid package left an owned core or host');
}
export function classifyPreIpcFailure(message,signature) {
  // A launch timeout or failed deep verification alone does not prove OS signature rejection.
  return signature&&/code signature (?:invalid|rejected)|namespace codesigning|cs_invalid_page|code signing blocked/i.test(String(message))
    ? 'SYSTEM_SIGNATURE_REJECTED' : 'PRE_IPC_LAUNCH_FAILED';
}
export async function guardedPath(ownedRoot,path) {
  const root=await realpath(ownedRoot),target=resolve(path);
  assert.ok(target!==root&&inside(root,target),'Mutation escaped owned copy');
  assert.ok(inside(root,await realpath(dirname(target))),'Mutation parent escaped owned copy');
  return target;
}
export async function auditPackageLinks(copyRoot) {
  const root=await realpath(copyRoot);let entries=0,symlinks=0;
  async function visit(directory) {
    for(const entry of await readdir(directory,{withFileTypes:true})) {
      const path=join(directory,entry.name);entries++;
      if(entry.isSymbolicLink()) {assert.ok(inside(root,await realpath(path)),'Copied package symlink points outside its owned copy');symlinks++;}
      else if(entry.isDirectory())await visit(path);
      else assert.ok(entry.isFile(),'Unsupported copied package entry');
    }
  }
  await visit(root);return {entries,symlinks,allTargetsInsideCopy:true};
}
export async function taskDataInventory(directory) {
  const root=await realpath(directory),files=[];
  async function visit(path) {
    for(const entry of (await readdir(path,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))) {
      const child=join(path,entry.name),name=relative(root,child).split(sep).join('/'),stat=await lstat(child);
      if(entry.isSymbolicLink()) {
        assert.ok(inside(root,await realpath(child)),'Fixture link escapes task-only data');
        files.push({path:name,type:'symlink',target:await readlink(child)});
      }else if(entry.isDirectory()){files.push({path:name,type:'directory'});await visit(child);}
      else {assert.ok(entry.isFile(),'Unsupported fixture data entry');files.push({path:name,type:'file',bytes:stat.size,sha256:await hashFile(child)});}
    }
  }
  await visit(root);return {files,sha256:createHash('sha256').update(JSON.stringify(files)).digest('hex')};
}
export async function copySealedTaskData(source,destination,expected) {
  assert.deepEqual(await taskDataInventory(source),expected,'Baseline task data changed before copy');
  assert.deepEqual(await readdir(destination),[],'Fixture destination must be a new empty directory');
  for(const entry of await readdir(source))await cp(join(source,entry),join(destination,entry),{recursive:true,force:false,errorOnExist:true,verbatimSymlinks:true});
  assert.deepEqual(await taskDataInventory(destination),expected,'Task data copy differs from baseline snapshot');
  assert.deepEqual(await taskDataInventory(source),expected,'Baseline task data changed during copy');
  return {snapshotSha256:expected.sha256,verifiedEntries:expected.files.length,byteIdenticalCopy:true};
}
export async function boundedStage({record,phase,timeoutMs,persist=async()=>{},onTimeout=()=>{}},operation) {
  const started=performance.now(),event={phase,startedAt:new Date().toISOString(),timeoutMs,status:'RUNNING'};
  record.phase=phase;(record.stages??=[]).push(event);await persist();
  try {
    const value=await within(Promise.resolve().then(operation),timeoutMs,'NEGATIVE_STAGE_TIMEOUT');
    event.status='DONE';return value;
  }catch(error){
    event.status='FAILED';event.errorCode=error.errorCode??error.code??null;event.message=error.message;
    if(error.errorCode==='NEGATIVE_STAGE_TIMEOUT'){record.timedOutPhase=phase;onTimeout();}
    throw error;
  }finally{event.elapsedMs=Math.round(performance.now()-started);event.finishedAt=new Date().toISOString();await persist();}
}
async function fileSnapshot(path) {
  try {
    const stat=await lstat(path);
    if(stat.isSymbolicLink())return {type:'symlink',target:await readlink(path),mode:stat.mode&0o7777};
    if(stat.isDirectory())return {type:'directory',mode:stat.mode&0o7777};
    assert.ok(stat.isFile(),'Unsupported resource type');
    return {type:'file',bytes:stat.size,mode:stat.mode&0o7777,sha256:await hashFile(path)};
  }catch(error){if(error.code==='ENOENT')return {type:'missing'};throw error;}
}
export async function mutateResource({name,ownedRoot,runtimeDirectory,coreFile,hostFile,platform=process.platform}) {
  const runtime=await guardedPath(ownedRoot,runtimeDirectory);
  assert.ok((await lstat(runtime)).isDirectory()&&!(await lstat(runtime)).isSymbolicLink());
  const manifest=await guardedPath(ownedRoot,join(runtime,'manifest.runtime.json'));
  const core=await guardedPath(ownedRoot,join(runtime,coreFile)),host=await guardedPath(ownedRoot,join(runtime,hostFile));
  const watched=[runtime,manifest,core,host],before=await Promise.all(watched.map(fileSnapshot));
  let extra;
  if(name==='manifest-missing') {
    // Current packaged schema2 resources intentionally do not include legacy manifests.
    assert.equal((await fileSnapshot(join(runtime,'manifest.json'))).type,'missing','Legacy fallback would change this test');
    assert.equal((await fileSnapshot(join(runtime,'host-integrity.json'))).type,'missing');
    await unlink(manifest);
  }else if(name==='platform-mismatch'||name==='manifest-hash-mismatch') {
    const value=JSON.parse(await readFile(manifest,'utf8'));
    if(name==='platform-mismatch')value.platformKey=value.platformKey==='win32-x64'?'linux-x64':'win32-x64';
    else value.core.sha256=(value.core.sha256==='0'.repeat(64)?'1':'0').repeat(64);
    await writeFile(manifest,JSON.stringify(value,null,2)+'\n');
  }else if(name==='core-truncated')await truncate(core,0);
  else if(name==='host-not-executable') {
    assert.notEqual(platform,'win32');await chmod(host,(before[3].mode&0o777)&~0o111);
  }else if(name==='resource-symlink-escape') {
    const escaped=await guardedPath(ownedRoot,join(dirname(runtime),'xray-negative-escaped'));
    assert.equal((await fileSnapshot(escaped)).type,'missing');
    await rename(runtime,escaped);
    await symlink(platform==='win32'?escaped:basename(escaped),runtime,platform==='win32'?'junction':'dir');
    assert.ok((await lstat(runtime)).isSymbolicLink());assert.equal(await realpath(runtime),await realpath(escaped));
    extra={declaredDirectory:relative(ownedRoot,runtime).split(sep).join('/'),escapedDirectory:relative(ownedRoot,escaped).split(sep).join('/'),
      targetRemainsInsideOwnedCopy:true,type:platform==='win32'?'junction':'symlink'};
  }else throw Error('Unknown resource mutation');
  return {name,changes:await Promise.all(watched.map(async(path,index)=>({path:relative(ownedRoot,path).split(sep).join('/'),before:before[index],after:await fileSnapshot(path)}))),extra};
}

export async function runPackageNegatives(values) {
  assert.ok(values.executable&&values.output,'Required: --executable <unpacked product> --output <json> [--cases name,...]');
  const plan=negativePlan(),selected=values.cases?values.cases.split(','):plan.map(value=>value.name);
  assert.ok(selected.length&&new Set(selected).size===selected.length&&selected.every(name=>plan.some(value=>value.name===name)),'Unknown/duplicate negative case');
  const runId=randomUUID(),run=join(taskRoot,'m4/product/.runtime/package-negatives',runId),output=resolve(values.output);
  await mkdir(run,{recursive:true});await mkdir(dirname(output),{recursive:true});
  const report={schemaVersion:2,runId,startedAt:new Date().toISOString(),platformKey:process.platform+'-'+process.arch,result:'RUNNING',cases:[],cleanupErrors:[],
    selectedCases:selected,fullMatrix:!values.cases,
    scope:'Real copied package public IPC asset rejection; modified copies are test artifacts, not release candidates',
    boundaries:['Every case has a fresh complete package copy and userData; source candidate is read-only',
      'Negative userData is a byte-identical copy of the closed task-only baseline public-IPC fixture; encrypted bytes are never edited',
      'No packaged asset override, private IPC or database mutation','Browser bootstrap is skipped; no browser engines copied or launched',
      'Mac outer-only ad-hoc resealing preserves changed resources and original inner bytes; deep verification may fail on deliberately damaged code',
      'Pre-IPC OS/signature rejection does not count as runtime classification pass','Runtime-role absence is independently sampled after each IPC; no claim of tracing every transient OS spawn']};
  const managed=[];let source,observer,sentinel,fixtureSnapshot;
  const harnessDeadline=performance.now()+810000;
  let writeQueue=Promise.resolve();
  async function checkpoint() {
    report.updatedAt=new Date().toISOString();const text=JSON.stringify(report,null,2)+'\n';
    writeQueue=writeQueue.then(async()=>{const temporary=output+'.partial';await writeFile(temporary,text);await rename(temporary,output);});
    await writeQueue;
  }
  async function harnessStage(phase,timeoutMs,operation) {
    console.log(`STAGE harness ${phase} START ${timeoutMs}ms`);
    try{return await boundedStage({record:report,phase,timeoutMs,persist:checkpoint},operation);}
    finally{console.log(`STAGE harness ${phase} ${report.stages.at(-1)?.status}`);}
  }
  const relativeRepo=path=>relative(projectRoot,path).split(sep).join('/');
  const canonical=async path=>{const value=await realpath(path);return process.platform==='win32'?value.toLowerCase():value;};
  async function command(label,file,args,timeout=30000) {
    try {const value=await execute(file,args,{timeout,maxBuffer:32768,windowsHide:true});return {label,file,args,passed:true,exitCode:0,stdout:value.stdout.trim(),stderr:value.stderr.trim()};}
    catch(error){return {label,file,args,passed:false,exitCode:Number.isInteger(error.code)?error.code:null,signal:error.signal??null,message:error.message,stdout:String(error.stdout??'').slice(-8192),stderr:String(error.stderr??'').slice(-8192)};}
  }
  async function details(pid) {
    assert.ok(Number.isInteger(pid)&&pid>1);
    if(process.platform!=='win32')return JSON.parse((await execute(observer,[String(pid)],{timeout:1500,maxBuffer:32768})).stdout);
    const script=`[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; if (!$p) { exit 3 }; $c=@(Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${pid}' | Select-Object ProcessId,ParentProcessId,ExecutablePath); @{pid=[int]$p.ProcessId;ppid=[int]$p.ParentProcessId;executable=$p.ExecutablePath;children=$c} | ConvertTo-Json -Depth 4 -Compress`;
    return JSON.parse((await execute('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{timeout:5000,maxBuffer:32768,windowsHide:true})).stdout);
  }
  async function childDetails(parent) {
    const value=await details(parent);
    if(process.platform==='win32')return value.children.map(item=>({pid:item.ProcessId,ppid:item.ParentProcessId,executable:item.ExecutablePath}));
    return (await Promise.all(value.children.map(async pid=>{try{return await details(pid);}catch(error){if([3,4].includes(error.code))return null;throw error;}}))).filter(Boolean);
  }
  async function failedLaunchCleanup(executable) {
    const found=[],wanted=await canonical(executable),direct=await childDetails(process.pid);
    assert.ok(direct.length<=64,'Unexpected task child count during failed launch cleanup');
    async function matching(child) {
      if(!child.executable)return false;
      try{return await canonical(child.executable)===wanted;}catch(error){if(error.code==='ENOENT')return false;throw error;}
    }
    async function remember(kind,child) {
      const identity=await inspectProcess(source.runtime.assets,child.pid);
      if(identity.start&&['same-running','different'].includes(identity.status))found.push({kind,pid:child.pid,start:identity.start});
    }
    for(const child of direct) {
      if(await matching(child))await remember('product-main',child);
      else {
        let children;
        try{children=await childDetails(child.pid);}catch(error){if([3,4].includes(error.code))continue;throw error;}
        assert.ok(children.length<=64,'Unexpected launcher child count');
        const mains=[];for(const item of children)if(await matching(item))mains.push(item);
        if(mains.length){await remember('launch-wrapper',child);for(const main of mains)await remember('product-main',main);}
      }
    }
    return found.length?{scope:'Exact copied executable in task runner direct children and immediate grandchildren',
      observedActors:found,...await terminateApplicationProcesses(source.runtime.assets,found)}:
      {confirmed:null,noOwnedMainObserved:true,scope:'Scoped task-runner child scan after Playwright startup failure; cannot independently prove absence of an already reparented process'};
  }
  async function sentinelProbe() {
    const socket=connect({host:'127.0.0.1',port:sentinel.port}),expected=randomBytes(1024);
    try{return await within(new Promise((yes,no)=>{let got=Buffer.alloc(0);socket.once('error',no);socket.once('connect',()=>socket.write(expected));
      socket.on('data',chunk=>{got=Buffer.concat([got,chunk]);if(got.length>=expected.length){try{assert.deepEqual(got,expected);yes({port:sentinel.port,bytes:got.length,ownerPid:process.pid});}catch(error){no(error);}}});}),3000,'NEGATIVE_SENTINEL_TIMEOUT');}
    finally{socket.destroy();}
  }
  async function oneCase(definition) {
    const baseline=definition.name==='baseline',caseRoot=join(run,definition.name),productParent=join(caseRoot,'product'),data=join(caseRoot,'userData');
    await mkdir(productParent,{recursive:true});await mkdir(data,{recursive:true});
    const sourceRoot=source.bundle??dirname(source.executable),copyRoot=join(productParent,basename(sourceRoot));
    assert.ok(!inside(sourceRoot,copyRoot)&&!inside(copyRoot,sourceRoot));
    const record={name:definition.name,result:'RUNNING',expectedCode:definition.expectedCode??null,pageErrors:[],teardownPageErrors:[],runtimeObservations:[],cleanupErrors:[],stages:[]};report.cases.push(record);
    let app,page,actors=[],cores=[],shuttingDown=false,caseCandidate,ipcReached=false,launchAttempted=false,ipcUnresponsive=false,runtimeSnapshot;
    async function stage(name,timeout,operation,ipc=false) {
      const budget=shuttingDown?timeout:Math.min(timeout,Math.max(1,Math.floor(harnessDeadline-performance.now())));
      console.log(`STAGE ${definition.name} ${name} START ${budget}ms`);
      try{return await boundedStage({record,phase:name,timeoutMs:budget,persist:checkpoint,onTimeout:()=>{if(ipc)ipcUnresponsive=true;}},operation);}
      finally{console.log(`STAGE ${definition.name} ${name} ${record.stages.at(-1)?.status}`);}
    }
    const evaluate=(name,fn,arg,timeout=20000)=>stage(name,timeout,()=>page.evaluate(fn,arg),true);
    const signedCommand=(label,file,args,timeout=30000)=>stage('signature-'+label,timeout+2000,()=>command(label,file,args,timeout));
    try {
      await stage('copy-package',90000,()=>cp(sourceRoot,copyRoot,{recursive:true,force:false,errorOnExist:true,verbatimSymlinks:true}));
      record.copyLinkAudit=await stage('audit-copy-links',30000,()=>auditPackageLinks(copyRoot));
      const copyExecutable=join(copyRoot,relative(sourceRoot,source.executable));
      const cleanCopy=await stage('inspect-clean-copy',30000,()=>inspectProduct(copyExecutable,caseRoot));
      assert.deepEqual(cleanCopy.evidence,source.evidence,'Fresh copy differs from source candidate');
      if(process.platform==='linux'&&process.env.PRODUCT_PHASE==='m5') {
        const {prepareCopiedLinuxHelper}=await import('../../m5/linux/engine-checkpoint.mjs');
        record.linuxHelper=await stage('configure-linux-copy-helper',45000,()=>prepareCopiedLinuxHelper(copyExecutable,caseRoot));
      }
      const runtime=cleanCopy.runtime.directory,manifest=JSON.parse(await readFile(join(runtime,'manifest.runtime.json'),'utf8'));
      record.copy={root:relativeRepo(copyRoot),executable:relativeRepo(copyExecutable),before:cleanCopy.evidence};
      caseCandidate={...cleanCopy,runtime:source.runtime}; // Read-only OS inspections use the original verified host, never the damaged one.
      if(process.platform==='darwin') {
        record.signature={modifiedCopyNotReleaseCandidate:!baseline,commands:[]};
        const before=await signedCommand('copied-original-deep','/usr/bin/codesign',['--verify','--deep','--strict',copyRoot]);record.signature.commands.push(before);assert.equal(before.passed,true);
        for(const [role,file]of[['core',manifest.core.file],['host',manifest.host.file]]) {
          const inner=await signedCommand('copied-original-inner-'+role,'/usr/bin/codesign',['--verify','--strict',join(runtime,file)]);
          record.signature.commands.push(inner);assert.equal(inner.passed,true);
        }
      }
      if(!baseline)record.mutation=await stage('mutate-resource',20000,()=>mutateResource({name:definition.name,ownedRoot:copyRoot,runtimeDirectory:runtime,coreFile:manifest.core.file,hostFile:manifest.host.file}));
      if(process.platform==='darwin'&&!baseline) {
        record.signature.commands.push(await signedCommand('after-mutation-original-seal','/usr/bin/codesign',['--verify','--deep','--strict',copyRoot]));
        for(const [role,file]of[['core',manifest.core.file],['host',manifest.host.file]])
          record.signature.commands.push(await signedCommand('mutated-inner-'+role,'/usr/bin/codesign',['--verify','--strict',join(runtime,file)]));
        const reseal=await signedCommand('outer-only-reseal','/usr/bin/codesign',['--force','--sign','-','--preserve-metadata=identifier,entitlements,requirements,flags,runtime','--timestamp=none',copyRoot],60000);
        record.signature.commands.push(reseal);
        if(!reseal.passed){record.result='COPY_RESIGN_FAILED';throw Error('Test copy outer resealing failed before IPC');}
        record.signature.commands.push(await signedCommand('resealed-outer','/usr/bin/codesign',['--verify','--strict',copyRoot]));
        record.signature.commands.push(await signedCommand('resealed-deep','/usr/bin/codesign',['--verify','--deep','--strict',copyRoot]));
      }
      record.copy.after=await stage('inspect-mutated-copy',30000,async()=>({executable:await fileSnapshot(copyExecutable),appAsar:await fileSnapshot(join(cleanCopy.resources,'app.asar')),
        runtimeDirectory:await fileSnapshot(runtime),manifest:await fileSnapshot(join(runtime,'manifest.runtime.json')),
        core:await fileSnapshot(join(runtime,manifest.core.file)),host:await fileSnapshot(join(runtime,manifest.host.file))}));
      assert.equal(record.copy.after.appAsar.sha256,source.evidence.appAsarSha256,'Test altered product JavaScript');
      assert.equal(record.copy.after.host.sha256,source.evidence.hostSha256,'Outer resealing unexpectedly changed the Xray host bytes');
      if(definition.name!=='core-truncated')assert.equal(record.copy.after.core.sha256,source.evidence.coreSha256,'Test unexpectedly changed core bytes');
      if(baseline)await writeFile(join(data,'settings.json'),JSON.stringify({uiLanguage:'zh-CN',closeToTray:false,startupInitialized:true,autoUpdate:false,engineAutoUpdate:false,usageReporting:false,mcpHttpEnabled:false,appProxyMode:'direct'}));
      else {
        assert.ok(fixtureSnapshot?.closedApplicationConfirmed&&fixtureSnapshot.disabledAfterPublicIpc);
        record.fixture={...await stage('seed-closed-task-data',30000,()=>copySealedTaskData(fixtureSnapshot.directory,data,fixtureSnapshot.inventory)),
          producerCase:'baseline',producer:'real public IPC saveNode/create/enable/disable',nodeId:fixtureSnapshot.nodeId,instanceId:fixtureSnapshot.instanceId,
          originalDataUnchanged:true,userProfilesReused:false,encryptedBytesRewritten:false};
      }
      record.sentinelBefore=await stage('sentinel-before',5000,sentinelProbe);
      const {_electron}=await import(pathToFileURL(join(desktopRoot,'node_modules/playwright-core/index.mjs')));
      const env={...process.env,MULTIZEN_USER_DATA_DIR:data,MULTIZEN_NO_TELEMETRY:'1',MULTIZEN_SKIP_ENGINE_BOOTSTRAP:'1'};
      delete env.ELECTRON_RUN_AS_NODE;delete env.ELECTRON_RENDERER_URL;
      for(const key of Object.keys(env))if(key.startsWith('MULTIZEN_XRAY_'))delete env[key];
      launchAttempted=true;
      await stage('launch',65000,async()=>app=await _electron.launch({executablePath:copyExecutable,args:[],cwd:desktopRoot,env,timeout:60000,
        ...(process.platform==='linux'?{chromiumSandbox:true}:{})}),true);
      await stage('capture-application-identities',10000,async()=>{
        actors=await captureApplicationProcesses(app,caseCandidate);record.applicationActors=actors;return actors;
      });await checkpoint();
      if(process.platform==='linux') {
        record.linuxLaunch=await captureLinuxElectronLaunch(app,actors);await checkpoint();
        assertLinuxElectronLaunch(record.linuxLaunch);
      }
      if(process.platform==='linux'&&process.env.PRODUCT_PHASE==='m5') {
        const {observeLinuxApplication}=await import('../../m5/linux/engine-checkpoint.mjs');
        record.linuxMain=await stage('observe-linux-main',20000,()=>observeLinuxApplication(actors,caseCandidate,caseRoot));
      }
      await stage('renderer-network-policy',5000,()=>app.context().route(/^https?:/,route=>route.abort()));
      page=await stage('first-window',25000,()=>app.firstWindow(),true);page.setDefaultTimeout(20000);
      page.on('pageerror',error=>{
        if(shuttingDown&&/^Error invoking remote method '[^']+': Error: Application is shutting down$/.test(error.message))record.teardownPageErrors.push(error.message);
        else record.pageErrors.push(error.message);
      });
      await stage('renderer-ready',25000,()=>page.waitForFunction(()=>!!window.multizen?.xray),true);ipcReached=true;
      const paths=await stage('application-isolation',10000,()=>app.evaluate(({app})=>({userData:app.getPath('userData'),sessionData:app.getPath('sessionData'),packaged:app.isPackaged,executable:process.execPath})),true);
      assert.equal(paths.packaged,true);assert.equal(await canonical(paths.executable),await canonical(copyExecutable));
      assert.equal(await realpath(paths.userData),await realpath(data));assert.equal(await realpath(paths.sessionData),await realpath(data));
      record.isolation={userDataVerified:true,sessionDataVerified:true,userProfilesReused:false,applicationExecutable:relativeRepo(await realpath(paths.executable))};
      const parent=actors.find(role=>role.kind==='product-main');
      runtimeSnapshot=async function(phase) {
        assert.equal((await inspectProcess(source.runtime.assets,parent.pid,parent.start)).status,'same-running');
        const found=[],expected=new Set([manifest.core.file.toLowerCase(),manifest.host.file.toLowerCase()]);
        for(const child of await childDetails(parent.pid))if(child.executable&&expected.has(basename(child.executable).toLowerCase())) {
          const identity=await inspectProcess(source.runtime.assets,child.pid);
          if(identity.start&&['same-running','different'].includes(identity.status)) {
            found.push({kind:'runtime-child',pid:child.pid,start:identity.start,ppid:child.ppid,executable:child.executable});
            for(const grandchild of await childDetails(child.pid))if(grandchild.executable&&expected.has(basename(grandchild.executable).toLowerCase())) {
              const observed=await inspectProcess(source.runtime.assets,grandchild.pid);
              if(observed.start)found.push({kind:'runtime-descendant',pid:grandchild.pid,start:observed.start,ppid:grandchild.ppid,executable:grandchild.executable});
            }
          }
        }
        assert.equal((await inspectProcess(source.runtime.assets,parent.pid,parent.start)).status,'same-running');
        record.runtimeObservations.push({phase,roles:found});return found;
      }
      async function invoke(method,input) {
        const result=await evaluate('ipc-'+method+(input?.action?'-'+input.action:''),async({method,input})=>{try {
          const xray=window.multizen.xray;
          const value=method==='preflight'?await xray.preflight():method==='create'?await xray.create(input.name,input.nodeId):await xray.action(input.id,input.action);
          return {ok:true,value};
        }catch(error){return {ok:false,message:error.message};}},{method,input},method==='action'?40000:20000);
        return result.ok?result:{ok:false,errorCode:uiErrorCode(result.message),message:result.message};
      }
      record.initialStates=await evaluate('ipc-initial-states',()=>window.multizen.xray.list());
      if(baseline)assert.deepEqual(record.initialStates,[]);
      else {assert.equal(record.initialStates.length,1);assert.equal(record.initialStates[0].id,fixtureSnapshot.instanceId);assert.equal(record.initialStates[0].proxyId,fixtureSnapshot.nodeId);
        assert.equal(record.initialStates[0].enabled,false);assert.equal(record.initialStates[0].status,'stopped');assert.ok(!record.initialStates[0].pid&&!record.initialStates[0].port&&!record.initialStates[0].generation);}
      assert.deepEqual(await stage('os-before-preflight',8000,()=>runtimeSnapshot('before-preflight')),[]);
      record.preflight=await invoke('preflight');assert.deepEqual(await stage('os-after-preflight',8000,()=>runtimeSnapshot('after-preflight')),[]);
      let instanceId;
      if(baseline) {
        const uri=`vless://${randomUUID()}@127.0.0.1:9?type=tcp&security=tls&sni=negative.invalid#Owned%20negative%20fixture`;
        const node=await evaluate('ipc-save-fixture-node',async uri=>window.multizen.xray.saveNode({...await window.multizen.xray.parse(uri),name:'Owned negative fixture'}),uri);
        record.fixtureNodeId=node.id;const created=await invoke('create',{name:'Owned negative instance',nodeId:node.id});
        record.create=created.ok?{ok:true,id:created.value.id,executed:true}:created;
        instanceId=created.ok?created.value.id:null;
      } else {
        instanceId=fixtureSnapshot.instanceId;record.create=null;
      }
      record.enable=instanceId?await invoke('action',{id:instanceId,action:'enable'}):null;
      record.states=await evaluate('ipc-final-states',()=>window.multizen.xray.list());
      const observed=await stage('os-after-enable',8000,()=>runtimeSnapshot('after-enable-or-create-rejection'));
      if(baseline) {
        assert.equal(record.preflight.ok,true);assert.equal(record.preflight.value.integrity,true);assert.equal(record.create.ok,true);assert.equal(record.enable.ok,true);
        assert.equal(record.states.length,1);assert.equal(record.states[0].status,'ready');assert.ok(record.states[0].pid>1&&record.states[0].port>0);assert.ok(observed.length>=2);
        cores=await captureProductCores(source.runtime.assets,record.states);
        record.disable=await invoke('action',{id:instanceId,action:'disable'});assert.equal(record.disable.ok,true);
        record.disabledStates=await evaluate('ipc-disabled-fixture-state',()=>window.multizen.xray.list());
        assert.equal(record.disabledStates.length,1);assert.equal(record.disabledStates[0].enabled,false);assert.equal(record.disabledStates[0].status,'stopped');
        assert.deepEqual(await stage('os-after-baseline-disable',8000,()=>runtimeSnapshot('after-baseline-disable')),[]);record.productCleanup=await waitProductCoresStopped(source.runtime.assets,cores);
        record.result='PASS_BASELINE';
      } else {
        assertRuntimeRejection({expectedCode:definition.expectedCode,preflight:record.preflight,create:record.create,fixture:record.fixture,enable:record.enable,states:record.states,observedRuntimeRoles:observed});
        record.result='PASS_RUNTIME_REJECTION';
      }
      record.sentinelAfterIpc=await stage('sentinel-after-ipc',5000,sentinelProbe);assert.deepEqual(record.pageErrors,[]);
    }catch(error) {
      if(record.result!=='COPY_RESIGN_FAILED')record.result=ipcReached?'FAIL_RUNTIME':launchAttempted?classifyPreIpcFailure(error.message,record.signature):'FIXTURE_PREPARATION_FAILED';
      record.error=error.message;record.failurePhase=record.phase;await checkpoint();
    }finally {
      shuttingDown=true;
      if(app) {
        if(!actors.length)try{actors=await stage('cleanup-capture-application',10000,()=>captureApplicationProcesses(app,caseCandidate));record.applicationActors=actors;}catch(error){record.cleanupErrors.push(error.message);}
        if(!ipcUnresponsive)try {
          if(page&&!page.isClosed())cores=[...cores,...await captureProductCores(source.runtime.assets,await evaluate('cleanup-ipc-states',()=>window.multizen.xray.list(),undefined,4000))];
        }catch(error){record.cleanupErrors.push(error.message);ipcUnresponsive=true;}
        if(ipcUnresponsive) {
          if(runtimeSnapshot)try{await stage('cleanup-os-runtime-identities',8000,()=>runtimeSnapshot('before-forced-cleanup'));}catch(error){record.cleanupErrors.push(error.message);}
          try {
            assert.ok(actors.some(value=>value.kind==='product-main'),'No saved application main identity for forced cleanup');
            record.applicationCleanup={...await stage('cleanup-force-owned-application',10000,()=>terminateApplicationProcesses(source.runtime.assets,actors)),forced:true,reason:'IPC_OR_APPLICATION_TIMEOUT'};
          }catch(error){record.cleanupErrors.push(error.message);}
          try{await within(app.close(),1500,'NEGATIVE_TRANSPORT_CLOSE_TIMEOUT');}catch{/* Saved OS identities, not IPC completion, determine forced cleanup. */}
        }else try {
          await stage('cleanup-close-application',15000,()=>app.close(),true);
          record.applicationCleanup=await stage('cleanup-confirm-application',7000,()=>waitApplicationProcessesStopped(source.runtime.assets,actors));
        }catch(error){record.cleanupErrors.push(error.message);try{record.applicationCleanup={...await stage('cleanup-force-owned-application',10000,()=>terminateApplicationProcesses(source.runtime.assets,actors)),forced:true};}catch(failure){record.cleanupErrors.push(failure.message);}}
      }else if(launchAttempted&&caseCandidate) {
        try{record.applicationCleanup=await failedLaunchCleanup(caseCandidate.executable);}catch(error){record.cleanupErrors.push(error.message);}
      }
      if(source)try{record.productCleanup=await stage('cleanup-confirm-runtime',7000,()=>waitProductCoresStopped(source.runtime.assets,[...cores,...record.runtimeObservations.flatMap(value=>value.roles)]));}catch(error){record.cleanupErrors.push(error.message);}
      try{record.sentinelAfterCleanup=await stage('sentinel-after-cleanup',5000,sentinelProbe);}catch(error){record.cleanupErrors.push(error.message);}
      if(record.cleanupErrors.length||record.pageErrors.length)record.result='FAIL_CLEANUP_OR_PAGE_ERROR';
      if(baseline&&record.result==='PASS_BASELINE')try {
        assert.equal(record.applicationCleanup?.confirmed,true);assert.equal(record.productCleanup?.confirmed,true);assert.equal(record.disabledStates[0].enabled,false);
        const inventory=await stage('seal-closed-baseline-data',20000,()=>taskDataInventory(data));
        fixtureSnapshot={directory:data,inventory,nodeId:record.fixtureNodeId,instanceId:record.create.id,closedApplicationConfirmed:true,disabledAfterPublicIpc:true};
        report.fixtureSnapshot={sourceCase:'baseline',sourceData:relativeRepo(data),producer:'real public IPC saveNode/create/enable/disable',nodeId:fixtureSnapshot.nodeId,
          instanceId:fixtureSnapshot.instanceId,closedApplicationConfirmed:true,disabledAfterPublicIpc:true,inventory,userProfilesReused:false,encryptedBytesRewritten:false};
      }catch(error){record.cleanupErrors.push(error.message);record.result='FAIL_FIXTURE_SEAL';}
      record.ipcReached=ipcReached;record.ipcUnresponsive=ipcUnresponsive;record.finishedAt=new Date().toISOString();
      await writeFile(join(caseRoot,'case-report.json'),JSON.stringify(record,null,2)+'\n');
      await checkpoint();
      console.log(record.result+' '+definition.name);
    }
    return record;
  }
  try {
    await checkpoint();
    source=await harnessStage('inspect-source-candidate',30000,()=>inspectProduct(values.executable,run));report.candidate=source.evidence;report.sourceExecutable=relativeRepo(source.executable);
    report.sourceSha256={packageNegatives:await hashFile(fileURLToPath(import.meta.url)),productHarnessSupport:await hashFile(join(here,'support.mjs')),processObserver:await hashFile(join(here,'process-observer.c'))};
    if(process.platform==='darwin') {report.sourceSignatureBefore=await command('source-deep-before','/usr/bin/codesign',['--verify','--deep','--strict',source.bundle]);assert.equal(report.sourceSignatureBefore.passed,true);}
    if(process.platform!=='win32') {
      observer=join(run,'process-observer');const flags=['-std=c11','-O2','-Wall','-Wextra','-Werror'];
      const version=await execute('cc',['--version'],{timeout:5000,maxBuffer:8192});await execute('cc',[...flags,join(here,'process-observer.c'),'-o',observer],{timeout:30000,maxBuffer:8192});
      report.nativeObserver={compiler:'cc',compilerVersion:version.stdout.trim(),flags,sha256:await hashFile(observer)};
    }
    sentinel=await ownedServer(createServer(socket=>socket.pipe(socket)),managed);
    const baseline=await oneCase({name:'baseline'});assert.equal(baseline.result,'PASS_BASELINE','Clean copied package baseline failed');
    for(const name of selected){if(performance.now()>harnessDeadline-30000)throw Error('NEGATIVE_HARNESS_BUDGET_EXHAUSTED');const result=await oneCase(plan.find(value=>value.name===name));if(result.cleanupErrors.length)throw Error('Owned cleanup failed; remaining cases not started');}
    report.result=report.cases.every(value=>['PASS_BASELINE','PASS_RUNTIME_REJECTION'].includes(value.result))?'PASS_PACKAGE_RUNTIME_NEGATIVES':'INCOMPLETE_OR_FAILED';
  }catch(error){report.result='FAIL';report.error=error.message;}
  finally {
    for(const item of managed.reverse())try{await item.close();}catch(error){report.cleanupErrors.push(error.message);}
    if(source)try {
      const after=await harnessStage('verify-source-unchanged',30000,()=>inspectProduct(source.executable,run));assert.deepEqual(after.evidence,source.evidence,'Source candidate changed');report.sourceCandidateUnchanged=true;
      if(process.platform==='darwin'){report.sourceSignatureAfter=await command('source-deep-after','/usr/bin/codesign',['--verify','--deep','--strict',source.bundle]);assert.equal(report.sourceSignatureAfter.passed,true);}
    }catch(error){report.cleanupErrors.push(error.message);}
    if(fixtureSnapshot)try{assert.deepEqual(await harnessStage('verify-fixture-source-unchanged',20000,()=>taskDataInventory(fixtureSnapshot.directory)),fixtureSnapshot.inventory);report.fixtureSnapshot.originalDataUnchanged=true;}catch(error){report.cleanupErrors.push(error.message);}
    if(report.cleanupErrors.length)report.result='FAIL';report.finishedAt=new Date().toISOString();await checkpoint();
  }
  return report;
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const {values}=parseArgs({strict:true,options:{executable:{type:'string'},output:{type:'string'},cases:{type:'string'}}});
  const report=await runPackageNegatives(values);console.log(JSON.stringify({result:report.result,cases:report.cases.map(value=>({name:value.name,result:value.result})),output:resolve(values.output),cleanupErrors:report.cleanupErrors}));
  if(report.result!=='PASS_PACKAGE_RUNTIME_NEGATIVES')process.exitCode=1;
}
