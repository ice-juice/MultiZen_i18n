/** Three real package launches. Disabled policy is compiled into D; no runtime override. */
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {createServer as httpsServer} from 'node:https';
import {createServer as tcpServer,connect} from 'node:net';
import {mkdir,readFile,writeFile,realpath,lstat} from 'node:fs/promises';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {execFile} from 'node:child_process';
import {parseArgs,promisify} from 'node:util';
import {hostedContext,noLinks,writeJson,MAX_JSON_BYTES} from '../baseline-support.mjs';
import {compatibilityRoot,readBoundInput,inspectWindowsPackage} from '../inputs.mjs';
import {requireRunIdentity} from '../roundtrip-contract.mjs';
import {captureApplicationProcesses,captureProductCores,inspectProcess,waitApplicationProcessesStopped,terminateApplicationProcesses,
  waitProductCoresStopped,hashFile,projectRoot,desktopRoot,inside} from '../../../m4/product/support.mjs';
import {ownedServer,xrayAppPeer,within} from '../../../../../apps/desktop/scripts/fixtures/xray-app-peers.mjs';
import {cleanEnvironment,assertDerivedSource,assertPrimaryUnchanged} from './source-variant.mjs';
import {readSourceEvidence} from './source-evidence.mjs';
import {validatePreparation} from './contract.mjs';
import {invokePublic,successful,explicitlyDisabled,preservedState,assertPreservedFixture,assertInstanceState,assertRefusedEnableState,assertProbe,observeRefusalQueue,validateRuntimeReport,CIPHERTEXT_HELPER_SHA256} from './runtime-contract.mjs';
import {portable,rememberRole,recoverLaunchActors,ownedRuntimeChildren,processQuery} from './windows-processes.mjs';

