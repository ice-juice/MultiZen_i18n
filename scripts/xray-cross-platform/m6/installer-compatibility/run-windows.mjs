/** Real normal NSIS A -> B -> A -> B, then installed applications with one encrypted userData. */
import assert from 'node:assert/strict';
import {randomUUID,randomBytes,createHash} from 'node:crypto';
import {createServer as httpsServer} from 'node:https';
import {createServer as tcpServer,connect} from 'node:net';
import {readFile,writeFile,mkdir,realpath} from 'node:fs/promises';
import {join,resolve,dirname,relative,sep} from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {parseArgs,promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {inspectProcess,captureApplicationProcesses,captureProductCores,waitProductCoresStopped,waitApplicationProcessesStopped,
  terminateApplicationProcesses,hashFile,desktopRoot,projectRoot,inside} from '../../m4/product/support.mjs';
import {xrayAppPeer,ownedServer,within} from '../../../../apps/desktop/scripts/fixtures/xray-app-peers.mjs';
import {compatibilityRoot,readBoundInput,assertDistinctPackages,inspectWindowsPackage} from '../compatibility/inputs.mjs';
import {preservedState as stableState} from '../compatibility/disabled/runtime-contract.mjs';
import {here as installerRoot,context as installerContext,frozen,cleanEnvironment} from './support.mjs';
import {validateInstalledCycle} from './runtime-contract.mjs';

const {values}=parseArgs({strict:true,options:{preparation:{type:'string'},output:{type:'string'}}});
const context=await installerContext();await frozen();
assert.equal(resolve(values.preparation),join(installerRoot,'evidence/windows/preparation.json'));
const prepared=JSON.parse(await readFile(values.preparation,'utf8'));assert.deepEqual(prepared.context,context);
assert.equal(process.platform+'-'+process.arch,'win32-x64','This first T14 executor is native Windows x64 only');
assert.ok(values.preparation&&values.output,'Required: --preparation <prepared.json> --output <report.json>');
const runId=randomUUID(),run=join(installerRoot,'.runtime',runId),data=join(run,'userData'),output=resolve(values.output),session=join(run,'session.json');
assert.equal(output,join(installerRoot,'evidence/windows/runtime.json'));
await assert.rejects(readFile(output),{code:'ENOENT'});
const safe=cleanEnvironment();for(const key of Object.keys(process.env))if(!Object.hasOwn(safe,key))delete process.env[key];Object.assign(process.env,safe);
await mkdir(data,{recursive:true});await mkdir(dirname(output),{recursive:true});
const report={schemaVersion:1,kind:'M6_WINDOWS_INSTALLED_SEMVER_ROUNDTRIP',runId:context.GITHUB_RUN_ID,runAttempt:context.GITHUB_RUN_ATTEMPT,sourceCommit:context.GITHUB_SHA,executionId:runId,platformKey:'win32-x64',startedAt:new Date().toISOString(),result:'RUNNING',stages:[],installations:[],fixtureProcesses:[],cleanupErrors:[],
  scope:'Native Windows per-user manual NSIS 0.4.6 -> 0.4.7 -> 0.4.6 -> 0.4.7; no automatic update, other platform or release acceptance',
  boundaries:['Same new task-only userData across all four installed launches, never restored or edited as a database',
    'All fixture data and selections created by public IPC; no private handlers or replacement encryption',
    'No browser engines launched or copied; network.testSaved performs actual controlled VLESS/authenticated proxy requests',
    'Only explicit loopback fixtures and generated credentials are intended; no public-provider or packet-capture certification',
    'Two frozen genuine NSIS installers; original B bytes and protection must be restored before retention']};
const managed=[],secrets=[],fixtureRoles=[];let a,b,observer,expectedState,fixture,geoHits=0,stepNumber=0;
const execute=promisify(execFile),portable=path=>relative(projectRoot,path).split(sep).join('/');
let saveQueue=Promise.resolve();
async function checkpoint(){const text=JSON.stringify(report,null,2)+'\n';assert.ok(Buffer.byteLength(text)<=2*1024*1024);saveQueue=saveQueue.then(()=>writeFile(output,text));await saveQueue;}
async function controller(mode,args=[]){const result=await execute('python',['-B',join(installerRoot,'installation.py'),mode,'--session',session,'--execute-hosted-install',...args],{cwd:projectRoot,env:cleanEnvironment(),windowsHide:true,timeout:360000,maxBuffer:4*1024*1024});return JSON.parse(result.stdout);}
async function installStage(name,role,bound){const installed=await controller('install',['--stage',name,'--role',role]);report.installations.push(installed);await checkpoint();
 const executable=join(prepared.installedDirectory,'MultiZen.exe'),product=await inspectWindowsPackage(executable,run);assert.deepEqual(product.evidence,bound.input.package);
 return runStage(name,{...bound,product,input:{...bound.input,executable}},name==='A-create');}
const redact=message=>secrets.reduce((text,secret)=>text.replaceAll(secret,'[redacted]'),String(message));
async function step(record,name,timeout,operation) {
  record.phase=name;const event={name,startedAt:new Date().toISOString(),status:'RUNNING',timeoutMs:timeout};(record.steps??=[]).push(event);await checkpoint();
  console.log(`STAGE ${record.name??'prepare'} ${name}`);
  try{const value=await within(Promise.resolve().then(operation),timeout,'M6_STEP_TIMEOUT');event.status='DONE';return value;}
  catch(error){event.status='FAILED';event.error=redact(error.message);throw error;}
  finally{event.finishedAt=new Date().toISOString();await checkpoint();}
}
async function processDetails(pid) {
  assert.ok(Number.isInteger(pid)&&pid>1);
  const script=`[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; if (!$p) { exit 3 }; $p | Select-Object ProcessId,ParentProcessId,ExecutablePath | ConvertTo-Json -Compress`;
  return JSON.parse((await execute('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{timeout:5000,maxBuffer:8192,windowsHide:true})).stdout);
}
async function processChildren(pid) {
  assert.ok(Number.isInteger(pid)&&pid>1);
  const script=`[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); @(Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${pid}' | Select-Object ProcessId,ParentProcessId,ExecutablePath) | ConvertTo-Json -Compress`;
  const text=(await execute('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{timeout:5000,maxBuffer:32768,windowsHide:true})).stdout.trim();
  const rows=text?JSON.parse(text):[];return Array.isArray(rows)?rows:[rows];
}
async function pathMatches(path,wanted){if(!path)return false;try{return (await realpath(path)).toLowerCase()===(await realpath(wanted)).toLowerCase();}catch(error){if(error.code==='ENOENT')return false;throw error;}}
async function recoverLaunchActors(product) {
  const actors=[];
  for(const child of await processChildren(process.pid)) {
    if(await pathMatches(child.ExecutablePath,product.executable))actors.push(await rememberRole('product-main',child.ProcessId,product.executable,process.pid));
    else if(await pathMatches(child.ExecutablePath,process.env.ComSpec??join(process.env.WINDIR??'C:/Windows','System32/cmd.exe'))) {
      const matching=[];for(const main of await processChildren(child.ProcessId))if(await pathMatches(main.ExecutablePath,product.executable))matching.push(main);
      if(matching.length){actors.push(await rememberRole('launch-wrapper',child.ProcessId,child.ExecutablePath,process.pid));
        for(const main of matching)actors.push(await rememberRole('product-main',main.ProcessId,product.executable,child.ProcessId));}
    }
  }
  return actors;
}
async function rememberRole(kind,pid,path,parentPid) {
  const [identity,details]=await Promise.all([inspectProcess(observer,pid),processDetails(pid)]);
  assert.ok(identity.start&&['different','same-running'].includes(identity.status),'Unobservable '+kind);
  assert.equal((await realpath(details.ExecutablePath)).toLowerCase(),(await realpath(path)).toLowerCase());
  if(parentPid!==undefined)assert.equal(details.ParentProcessId,parentPid);
  return {kind,pid,start:identity.start,parentPid:details.ParentProcessId,executable:portable(await realpath(path))};
}
async function witness() {
  const roles=await Promise.all(fixtureRoles.map(async role=>({...role,observation:await inspectProcess(observer,role.pid,role.start)})));
  assert.ok(roles.every(role=>role.observation.status==='same-running'),'Independent fixture peer was killed');
  const socket=connect({host:'127.0.0.1',port:fixture.sentinel.port}),payload=randomBytes(1024);
  try {
    await within(new Promise((yes,no)=>{let got=Buffer.alloc(0);socket.once('error',no);socket.once('connect',()=>socket.write(payload));
      socket.on('data',bytes=>{got=Buffer.concat([got,bytes]);if(got.length>=payload.length){try{assert.deepEqual(got,payload);yes();}catch(error){no(error);}}});}),3000,'M6_SENTINEL_TIMEOUT');
  }finally{socket.destroy();}
  return {roles,sentinel:{ownerPid:process.pid,port:fixture.sentinel.port,payloadBytes:1024}};
}
async function runStage(name,bound,create) {
  const record={name,packageRole:bound.input.role,package:bound.input.package,inputSha256:bound.inputSha256,
    result:'RUNNING',pageErrors:[],teardownPageErrors:[],cleanupErrors:[],requests:[]};report.stages.push(record);
  let app,page,actors=[],roles=[],cores=[],unresponsive=false,shuttingDown=false;
  const product=bound.product;
  async function ipc(label,fn,arg,timeout=25000) {
    try{return await step(record,'ipc-'+label,timeout,()=>page.evaluate(fn,arg));}
    catch(error){if(error.errorCode==='M6_STEP_TIMEOUT')unresponsive=true;throw error;}
  }
  async function readState(){return await ipc('state',async()=>({nodes:await window.multizen.xray.nodes(),instances:await window.multizen.xray.list(),
    proxies:await window.multizen.network.list(),profiles:await window.multizen.profiles.list(),settings:await window.multizen.settings.get()}));}
  async function capture(state) {
    const current=await captureProductCores(observer,state.instances);cores.push(...current);
    const main=actors.find(role=>role.kind==='product-main');assert.ok(main);
    for(const core of current) {
      const details=await processDetails(core.pid),host=await rememberRole('host',details.ParentProcessId,product.assets.hostPath,main.pid);
      const actualCore=await rememberRole('core',core.pid,product.assets.corePath,host.pid);
      assert.equal(actualCore.start,core.start);roles.push(host,{...actualCore,port:core.port,generation:core.generation});
    }
    record.runtimeRoles=roles;
  }
  async function captureBeforeForcedClose() {
    for(const main of actors.filter(role=>role.kind==='product-main')) {
      if((await inspectProcess(observer,main.pid,main.start)).status!=='same-running')continue;
      for(const child of await processChildren(main.pid)) {
        if(await pathMatches(child.ExecutablePath,product.assets.corePath))roles.push(await rememberRole('configuration-core',child.ProcessId,product.assets.corePath,main.pid));
        else if(await pathMatches(child.ExecutablePath,product.assets.hostPath)) {
          const host=await rememberRole('host',child.ProcessId,product.assets.hostPath,main.pid);roles.push(host);
          for(const core of await processChildren(host.pid))if(await pathMatches(core.ExecutablePath,product.assets.corePath))roles.push(await rememberRole('core',core.ProcessId,product.assets.corePath,host.pid));
        }
      }
    }
    record.runtimeRoles=roles;
  }
  try {
    assert.deepEqual((await inspectWindowsPackage(product.executable,run)).evidence,bound.input.package,'Package changed before launch');
    const {_electron}=await import(pathToFileURL(join(desktopRoot,'node_modules/playwright-core/index.mjs')));
    const env=Object.fromEntries(['PATH','ComSpec','PATHEXT','USERNAME','USERDOMAIN','USERPROFILE','APPDATA','LOCALAPPDATA','SystemRoot','WINDIR','TEMP','TMP',
      'ProgramFiles','ProgramFiles(x86)','CommonProgramFiles','SystemDrive'].filter(key=>process.env[key]).map(key=>[key,process.env[key]]));
    Object.assign(env,{MULTIZEN_USER_DATA_DIR:data,MULTIZEN_NO_TELEMETRY:'1',MULTIZEN_SKIP_ENGINE_BOOTSTRAP:'1',NODE_EXTRA_CA_CERTS:fixture.caPath});
    app=await step(record,'launch',65000,()=>_electron.launch({executablePath:product.executable,args:[],cwd:desktopRoot,env,timeout:60000}));
    actors=await captureApplicationProcesses(app,{...product,runtime:{assets:observer}});record.applicationActors=actors;await checkpoint();
    await app.context().route(/^https?:/,route=>route.abort());page=await step(record,'first-window',20000,()=>app.firstWindow());page.setDefaultTimeout(20000);
    page.on('pageerror',error=>{const message=redact(error.message);if(shuttingDown&&/^Error invoking remote method '[^']+': Error: Application is shutting down$/.test(message))record.teardownPageErrors.push(message);else record.pageErrors.push(message);});
    await step(record,'ready',25000,()=>page.waitForFunction(()=>!!window.multizen?.xray&&!!window.multizen?.network));
    const paths=await step(record,'isolation',10000,()=>app.evaluate(({app})=>({packaged:app.isPackaged,userData:app.getPath('userData'),sessionData:app.getPath('sessionData'),
      executable:process.execPath,version:app.getVersion(),electron:process.versions.electron,modules:process.versions.modules,profile:process.env.USERPROFILE})));
    record.account=await controller('account');assert.deepEqual(record.account,report.admission.account);
    const main=actors.find(row=>row.kind==='product-main');assert.ok(main);
    const sidScript=`[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${main.pid}'; if(!$p){exit 3}; $s=Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid; if($s.ReturnValue -ne 0){exit 4}; $s.Sid`;
    const sid=(await execute('powershell.exe',['-NoProfile','-NonInteractive','-Command',sidScript],{timeout:10000,maxBuffer:8192,windowsHide:true})).stdout.trim();
    assert.match(sid,/^S-1-[0-9-]+$/);record.applicationSidSha256=createHash('sha256').update(sid).digest('hex');assert.equal(record.applicationSidSha256,record.account.sidSha256);
    assert.equal(createHash('sha256').update((await realpath(paths.profile)).toLowerCase()).digest('hex'),record.account.profileSha256);
    record.storageAvailable=await step(record,'safeStorage-availability',10000,()=>app.evaluate(({safeStorage})=>safeStorage.isEncryptionAvailable()));assert.equal(record.storageAvailable,true);
    assert.equal(paths.packaged,true);assert.equal(await realpath(paths.userData),await realpath(data));assert.equal(await realpath(paths.sessionData),await realpath(data));
    assert.equal((await realpath(paths.executable)).toLowerCase(),product.executable.toLowerCase());assert.equal(paths.version,bound.input.package.version);
    assert.equal(paths.electron,'33.4.11');assert.equal(paths.modules,'130');
    record.isolation={userDataVerified:true,sessionDataVerified:true,applicationExecutable:portable(product.executable),userData:portable(data),userProfilesReused:false};record.runtime={electron:paths.electron,modules:paths.modules};
    record.preflight=await ipc('preflight',()=>window.multizen.xray.preflight());assert.equal(record.preflight.integrity,true);assert.equal(record.preflight.storage,true);
    record.capabilities=await ipc('capabilities',()=>typeof window.multizen.xray.capabilities==='function'?window.multizen.xray.capabilities():null);
    if(create) {
      assert.deepEqual((await readState()).instances,[]);
      const created=await ipc('create-controlled-fixture',async input=>{
        const node=await window.multizen.xray.saveNode({...await window.multizen.xray.parse(input.uri),name:'M6 preserved encrypted node'});
        const enabled=await window.multizen.xray.create('M6 enabled intent',node.id),disabled=await window.multizen.xray.create('M6 disabled intent',node.id);
        await window.multizen.xray.action(enabled.id,'enable');
        const proxy=await window.multizen.network.create({name:'M6 authenticated exit',type:'socks5',host:'127.0.0.1',port:input.exitPort,username:input.username,password:input.password});
        const routes=[['xray',{version:1,mode:'xray',instanceId:enabled.id}],['chain',{version:1,mode:'chain',upstream:{source:'xray',instanceId:enabled.id},exitProxyId:proxy.id}],
          ['app',{version:1,mode:'app'}],['ordinary',{version:1,mode:'profile',proxyId:proxy.id}]];
        const profiles=[];for(const [kind,network]of routes){const profile=await window.multizen.profiles.create({name:'M6 '+kind,engine:'cloakbrowser',startUrl:'about:blank',network});profiles.push({kind,id:profile.id});}
        await window.multizen.settings.update({appProxyMode:'xray',appXrayInstanceId:enabled.id});
        return {nodeId:node.id,enabledId:enabled.id,disabledId:disabled.id,proxyId:proxy.id,profiles};
      },{uri:fixture.uri,exitPort:fixture.exit.port,username:fixture.username,password:fixture.password},45000);
      fixture.ids=created;report.fixtureIds=created;
    }
    const state=await readState();assert.equal(state.instances.length,2);
    const enabled=state.instances.find(value=>value.id===fixture.ids.enabledId),disabled=state.instances.find(value=>value.id===fixture.ids.disabledId);
    assert.equal(enabled?.enabled,true);assert.equal(enabled?.status,'ready');assert.ok(enabled.generation&&enabled.pid>1&&enabled.port>0);
    assert.equal(disabled?.enabled,false);assert.equal(disabled?.status,'stopped');assert.ok(!disabled.pid&&!disabled.port);
    await capture(state);
    const stable=stableState(state),serialized=JSON.stringify(state);assert.ok(secrets.every(secret=>!serialized.includes(secret)),'Credential leaked through public readback');
    if(create)expectedState=stable;else assert.deepEqual(stable,expectedState,'Saved node, enable intent or route changed across packages');
    record.savedState=stable;record.generation=enabled.generation;
    if(report.stages.length>1)assert.notEqual(record.generation,report.stages.at(-2).generation,'Cold launch reused a runtime generation');
    record.independentBefore=await witness();
    for(const profile of fixture.ids.profiles) {
      const before={geo:geoHits,front:fixture.front.attempts.length,exit:fixture.exit.attempts.length};
      const result=await ipc('credential-request-'+profile.kind,id=>window.multizen.network.testSaved(id),profile.id,20000);
      assert.equal(result.geo.ip,'192.0.2.44');assert.equal(result.stale,false);
      assert.ok(geoHits>before.geo,'Controlled HTTPS endpoint was not reached');
      const throughXray=profile.kind!=='ordinary',throughExit=['chain','ordinary'].includes(profile.kind);
      assert.equal(fixture.front.attempts.length>before.front,throughXray,'Saved Xray route did not traverse its controlled peer');
      assert.equal(fixture.exit.attempts.length>before.exit,throughExit,'Saved exit credential route changed');
      record.requests.push({kind:profile.kind,profileId:profile.id,geoIp:result.geo.ip,controlledGeoHits:geoHits-before.geo,
        xrayPeerRequests:fixture.front.attempts.length-before.front,authenticatedExitRequests:fixture.exit.attempts.length-before.exit});
    }
    assert.deepEqual(stableState(await readState()),expectedState);assert.deepEqual(record.pageErrors,[]);
    record.credentialReadbackAbsent=true;record.result='PASS_APPLICATION_STAGE';
  }catch(error){record.result='FAIL';record.error=redact(error.message);record.errorCode=error.errorCode??error.code??null;record.failurePhase=record.phase;}
  finally {
    shuttingDown=true;
    if(!app&&!actors.length)try{actors=await recoverLaunchActors(product);record.applicationActors=actors;}catch(error){record.cleanupErrors.push(redact(error.message));}
    if(app) {
      if(!unresponsive&&page&&!page.isClosed())try{const current=await ipc('cleanup-states',()=>window.multizen.xray.list(),undefined,4000);cores.push(...await captureProductCores(observer,current));}catch(error){record.cleanupErrors.push(redact(error.message));unresponsive=true;}
      try {
        if(unresponsive){await captureBeforeForcedClose();record.applicationCleanup={...await terminateApplicationProcesses(observer,actors),forced:true};}
        else {await within(app.close(),15000,'M6_APPLICATION_CLOSE_TIMEOUT');record.applicationCleanup=await waitApplicationProcessesStopped(observer,actors);}
      }catch(error){record.cleanupErrors.push(redact(error.message));try{await captureBeforeForcedClose();}catch(failure){record.cleanupErrors.push(redact(failure.message));}
        try{record.applicationCleanup={...await terminateApplicationProcesses(observer,actors),forced:true};}catch(failure){record.cleanupErrors.push(redact(failure.message));}}
    }else if(actors.length) {
      try{await captureBeforeForcedClose();}catch(error){record.cleanupErrors.push(redact(error.message));}
      try{record.applicationCleanup={...await terminateApplicationProcesses(observer,actors),forced:true};}catch(error){record.cleanupErrors.push(redact(error.message));}
    }else record.applicationCleanup={confirmed:null,scope:'Launch did not return a main identity and scoped child observation found none; no identity or cleanup success invented'};
    try{record.runtimeCleanup=await waitProductCoresStopped(observer,[...roles,...cores]);}catch(error){record.cleanupErrors.push(redact(error.message));}
    try{record.independentAfter=await witness();}catch(error){record.cleanupErrors.push(redact(error.message));}
    try{record.packageUnchanged=assert.deepEqual((await inspectWindowsPackage(product.executable,run)).evidence,bound.input.package)===undefined;}catch(error){record.cleanupErrors.push(redact(error.message));}
    try{record.databaseSha256AfterClose=await hashFile(join(data,'data/profiles.db'));
      assert.equal(record.applicationCleanup.confirmed,true);assert.notEqual(record.applicationCleanup.forced,true);assert.equal(record.runtimeCleanup.confirmed,true);
      const helper=join(compatibilityRoot,'posix/ciphertext-snapshot.py');assert.equal(await hashFile(helper),'10aed9ad857ed2e632bd9a385b74ca1b274923868539d516290dc04af4661025');
      const path=join(dirname(output),name+'-ciphertext.json');await execute('python',['-B',helper,'--database',join(data,'data/profiles.db'),'--ids',fixture.ids.nodeId,fixture.ids.proxyId,'--output',path],{env:cleanEnvironment(),windowsHide:true,timeout:30000,maxBuffer:32768});
      record.ciphertext=JSON.parse(await readFile(path,'utf8'));
    }catch(error){record.cleanupErrors.push(redact(error.message));}
    if(record.cleanupErrors.length||record.pageErrors.length||record.applicationCleanup?.confirmed!==true||record.runtimeCleanup?.confirmed!==true)record.result='FAIL';
    record.finishedAt=new Date().toISOString();await checkpoint();console.log(record.result+' '+name);
  }
  assert.equal(record.result,'PASS_APPLICATION_STAGE',name+' failed; no data reset or automatic retry');
}
try {
  await checkpoint();a=await readBoundInput(prepared.A.input.path,run);b=await readBoundInput(prepared.B.input.path,run);assertDistinctPackages(a.input,b.input);observer=b.product.assets;
  assert.ok(!inside(prepared.installedDirectory,observer.corePath)&&!inside(prepared.installedDirectory,observer.hostPath));
  assert.equal(a.input.package.version,'0.4.6');assert.equal(b.input.package.version,'0.4.7');report.preparationSha256=await hashFile(values.preparation);report.sourceSha256=(await frozen()).sourceSha256;report.installationSession=portable(session);
  report.inputs={baseline:a.input,candidate:b.input};report.sameVersionString=a.input.package.version===b.input.package.version;
  report.automaticUpdateExecuted=false;report.otherPlatformsAccepted=false;report.dataReusedWithoutReset=true;report.databaseEditedByHarness=false;
  const {build}=await import(pathToFileURL(join(desktopRoot,'node_modules/esbuild/lib/main.js'))),fixtureSource=join(desktopRoot,'tests/fixtures/networkServers.ts'),bundle=join(run,'network-servers.cjs');
  await build({entryPoints:[fixtureSource],outfile:bundle,bundle:true,platform:'node',format:'cjs',define:{'import.meta.url':JSON.stringify(pathToFileURL(fixtureSource).href)},logLevel:'warning'});
  const {proxyFixture}=(await import(pathToFileURL(bundle))).default;
  const key=await readFile(join(desktopRoot,'tests/fixtures/network-test-key.pem')),cert=await readFile(join(desktopRoot,'tests/fixtures/network-geo-cert.pem'));
  const geo=await ownedServer(httpsServer({key,cert},(_request,response)=>{geoHits++;response.setHeader('content-type','application/json');response.end(JSON.stringify({ip:'192.0.2.44',country_code:'US',country_name:'United States',timezone:'America/New_York',city:'M6 Fixture'}));}),managed);
  const username='m6-fixture',password=randomBytes(18).toString('hex');secrets.push(password);
  const exit=await proxyFixture('socks5',{auth:{username,password},route:request=>request.host==='ipapi.co'&&request.port===443?{host:'127.0.0.1',port:geo.port}:null});managed.push(exit);
  const front=await proxyFixture('http',{route:request=>request.host==='ipapi.co'&&request.port===443?{host:'127.0.0.1',port:geo.port}:
    request.host==='127.0.0.1'&&request.port===exit.port?{host:'127.0.0.1',port:exit.port}:null});managed.push(front);
  const peer=await xrayAppPeer({root:desktopRoot,corePath:observer.corePath,frontPort:front.port,key,
    cert:await readFile(join(desktopRoot,'tests/fixtures/network-test-cert.pem')),managed,records:report.fixtureProcesses});secrets.push(peer.uuid);
  for(const record of report.fixtureProcesses)fixtureRoles.push({...await rememberRole('independent-vless-peer',record.pid,observer.corePath,process.pid),port:Number(new URL(peer.uri).port)});
  const sentinel=await ownedServer(tcpServer(socket=>socket.pipe(socket)),managed),caPath=join(run,'fixture-ca.pem');await writeFile(caPath,await readFile(join(desktopRoot,'tests/fixtures/network-test-cert.pem')));
  fixture={uri:peer.uri,front,exit,sentinel,caPath,username,password};
  await writeFile(join(data,'settings.json'),JSON.stringify({uiLanguage:'zh-CN',startupInitialized:true,closeToTray:false,autoUpdate:false,engineAutoUpdate:false,usageReporting:false,mcpHttpEnabled:false,appProxyMode:'direct'}));
  report.admission=await controller('init',['--preparation',values.preparation,'--data',data]);await checkpoint();
  await installStage('A-create','A',a);await installStage('B-upgrade','B',b);await installStage('A-rollback','A',a);await installStage('B-restored','B',b);
  report.installationFinal=await controller('final');await frozen();report.result='PASS_WINDOWS_MANUAL_NSIS_SEMVER_ROUNDTRIP';
}catch(error){report.result='FAIL';report.error=redact(error.message);report.errorCode=error.errorCode??error.code??null;process.exitCode=1;}
finally {
  for(const item of [...managed].reverse())try{await item.close();}catch(error){report.cleanupErrors.push(redact(error.message));}
  try{if(observer)report.fixtureReclamation=await waitProductCoresStopped(observer,fixtureRoles);}catch(error){report.cleanupErrors.push(redact(error.message));}
  if(report.cleanupErrors.length){report.result='FAIL';process.exitCode=1;}
  if(report.result==='PASS_WINDOWS_MANUAL_NSIS_SEMVER_ROUNDTRIP')try{report.acceptance=validateInstalledCycle(report);}catch(error){report.result='FAIL';report.error=redact(error.message);process.exitCode=1;}
  report.finishedAt=new Date().toISOString();await checkpoint();
  console.log(JSON.stringify({result:report.result,stages:report.stages.map(stage=>({name:stage.name,result:stage.result})),output,cleanupErrors:report.cleanupErrors}));
}
