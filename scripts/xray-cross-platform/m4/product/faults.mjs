/** Ready-phase fault acceptance against a real unpacked product. No browser caches. */
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { readFile, writeFile, mkdir, realpath } from 'node:fs/promises';
import { dirname, join, resolve, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { parseArgs, promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { inspectProduct, inspectProcess, captureApplicationProcesses, terminateApplicationProcesses, captureLinuxElectronLaunch, assertLinuxElectronLaunch,
  desktopRoot, projectRoot, taskRoot, hashFile } from './support.mjs';
import { xrayAppPeer, startOwnedCorePeer, allocateFixturePort, ownedServer, within } from '../../../../apps/desktop/scripts/fixtures/xray-app-peers.mjs';

const ownDirectory=dirname(fileURLToPath(import.meta.url));
const {values}=parseArgs({strict:true,options:{executable:{type:'string'},output:{type:'string'},cases:{type:'string'}}});
if(!values.executable||!values.output)throw Error('Required: --executable <unpacked product> --output <json> [--cases core-crash,host-kill,app-kill-restore,normal-close]');
const available=['core-crash','host-kill',...(process.platform==='darwin'?['guardian-kill']:[]),'app-kill-restore','normal-close'];
const cases=values.cases?values.cases.split(','):available;
assert.ok(cases.length&&new Set(cases).size===cases.length&&cases.every(item=>available.includes(item)),'Invalid fault case');
const runId=randomUUID(),run=join(taskRoot,'m4/product/.runtime/faults',runId),data=join(run,'userData'),output=resolve(values.output);
await mkdir(data,{recursive:true});await mkdir(dirname(output),{recursive:true});
const report={schemaVersion:1,runId,startedAt:new Date().toISOString(),platformKey:process.platform+'-'+process.arch,
  scope:'Real unpacked product, public renderer IPC, ready-phase faults and supervised process identities; no browser launch or installation',
  result:'RUNNING',cases:[],fixtureProcesses:[],pageErrors:[],expectedTeardownPageErrors:[],cleanupErrors:[],
  boundaries:['No browser engine copying or downloading','Only exact saved owned PIDs are signalled after start, parent and executable revalidation',
    'Prepared/config-send windows are covered by M2, not this product harness','External means foreign to product process tree, owned by this test runner']};
const managed=[],allRoles=[],heldSockets=new Set(),applications=[],ownedPorts=new Set();
let candidate,app,page,appRoles=[],observer,openTunnel,proxyFixture,echoPort,sentinelPort,sentinelCore,peerRoles=[],victimId,healthyId;
let phase='prepare',logs='';
const pause=ms=>new Promise(yes=>setTimeout(yes,ms));
const fail=code=>Object.assign(Error(code),{errorCode:code});
const execute=promisify(execFile);
async function bundle(source,name) {
  const {build}=await import(pathToFileURL(join(desktopRoot,'node_modules/esbuild/lib/main.js')));
  const outfile=join(run,name+'.cjs');
  await build({entryPoints:[source],outfile,bundle:true,platform:'node',format:'cjs',logLevel:'warning',
    define:{'import.meta.url':JSON.stringify(pathToFileURL(source).href)}});
  return (await import(pathToFileURL(outfile))).default;
}
async function processDetails(pid) {
  assert.ok(Number.isInteger(pid)&&pid>1);
  if(process.platform!=='win32')return JSON.parse((await execute(observer,[String(pid)],{timeout:1500,maxBuffer:16384})).stdout);
  const script=`[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; if (!$p) { exit 3 }; $c=@(Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${pid}' | ForEach-Object { [int]$_.ProcessId }); @{pid=[int]$p.ProcessId;ppid=[int]$p.ParentProcessId;executable=$p.ExecutablePath;children=$c} | ConvertTo-Json -Compress`;
  return JSON.parse((await execute('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{timeout:5000,maxBuffer:16384,windowsHide:true})).stdout);
}
async function canonical(path) {const resolved=await realpath(path);return process.platform==='win32'?resolved.toLowerCase():resolved;}
async function captureRole(kind,pid,expectedPath,expectedParent) {
  const [identity,details]=await Promise.all([inspectProcess(candidate.runtime.assets,pid),processDetails(pid)]);
  assert.ok(identity.start&&['different','same-running'].includes(identity.status),'Role identity unavailable: '+kind);
  assert.equal(details.pid,pid);assert.equal(await canonical(details.executable),await canonical(expectedPath),kind+' executable');
  if(expectedParent!==undefined)assert.equal(details.ppid,expectedParent,kind+' parent');
  const role={kind,pid,start:identity.start,ppid:details.ppid,executable:details.executable,children:details.children};
  allRoles.push(role);return role;
}
async function validateRole(role) {
  const [identity,details]=await Promise.all([inspectProcess(candidate.runtime.assets,role.pid,role.start),processDetails(role.pid)]);
  assert.equal(identity.status,'same-running',role.kind+' start changed');
  assert.equal(details.ppid,role.ppid,role.kind+' parent changed');
  assert.equal(await canonical(details.executable),await canonical(role.executable),role.kind+' path changed');
}
async function topology(state) {
  assert.equal(state.status,'ready');assert.ok(state.pid>1&&state.port>0&&state.generation);
  ownedPorts.add(state.port);
  const coreDetails=await processDetails(state.pid),main=appRoles.find(value=>value.kind==='product-main');
  const host=await captureRole('host',coreDetails.ppid,candidate.runtime.assets.hostPath,main.pid);
  const core=await captureRole('core',state.pid,candidate.runtime.assets.corePath,host.pid);
  const roles=[host,core];
  if(process.platform==='darwin') {
    const children=(await processDetails(host.pid)).children.filter(pid=>pid!==core.pid);
    assert.equal(children.length,1,'Mac guardian must be unique sibling of core');
    roles.push(await captureRole('guardian',children[0],candidate.runtime.assets.hostPath,host.pid));
  }
  return {id:state.id,enabled:state.enabled,status:state.status,generation:state.generation,port:state.port,roles};
}
async function bindable(port) {
  return await new Promise(yes=>{const server=createServer();server.once('error',()=>yes(false));
    server.listen({host:'127.0.0.1',port,exclusive:true},()=>server.close(error=>yes(!error)));});
}
async function reclaim(roles,ports,started) {
  let observation;
  do {
    observation={roles:await Promise.all(roles.map(async role=>({...role,observation:await inspectProcess(candidate.runtime.assets,role.pid,role.start)}))),
      ports:await Promise.all(ports.map(async port=>({port,bindable:await bindable(port)})))};
    const elapsedMs=Math.round(performance.now()-started);
    if(elapsedMs<=5000&&observation.roles.every(role=>['missing','same-stopped','different'].includes(role.observation.status))&&observation.ports.every(port=>port.bindable))
      return {confirmed:true,elapsedMs,...observation};
    if(elapsedMs>=5000)throw Object.assign(fail('PRODUCT_FAULT_RECLAMATION_TIMEOUT'),{observation,elapsedMs});
    await pause(20);
  }while(true);
}
async function api(fn,arg){return await page.evaluate(fn,arg);}
async function states(){return await api(()=>window.multizen.xray.list());}
async function waitState(id,status) {
  const deadline=performance.now()+35000;let state;
  do {state=(await states()).find(value=>value.id===id);if(state?.status===status)return state;await pause(50);}while(performance.now()<deadline);
  throw Object.assign(fail('PRODUCT_FAULT_STATE_TIMEOUT'),{state});
}
function endpoint(state){return {type:candidate.runtime.assets.entryProtocol,host:'127.0.0.1',port:state.port};}
async function payload(socket) {
  const expected=randomBytes(16384);
  return await within(new Promise((yes,no)=>{
    let count=0;const chunks=[];
    const cleanup=()=>{socket.off('data',receive);socket.off('error',error);socket.off('close',closed);};
    const error=value=>{cleanup();no(value);};const closed=()=>error(fail('PRODUCT_FAULT_PAYLOAD_EARLY_CLOSE'));
    const receive=chunk=>{chunks.push(chunk);count+=chunk.length;if(count>=expected.length){cleanup();
      if(count!==expected.length||!Buffer.concat(chunks).equals(expected))no(fail('PRODUCT_FAULT_PAYLOAD_MISMATCH'));
      else yes({bytes:count,sha256:createHash('sha256').update(expected).digest('hex')});}};
    socket.on('data',receive);socket.once('error',error);socket.once('close',closed);socket.resume();socket.write(expected);
  }),5000,'PRODUCT_FAULT_PAYLOAD_TIMEOUT');
}
async function tunnel(hops,target={host:'fault-target.invalid',port:echoPort}) {
  const socket=await openTunnel(hops,target,{timeoutMs:5000});heldSockets.add(socket);socket.on('error',()=>{});socket.once('close',()=>heldSockets.delete(socket));
  return socket;
}
async function probe(hops,target) {const socket=await tunnel(hops,target);try{return await payload(socket);}finally{socket.destroy();}}
async function independentAlive() {
  const observations=await Promise.all(peerRoles.map(async role=>({...role,observation:await inspectProcess(candidate.runtime.assets,role.pid,role.start)})));
  assert.ok(observations.every(role=>role.observation.status==='same-running'),'Independent test peer was terminated');
  return {roles:observations,sentinel:await probe([],{host:'127.0.0.1',port:sentinelPort}),
    directCore:await probe([{type:'socks5',host:'127.0.0.1',port:sentinelCore.port}],{host:'127.0.0.1',port:echoPort})};
}
async function launch() {
  const {_electron}=await import(pathToFileURL(join(desktopRoot,'node_modules/playwright-core/index.mjs')));
  const env={...process.env,MULTIZEN_USER_DATA_DIR:data,MULTIZEN_NO_TELEMETRY:'1',MULTIZEN_SKIP_ENGINE_BOOTSTRAP:'1'};
  delete env.ELECTRON_RUN_AS_NODE;delete env.ELECTRON_RENDERER_URL;
  app=await _electron.launch({executablePath:candidate.executable,args:[],cwd:desktopRoot,env,timeout:60000,
    ...(process.platform==='linux'?{chromiumSandbox:true}:{})});
  app.process().stdout?.on('data',chunk=>{logs=(logs+chunk).slice(-65536);});app.process().stderr?.on('data',chunk=>{logs=(logs+chunk).slice(-65536);});
  const captured=await captureApplicationProcesses(app,candidate);
  // Save all owned actors before any observation/assertion can fail.
  appRoles=captured.map(actor=>({...actor}));allRoles.push(...appRoles);
  const launched={roles:appRoles};applications.push(launched);
  if(process.platform==='linux') {
    launched.linuxLaunch=await captureLinuxElectronLaunch(app,appRoles);
    assertLinuxElectronLaunch(launched.linuxLaunch);
  }
  for(const actor of captured) {
    const details=await processDetails(actor.pid),identity=await inspectProcess(candidate.runtime.assets,actor.pid,actor.start);
    assert.equal(identity.status,'same-running');
    if(actor.kind==='product-main')assert.equal(await canonical(details.executable),await canonical(candidate.executable));
    Object.assign(appRoles.find(role=>role.pid===actor.pid),{ppid:details.ppid,executable:details.executable,children:details.children});
  }
  await app.context().route(/^https?:/,route=>route.abort());page=await app.firstWindow();page.setDefaultTimeout(20000);
  page.on('pageerror',error=>{
    const value={phase,at:new Date().toISOString(),message:error.message};
    if(['normal-close','final-cleanup'].includes(phase)&&/^Error invoking remote method '[^']+': Error: Application is shutting down$/.test(error.message))report.expectedTeardownPageErrors.push(value);
    else report.pageErrors.push(value);
  });
  await page.waitForFunction(()=>!!window.multizen?.xray);
  const paths=await app.evaluate(({app})=>({userData:app.getPath('userData'),sessionData:app.getPath('sessionData'),packaged:app.isPackaged,executable:process.execPath}));
  assert.equal(paths.packaged,true);assert.equal(await realpath(paths.userData),await realpath(data));assert.equal(await realpath(paths.sessionData),await realpath(data));
  assert.equal(await realpath(paths.executable),candidate.executable);
  report.applicationExecutable=relative(projectRoot,candidate.executable).split(sep).join('/');
  report.isolation={userDataVerified:true,sessionDataVerified:true,userProfilesReused:false,engineBootstrapSkipped:true};
}
async function liveFault(name) {
  const before=await states(),victim=await topology(before.find(value=>value.id===victimId)),healthy=await topology(before.find(value=>value.id===healthyId));
  const record={name,phase:'ready',result:'RUNNING',victim,healthy};report.cases.push(record);
  const socket=await tunnel([endpoint(victim)]);record.activePayload=await payload(socket);
  let closedAt=null;socket.once('close',()=>{closedAt=performance.now();});
  record.foreignBefore=await independentAlive();
  for(const role of [...appRoles,...victim.roles,...healthy.roles])await validateRole(role);
  const target=name==='app-kill-restore'?appRoles.find(value=>value.kind==='product-main'):victim.roles.find(value=>value.kind===({'core-crash':'core','host-kill':'host','guardian-kill':'guardian'}[name]));
  assert.ok(target);await validateRole(target);
  assert.equal(closedAt,null,'Active route closed before the injected fault');assert.equal(socket.destroyed,false);
  const started=performance.now();record.faultAt=new Date().toISOString();record.signal={kind:target.kind,pid:target.pid,start:target.start,signal:'SIGKILL'};
  process.kill(target.pid,'SIGKILL');
  const deadRoles=name==='app-kill-restore'?[...appRoles,...victim.roles,...healthy.roles]:victim.roles;
  record.reclamation=await reclaim(deadRoles,name==='app-kill-restore'?[victim.port,healthy.port]:[victim.port],started);
  while(closedAt===null&&performance.now()-started<5000)await pause(10);
  assert.ok(closedAt!==null&&closedAt>=started&&closedAt-started<=5000,'Active route not closed within same fault deadline');
  record.activeTunnelClosedMs=Math.round(closedAt-started);
  record.foreignAfter=await independentAlive();
  if(name==='app-kill-restore') {
    applications.at(-1).cleanup=record.reclamation;app=undefined;page=undefined;appRoles=[];
    await launch();const restoredVictim=await waitState(victimId,'ready'),restoredHealthy=await waitState(healthyId,'ready');
    assert.equal(restoredVictim.enabled,true);assert.equal(restoredHealthy.enabled,true);
    assert.notEqual(restoredVictim.generation,victim.generation);assert.notEqual(restoredHealthy.generation,healthy.generation);
    record.restored={victim:await topology(restoredVictim),healthy:await topology(restoredHealthy),
      victimPayload:await probe([endpoint(restoredVictim)]),healthyPayload:await probe([endpoint(restoredHealthy)])};
  } else {
    const failed=await waitState(victimId,'failed');assert.equal(failed.errorCode,'XRAY_CRASHED');assert.equal(failed.enabled,true);
    record.failed={status:failed.status,enabled:failed.enabled,errorCode:failed.errorCode,generation:failed.generation??null};
    const stillHealthy=(await states()).find(value=>value.id===healthyId);
    assert.equal(stillHealthy.status,'ready');assert.equal(stillHealthy.generation,healthy.generation);assert.equal(stillHealthy.port,healthy.port);
    for(const role of healthy.roles)await validateRole(role);
    record.healthyAfter={generation:stillHealthy.generation,port:stillHealthy.port,payload:await probe([endpoint(stillHealthy)])};
    await api(id=>window.multizen.xray.action(id,'restart'),victimId);
    const recovered=await waitState(victimId,'ready');assert.notEqual(recovered.generation,victim.generation);
    record.recovered={...await topology(recovered),payload:await probe([endpoint(recovered)]),action:'restart'};
  }
  assert.deepEqual(report.pageErrors,[]);record.result='PASS';console.log('PASS '+name);
}
async function normalClose() {
  const running=await states(),topologies=[];for(const state of running)if(state.status==='ready')topologies.push(await topology(state));
  const record={name:'normal-close',phase:'ready',result:'RUNNING',topologies};report.cases.push(record);
  const started=performance.now();await within(app.close(),10000,'PRODUCT_NORMAL_CLOSE_TIMEOUT');app=undefined;page=undefined;
  record.reclamation=await reclaim([...appRoles,...topologies.flatMap(value=>value.roles)],topologies.map(value=>value.port),started);
  applications.at(-1).cleanup=record.reclamation;appRoles=[];record.foreignAfter=await independentAlive();
  assert.deepEqual(report.pageErrors,[]);record.result='PASS';console.log('PASS normal-close');
}
try {
  candidate=await inspectProduct(values.executable,run);report.candidate=candidate.evidence;
  const sourceFiles={faultHarness:join(ownDirectory,'faults.mjs'),processObserver:join(ownDirectory,'process-observer.c'),
    productHarnessSupport:join(ownDirectory,'support.mjs'),appPeers:join(desktopRoot,'scripts/fixtures/xray-app-peers.mjs'),
    openTunnel:join(desktopRoot,'src/main/network/openTunnel.ts'),networkServers:join(desktopRoot,'tests/fixtures/networkServers.ts')};
  report.sourceSha256=Object.fromEntries(await Promise.all(Object.entries(sourceFiles).map(async([name,path])=>[name,await hashFile(path)])));
  if(process.platform!=='win32') {
    observer=join(run,'process-observer');const flags=['-std=c11','-O2','-Wall','-Wextra','-Werror'];
    const version=await execute('cc',['--version'],{timeout:5000,maxBuffer:8192});
    await execute('cc',[...flags,join(ownDirectory,'process-observer.c'),'-o',observer],{timeout:30000,maxBuffer:8192});
    report.nativeObserver={compiler:'cc',compilerVersion:version.stdout.trim(),flags,sha256:await hashFile(observer)};
  }
  ({openTunnel}=await bundle(join(desktopRoot,'src/main/network/openTunnel.ts'),'tunnel'));
  ({proxyFixture}=await bundle(join(desktopRoot,'tests/fixtures/networkServers.ts'),'servers'));
  echoPort=(await ownedServer(createServer(socket=>socket.pipe(socket)),managed)).port;
  sentinelPort=(await ownedServer(createServer(socket=>socket.pipe(socket)),managed)).port;
  const front=await proxyFixture('http',{route:request=>request.host==='fault-target.invalid'&&request.port===echoPort?{host:'127.0.0.1',port:echoPort}:null});managed.push(front);
  const peer=await xrayAppPeer({root:desktopRoot,corePath:candidate.runtime.assets.corePath,frontPort:front.port,
    key:await readFile(join(desktopRoot,'tests/fixtures/network-test-key.pem')),cert:await readFile(join(desktopRoot,'tests/fixtures/network-test-cert.pem')),managed,records:report.fixtureProcesses});
  const directPort=await allocateFixturePort();
  sentinelCore=await startOwnedCorePeer({corePath:candidate.runtime.assets.corePath,port:directPort,managed,records:report.fixtureProcesses,
    config:{log:{loglevel:'none'},inbounds:[{listen:'127.0.0.1',port:directPort,protocol:'socks',settings:{auth:'noauth',udp:false}}],outbounds:[{protocol:'freedom'}]}});
  for(const fixture of report.fixtureProcesses)peerRoles.push(await captureRole('foreign-test-peer',fixture.pid,candidate.runtime.assets.corePath,process.pid));
  report.foreignSentinel={ownerPid:process.pid,port:sentinelPort,scope:'Foreign to product, task-owned TCP echo server'};
  await writeFile(join(data,'settings.json'),JSON.stringify({uiLanguage:'zh-CN',closeToTray:false,startupInitialized:true,autoUpdate:false,engineAutoUpdate:false,usageReporting:false,mcpHttpEnabled:false,appProxyMode:'direct'}));
  phase='launch';await launch();
  const ids=await api(async uri=>{
    const parsed=await window.multizen.xray.parse(uri);
    const node=await window.multizen.xray.saveNode({...parsed,name:'Owned fault peer'});
    const victim=await window.multizen.xray.create('Fault victim',node.id);
    // Two instances of the same node are intentionally deduplicated by the
    // product unless explicitly independent; the witness must be independent.
    const healthy=(await window.multizen.xray.createConfigured({...parsed,name:'Healthy witness'},true)).instance;
    await window.multizen.xray.action(victim.id,'enable');await window.multizen.xray.action(healthy.id,'enable');return {victim:victim.id,healthy:healthy.id};
  },peer.uri);victimId=ids.victim;healthyId=ids.healthy;
  for(const name of cases){phase=name;if(name==='normal-close')await normalClose();else {if(!app)await launch();await liveFault(name);}}
  report.result='PASS';
} catch(error) {
  report.result='FAIL';report.error={phase,message:error.message,errorCode:error.errorCode??null,observation:error.observation??null,elapsedMs:error.elapsedMs??null};
  if(report.cases.at(-1)?.result==='RUNNING')report.cases.at(-1).result='FAIL';console.error('FAIL '+phase+': '+error.message);process.exitCode=1;
} finally {
  phase='final-cleanup';for(const socket of heldSockets)socket.destroy();
  if(app&&page&&!page.isClosed())try {
    for(const state of await states())if(state.status==='ready')await topology(state);
  }catch(error){report.cleanupErrors.push(error.message);}
  if(app)try {
    await within(app.close(),10000,'PRODUCT_FINAL_CLOSE_TIMEOUT');app=undefined;
  }catch(error){report.cleanupErrors.push(error.message);try{await terminateApplicationProcesses(candidate.runtime.assets,appRoles);}catch(failure){report.cleanupErrors.push(failure.message);}}
  if(candidate)try {
    const productRoles=allRoles.filter(role=>role.kind!=='foreign-test-peer');
    report.finalReclamation=await reclaim(productRoles,[...ownedPorts],performance.now());
  }catch(error){report.cleanupErrors.push(error.message);report.finalReclamation={confirmed:false,observation:error.observation};}
  for(const item of [...managed].reverse())try{await item.close();}catch(error){report.cleanupErrors.push(error.message);}
  report.applications=applications;report.finishedAt=new Date().toISOString();
  if(report.cleanupErrors.length||report.pageErrors.length){report.result='FAIL';process.exitCode=1;}
  // Runtime logs stay in the owned run, never in reports that could contain credentials.
  await writeFile(join(run,'runtime.log'),logs);await writeFile(output,JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({result:report.result,checks:report.cases.filter(value=>value.result==='PASS').length,cases:report.cases.length,output,cleanupErrors:report.cleanupErrors}));
}