const execute=promisify(execFile),base=dirname(fileURLToPath(import.meta.url));
const json=async path=>{await noLinks(path);assert.ok((await lstat(path)).size<=MAX_JSON_BYTES);return JSON.parse(await readFile(path,'utf8'));};
export async function runDisabledRoundTrip({preparation,candidate=join(compatibilityRoot,'evidence/windows-roundtrip/candidate-input.json'),output}) {
  const ctx=await hostedContext();assert.equal(process.env.GITHUB_JOB,'product');assert.equal(process.env.PRODUCT_PLATFORM,'win32-x64');
  assert.ok(preparation&&output);preparation=resolve(preparation);output=resolve(output);candidate=resolve(candidate);
  assert.ok(inside(base,preparation)&&inside(base,output)&&inside(compatibilityRoot,candidate));assert.notEqual(preparation,output);
  // The harness and its observer children inherit no registry, GitHub or Git injection credentials.
  const safe=cleanEnvironment();for(const key of Object.keys(process.env))if(!Object.hasOwn(safe,key))delete process.env[key];Object.assign(process.env,safe);
  const id=randomUUID(),run=join(compatibilityRoot,'.runtime/disabled-roundtrip',id),data=join(run,'userData');
  await mkdir(data,{recursive:true});await mkdir(dirname(output),{recursive:true});await noLinks(data);await noLinks(dirname(output));
  const report={schemaVersion:1,kind:'M6_DECLARED_DISABLED_POLICY_ROUNDTRIP',result:'RUNNING',platformKey:'win32-x64',sourceCommit:ctx.sourceCommit,
    runId:ctx.runId,runAttempt:ctx.runAttempt,executionId:id,stages:[],fixtureProcesses:[],cleanupErrors:[],runtimeResult:'NOT_EXECUTED',
    compatibilityResult:'NOT_EXECUTED',dataReusedWithoutReset:true,databaseEditedByHarness:false,secretEditingCalled:false,
    scope:'Complete B/D/B applications, public IPC and real authenticated routes; no browser-engine or installer-semver acceptance',startedAt:new Date().toISOString()};
  let queue=Promise.resolve();const checkpoint=()=>{const value=structuredClone(report);queue=queue.then(()=>writeJson(output,value));return queue;};
  const managed=[],secrets=[],fixtureRoles=[];let b,d,prepared,observer,fixture,expectedState,geoHits=0,original;
  const redact=message=>secrets.reduce((value,secret)=>value.replaceAll(secret,'[redacted]'),String(message));
  async function step(record,name,milliseconds,work) {
    record.phase=name;const event={name,status:'RUNNING',timeoutMs:milliseconds};(record.steps??=[]).push(event);await checkpoint();
    console.log('BDB '+(record.name??'prepare')+' '+name);
    try{const result=await within(Promise.resolve().then(work),milliseconds,'M6_DISABLED_STEP_TIMEOUT');event.status='PASS';return result;}
    catch(error){event.status='FAIL';event.error=redact(error.message);throw error;}
    finally{await checkpoint();}
  }
  async function python(script,args) {
    return execute('python',['-B',script,...args],{cwd:projectRoot,env:cleanEnvironment(),windowsHide:true,timeout:180000,maxBuffer:2*1024*1024});
  }
  async function inventories(phase) {
    const bPath=join(dirname(output),'runtime-b-'+phase+'-inventory.json'),dPath=join(dirname(output),'runtime-d-'+phase+'-inventory.json');
    await python(join(compatibilityRoot,'inspect-package-tree.py'),['--input',portable(candidate),'--output',portable(bPath)]);
    await python(join(base,'inspect-disabled-package.py'),['--preparation',portable(preparation),'--output',portable(dPath)]);
    return {B:await json(bPath),D:await json(dPath)};
  }
  async function sourceGuards() {
    assert.equal(await hashFile(preparation),report.preparationSha256);assert.equal(await hashFile(candidate),prepared.baseBinding.inputSha256);
    const staging=prepared.source.staging;await noLinks(staging.checkout);assert.equal(dirname(staging.directory),ctx.temp);assert.equal(dirname(staging.checkout),staging.directory);
    assert.equal(await hashFile(await noLinks(staging.marker)),staging.markerSha256);
    const marker=await json(staging.marker);assert.equal(marker.kind,'M6_DECLARED_DISABLED_PRIVATE_SOURCE');assert.equal(marker.baseCommit,ctx.sourceCommit);
    assert.equal(marker.runId,ctx.runId);assert.equal(marker.runAttempt,ctx.runAttempt);assert.equal(marker.checkout,staging.checkout);
    await assertDerivedSource(staging.checkout,prepared.source);await assertPrimaryUnchanged(projectRoot,original);
    for(const [name,hash]of Object.entries(report.sourceSha256))assert.equal(await hashFile(join(projectRoot,name)),hash,'Runtime verifier source changed');
  }
  async function witness() {
    const roles=await Promise.all(fixtureRoles.map(async role=>({...role,observation:await inspectProcess(observer,role.pid,role.start)})));
    assert.ok(roles.every(row=>row.observation.status==='same-running'));
    const socket=connect({host:'127.0.0.1',port:fixture.sentinel.port}),payload=randomBytes(1024);
    try{await within(new Promise((yes,no)=>{let received=Buffer.alloc(0);socket.once('error',no);socket.once('connect',()=>socket.write(payload));
      socket.on('data',bytes=>{received=Buffer.concat([received,bytes]);if(received.length>=payload.length){try{assert.deepEqual(received,payload);yes();}catch(error){no(error);}}});}),3000,'M6_DISABLED_SENTINEL_TIMEOUT');}
    finally{socket.destroy();}
    return {roles,sentinel:{ownerPid:process.pid,port:fixture.sentinel.port,payloadBytes:1024}};
  }
  async function ciphertext(record) {
    assert.equal(record.applicationCleanup.confirmed,true);assert.notEqual(record.applicationCleanup.forced,true);assert.equal(record.runtimeCleanup.confirmed,true);
    // Re-observe saved identities immediately before the independent read-only helper.
    await waitApplicationProcessesStopped(observer,record.applicationActors);await waitProductCoresStopped(observer,record.runtimeRoles);
    const helper=join(compatibilityRoot,'posix/ciphertext-snapshot.py');assert.equal(await hashFile(helper),CIPHERTEXT_HELPER_SHA256);
    const destination=join(dirname(output),record.name+'-ciphertext.json');
    await python(helper,['--database',join(data,'data/profiles.db'),'--ids',fixture.ids.nodeId,fixture.ids.proxyId,'--output',destination]);
    return json(destination);
  }
  async function stage(name,bound,create,isDisabled) {
    const product=bound.product,record={name,packageRole:isDisabled?'D':'B',package:bound.input.package,result:'RUNNING',pageErrors:[],teardownPageErrors:[],
      cleanupErrors:[],requests:[],runtimeRoles:[],runtimeAbsence:[]};report.stages.push(record);
    let app,page,actors=[],roles=[],cores=[],unresponsive=false,closing=false;
    const ipc=async(method,args=[],timeout=20000)=>{
      try{return await step(record,'public-'+method,timeout,()=>page.evaluate(invokePublic,{method,args}));}
      catch(error){if(error.errorCode==='M6_DISABLED_STEP_TIMEOUT')unresponsive=true;throw error;}
    };
    async function capture(state) {
      const observed=await captureProductCores(observer,state.instances);cores.push(...observed);
      const main=actors.find(row=>row.kind==='product-main');assert.ok(main);
      for(const core of observed) {
        const details=await processQuery(core.pid);assert.equal(details.length,1);
        const host=await rememberRole(observer,'host',details[0].ParentProcessId,product.assets.hostPath,main.pid);
        const actual=await rememberRole(observer,'core',core.pid,product.assets.corePath,host.pid);assert.equal(actual.start,core.start);
        roles.push(host,{...actual,port:core.port,generation:core.generation});
      }
      record.runtimeRoles=roles;
    }
    async function absent(phase) {
      const children=await ownedRuntimeChildren(observer,product,actors);
      record.runtimeAbsence.push({phase,mainIdentityVerified:true,ownedRuntimeChildren:children});assert.deepEqual(children,[],'Disabled D started owned runtime processes');
    }
    async function captureBeforeForcedClose() {
      for(const actor of actors.filter(row=>row.kind==='product-main')) {
        if((await inspectProcess(observer,actor.pid,actor.start)).status==='same-running')roles.push(...await ownedRuntimeChildren(observer,product,[actor]));
      }
      record.runtimeRoles=roles;
    }
    try {
      assert.deepEqual((await inspectWindowsPackage(product.executable,run)).evidence,bound.input.package);
      const {_electron}=await import(pathToFileURL(join(desktopRoot,'node_modules/playwright-core/index.mjs')));
      const env=Object.fromEntries(['PATH','ComSpec','PATHEXT','USERNAME','USERDOMAIN','USERPROFILE','APPDATA','LOCALAPPDATA','SystemRoot','WINDIR','TEMP','TMP',
        'ProgramFiles','ProgramFiles(x86)','CommonProgramFiles','SystemDrive'].filter(key=>process.env[key]).map(key=>[key,process.env[key]]));
      Object.assign(env,{MULTIZEN_USER_DATA_DIR:data,MULTIZEN_NO_TELEMETRY:'1',MULTIZEN_SKIP_ENGINE_BOOTSTRAP:'1',NODE_EXTRA_CA_CERTS:fixture.caPath});
      app=await step(record,'launch',65000,()=>_electron.launch({executablePath:product.executable,args:[],cwd:desktopRoot,env,timeout:60000}));
      actors=await captureApplicationProcesses(app,{...product,runtime:{assets:observer}});record.applicationActors=actors;await checkpoint();
      await app.context().route(/^https?:/,route=>route.abort());page=await step(record,'first-window',20000,()=>app.firstWindow());page.setDefaultTimeout(20000);
      page.on('pageerror',error=>{const message=redact(error.message);if(closing&&/^Error invoking remote method '[^']+': Error: Application is shutting down$/.test(message))record.teardownPageErrors.push(message);else record.pageErrors.push(message);});
      await step(record,'ready',25000,()=>page.waitForFunction(()=>!!window.multizen?.xray&&!!window.multizen?.network));
      const paths=await step(record,'isolation',10000,()=>app.evaluate(({app})=>({packaged:app.isPackaged,userData:app.getPath('userData'),sessionData:app.getPath('sessionData'),
        executable:process.execPath,version:app.getVersion(),electron:process.versions.electron,modules:process.versions.modules})));
      assert.equal(paths.packaged,true);assert.equal(await realpath(paths.userData),await realpath(data));assert.equal(await realpath(paths.sessionData),await realpath(data));
      assert.equal((await realpath(paths.executable)).toLowerCase(),product.executable.toLowerCase());assert.equal(paths.version,bound.input.package.version);
      assert.deepEqual({electron:paths.electron,modules:paths.modules},{electron:'33.4.11',modules:'130'});
      record.isolation={userDataVerified:true,sessionDataVerified:true,userProfilesReused:false,applicationExecutable:portable(product.executable),userData:portable(data)};
      record.runtime={electron:paths.electron,modules:paths.modules};record.capabilities=successful(await ipc('capabilities'));
      record.preflight=await ipc('preflight');if(isDisabled)record.preflight=explicitlyDisabled(record.preflight);else successful(record.preflight);
      if(create) {
        assert.deepEqual(successful(await ipc('state')).instances,[]);
        fixture.ids=successful(await ipc('create',[{uri:fixture.uri,exitPort:fixture.exit.port,username:fixture.username,password:fixture.password}],45000));report.fixtureIds=fixture.ids;
      }
      const state=successful(await ipc('state')),enabled=assertInstanceState(state,fixture.ids,isDisabled);
      record.restoredState={enabled:enabled.enabled,status:enabled.status,errorCode:enabled.errorCode??null};record.generation=enabled.generation??null;
      const stable=preservedState(state);assertPreservedFixture(stable,fixture.ids);assert.ok(secrets.every(secret=>!JSON.stringify(state).includes(secret)),'Public credential readback leaked');
      if(create)expectedState=stable;else assert.deepEqual(stable,expectedState,'Saved references, node revisions or enabled intent changed');
      record.savedState=stable;record.credentialReadbackAbsent=true;
      if(isDisabled){record.enableAttempt=explicitlyDisabled(await ipc('enable',[fixture.ids.disabledId]));
        const refused=successful(await ipc('state'));record.enableRefusalState=assertRefusedEnableState(refused,fixture.ids);
        assert.deepEqual(preservedState(refused),expectedState);await absent('before-requests');}
      else await capture(state);
      record.independentBefore=await witness();
      for(const profile of fixture.ids.profiles) {
        const before={geo:geoHits,front:fixture.front.attempts.length,exit:fixture.exit.attempts.length};
        const result=await ipc('request',[profile.id]);let observationMs=0;
        if(isDisabled&&profile.kind!=='ordinary') {
          explicitlyDisabled(result);
          const observationStarted=performance.now();
          await step(record,'refusal-queued-traffic-'+profile.kind,1000,observeRefusalQueue);
          observationMs=Math.floor(performance.now()-observationStarted);
        }
        let row={kind:profile.kind,profileId:profile.id,observationMs,controlledGeoHits:geoHits-before.geo,
          xrayPeerRequests:fixture.front.attempts.length-before.front,authenticatedExitRequests:fixture.exit.attempts.length-before.exit};
        if(isDisabled&&profile.kind!=='ordinary'){const refusal=explicitlyDisabled(result);row={...row,outcome:'explicit-refusal',errorCode:refusal.errorCode};}
        else {const value=successful(result);row={...row,outcome:'success',geoIp:value.geo.ip,stale:value.stale};}
        record.requests.push(row);assertProbe(row,isDisabled);await checkpoint();
      }
      const finalState=successful(await ipc('state'));assertInstanceState(finalState,fixture.ids,isDisabled,{offEnableRefused:isDisabled});assert.deepEqual(preservedState(finalState),expectedState);
      if(isDisabled)await absent('after-requests');assert.deepEqual(record.pageErrors,[]);record.result='PASS_DISABLED_POLICY_STAGE';
    }catch(error){record.result='FAIL';record.error=redact(error.message);record.errorCode=error.errorCode??null;record.failurePhase=record.phase;}
    finally {
      closing=true;
      if(!app&&!actors.length)try{actors=await recoverLaunchActors(observer,product);record.applicationActors=actors;}catch(error){record.cleanupErrors.push(redact(error.message));}
      if(app) {
        if(!unresponsive&&page&&!page.isClosed())try{cores.push(...await captureProductCores(observer,successful(await ipc('state',[],4000)).instances));}
        catch(error){record.cleanupErrors.push(redact(error.message));unresponsive=true;}
        try {
          if(unresponsive){await captureBeforeForcedClose();record.applicationCleanup={...await terminateApplicationProcesses(observer,actors),forced:true};}
          else {await within(app.close(),15000,'M6_DISABLED_CLOSE_TIMEOUT');record.applicationCleanup=await waitApplicationProcessesStopped(observer,actors);}
        }catch(error){record.cleanupErrors.push(redact(error.message));try{await captureBeforeForcedClose();}catch(failure){record.cleanupErrors.push(redact(failure.message));}
          try{record.applicationCleanup={...await terminateApplicationProcesses(observer,actors),forced:true};}catch(failure){record.cleanupErrors.push(redact(failure.message));}}
      }else if(actors.length) {
        try{await captureBeforeForcedClose();record.applicationCleanup={...await terminateApplicationProcesses(observer,actors),forced:true};}catch(error){record.cleanupErrors.push(redact(error.message));}
      }else record.applicationCleanup={confirmed:null,scope:'No launch identity; cleanup success is not inferred'};
      try{record.runtimeCleanup=await waitProductCoresStopped(observer,[...roles,...cores]);}catch(error){record.cleanupErrors.push(redact(error.message));}
      try{record.independentAfter=await witness();}catch(error){record.cleanupErrors.push(redact(error.message));}
      try{assert.deepEqual((await inspectWindowsPackage(product.executable,run)).evidence,bound.input.package);record.packageUnchanged=true;}
      catch(error){record.cleanupErrors.push(redact(error.message));}
      if(record.applicationCleanup?.confirmed===true&&!record.applicationCleanup.forced&&record.runtimeCleanup?.confirmed===true)
        try{record.ciphertext=await ciphertext(record);}catch(error){record.cleanupErrors.push(redact(error.message));}
      if(record.cleanupErrors.length||record.pageErrors.length||record.applicationCleanup?.confirmed!==true||record.applicationCleanup?.forced||record.runtimeCleanup?.confirmed!==true)record.result='FAIL';
      record.finishedAt=new Date().toISOString();await checkpoint();
    }
    assert.equal(record.result,'PASS_DISABLED_POLICY_STAGE',name+' failed; no reset or replay');
  }
  try {
    await checkpoint();prepared=await readSourceEvidence(preparation);requireRunIdentity(prepared,ctx,'D preparation');
    assert.equal(prepared.kind,'M6_DECLARED_DISABLED_PACKAGE_PREPARATION');assert.equal(prepared.status,'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION');
    validatePreparation({source:prepared.source,basePackage:prepared.baseBinding.package,disabledPackage:prepared.package,...prepared.validation});
    report.preparationSha256=await hashFile(preparation);report.disabledCommit=prepared.disabledCommit;
    const originalPath=join(dirname(preparation),'original-b.json');assert.equal(await hashFile(originalPath),prepared.originalBeforeSha256);original=await readSourceEvidence(originalPath);
    b=await readBoundInput(candidate,run);assert.equal(b.inputSha256,prepared.baseBinding.inputSha256);assert.deepEqual(b.input.package,prepared.baseBinding.package);
    const observed=await inspectWindowsPackage(prepared.executable,run);assert.deepEqual(observed.evidence,prepared.package);
    d={input:{role:'disabled',package:prepared.package,executable:prepared.executable},product:observed};observer=b.product.assets;
    report.inputs={B:b.input,D:{...d.input,preparationSha256:report.preparationSha256}};
    const sourceNames=['run-windows.mjs','runtime-contract.mjs','windows-processes.mjs','inspect-disabled-package.py','source-variant.mjs','contract.mjs'].map(name=>portable(join(base,name)));
    sourceNames.push(portable(join(compatibilityRoot,'posix/ciphertext-snapshot.py')),portable(join(compatibilityRoot,'inputs.mjs')),
      portable(join(projectRoot,'scripts/xray-cross-platform/m4/product/support.mjs')),portable(join(desktopRoot,'scripts/fixtures/xray-app-peers.mjs')),
      portable(join(desktopRoot,'tests/fixtures/networkServers.ts')));
    report.sourceSha256={};for(const name of sourceNames)report.sourceSha256[name]=await hashFile(join(projectRoot,name));await sourceGuards();
    report.packageInventories={before:await inventories('before')};
    assert.equal(report.packageInventories.before.B.inventorySha256,prepared.baseBefore.inventorySha256);
    const {build}=await import(pathToFileURL(join(desktopRoot,'node_modules/esbuild/lib/main.js'))),source=join(desktopRoot,'tests/fixtures/networkServers.ts'),bundle=join(run,'network-servers.cjs');
    await build({entryPoints:[source],outfile:bundle,bundle:true,platform:'node',format:'cjs',define:{'import.meta.url':JSON.stringify(pathToFileURL(source).href)},logLevel:'warning'});
    const {proxyFixture}=(await import(pathToFileURL(bundle))).default,key=await readFile(join(desktopRoot,'tests/fixtures/network-test-key.pem'));
    const geo=await ownedServer(httpsServer({key,cert:await readFile(join(desktopRoot,'tests/fixtures/network-geo-cert.pem'))},(_request,response)=>{
      geoHits++;response.setHeader('content-type','application/json');response.end(JSON.stringify({ip:'192.0.2.44',country_code:'US',country_name:'United States',timezone:'America/New_York',city:'M6 D Fixture'}));}),managed);
    const username='m6-disabled-fixture',password=randomBytes(18).toString('hex');secrets.push(password);
    const exit=await proxyFixture('socks5',{auth:{username,password},route:request=>request.host==='ipapi.co'&&request.port===443?{host:'127.0.0.1',port:geo.port}:null});managed.push(exit);
    const front=await proxyFixture('http',{route:request=>request.host==='ipapi.co'&&request.port===443?{host:'127.0.0.1',port:geo.port}:
      request.host==='127.0.0.1'&&request.port===exit.port?{host:'127.0.0.1',port:exit.port}:null});managed.push(front);
    const peer=await xrayAppPeer({root:desktopRoot,corePath:observer.corePath,frontPort:front.port,key,cert:await readFile(join(desktopRoot,'tests/fixtures/network-test-cert.pem')),managed,records:report.fixtureProcesses});secrets.push(peer.uuid);
    for(const record of report.fixtureProcesses)fixtureRoles.push(await rememberRole(observer,'independent-vless-peer',record.pid,observer.corePath,process.pid));
    const sentinel=await ownedServer(tcpServer(socket=>socket.pipe(socket)),managed),caPath=join(run,'fixture-ca.pem');await writeFile(caPath,await readFile(join(desktopRoot,'tests/fixtures/network-test-cert.pem')));
    fixture={uri:peer.uri,front,exit,sentinel,caPath,username,password};
    await writeFile(join(data,'settings.json'),JSON.stringify({uiLanguage:'zh-CN',startupInitialized:true,closeToTray:false,autoUpdate:false,engineAutoUpdate:false,usageReporting:false,mcpHttpEnabled:false,appProxyMode:'direct'}),{flag:'wx'});
    report.runtimeResult='RUNNING';await stage('B-create',b,true,false);await stage('D-disabled',d,false,true);await stage('B-restored',b,false,false);
    report.packageInventories.after=await inventories('after');await sourceGuards();report.sourceGuardsVerified=true;report.result='AWAITING_FIXTURE_CLEANUP';
  }catch(error){report.result='FAIL';report.error=redact(error.message);report.errorCode=error.errorCode??null;}
  finally {
    for(const item of [...managed].reverse())try{await item.close();}catch(error){report.cleanupErrors.push(redact(error.message));}
    if(observer&&fixtureRoles.length)try{report.fixtureReclamation=await waitProductCoresStopped(observer,fixtureRoles);}catch(error){report.cleanupErrors.push(redact(error.message));}
    if(report.result==='AWAITING_FIXTURE_CLEANUP')try{report.acceptance=validateRuntimeReport(report);report.result=report.acceptance.status;}
    catch(error){report.result='FAIL';report.error=redact(error.message);}
    if(report.cleanupErrors.length)report.result='FAIL';
    report.runtimeResult=report.result==='PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP'?'PASS':report.stages.length?'FAIL':'NOT_EXECUTED';
    report.compatibilityResult=report.result==='PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP'?report.result:report.runtimeResult;
    report.finishedAt=new Date().toISOString();await checkpoint();
  }
  assert.equal(report.result,'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP','B/D/B failed; see owned report');return report;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try{const {values}=parseArgs({strict:true,options:{preparation:{type:'string'},candidate:{type:'string'},output:{type:'string'}}});
    const report=await runDisabledRoundTrip(values);console.log(JSON.stringify({result:report.result,acceptance:report.acceptance}));}
  catch(error){console.error(JSON.stringify({result:'FAIL',message:String(error.message).slice(0,2000)}));process.exitCode=1;}
}
