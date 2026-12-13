/** Native current B -> declared D -> exact B. Keychain uncertainty is a failure, never a fallback. */
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {createServer as httpsServer} from 'node:https';
import {createServer as tcpServer,connect} from 'node:net';
import {mkdir,writeFile,readFile,realpath} from 'node:fs/promises';
import {join,resolve,dirname} from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {reserveReceipt} from '../../../../../apps/desktop/scripts/xray/build-support.mjs';
import {ownedServer,xrayAppPeer,within} from '../../../../../apps/desktop/scripts/fixtures/xray-app-peers.mjs';
import {inspectProcess,captureApplicationProcesses,captureProductCores,waitApplicationProcessesStopped,terminateApplicationProcesses,waitProductCoresStopped} from '../../../m4/product/support.mjs';
import {invokePublic,successful,explicitlyDisabled,preservedState,assertPreservedFixture,assertInstanceState,assertRefusedEnableState,assertProbe,observeRefusalQueue,CIPHERTEXT_HELPER_SHA256} from '../disabled/runtime-contract.mjs';
import {sameIdentity} from '../posix/mac-baseline-ci.mjs';
import {attachKeychainFixture} from '../posix/keychain-fixture-hooks.mjs';
import {assertMacDerivedSource,assertPrimaryUnchanged,restoreMacSourceManifest,POLICY_PATH} from './source-variant.mjs';
import {inspectAdmittedB,frozenEnvironment} from './admission.mjs';
import {inspectCurrentMac,validateMacPreparation} from './package-contract.mjs';
import {createProcessObserver,uniqueRoles} from './process-observation.mjs';
import {validateMacRuntimeReport} from './runtime-contract.mjs';
import {root,here,desktopRoot,paths,nativeContext,json,command,hashFile,hashBytes,portable,childEnvironment,MAX_JSON} from './mac-support.mjs';

export async function runMacDisabled(values={}) {
  const ctx=await nativeContext(),{evidence}=paths(ctx),output=resolve(values.output??join(evidence,'runtime.json'));
  assert.equal(dirname(output),evidence);const frozen=await frozenEnvironment(ctx),preparationPath=join(evidence,'preparation.json'),prepared=await json(preparationPath);
  sameIdentity(prepared,ctx);assert.equal(prepared.kind,'M6_DECLARED_MAC_DISABLED_PACKAGE_PREPARATION');assert.equal(prepared.status,'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION');
  validateMacPreparation({source:prepared.source,basePackage:prepared.baseBinding.package,disabledPackage:prepared.package,...prepared.validation});
  const run=join(here,'.runtime/roundtrip',ctx.platformKey,randomUUID()),data=join(run,'userData');await mkdir(data,{recursive:true});assert.equal(await realpath(data),data);
  const owner={kind:'M6_MAC_DISABLED_OWNED_USER_DATA',...ctx,data,nonce:randomUUID()},marker=join(run,'owner.json');await writeFile(marker,JSON.stringify(owner),{flag:'wx'});
  const receipt=await reserveReceipt(output),report={schemaVersion:1,kind:'M6_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP',result:'RUNNING',...ctx,
    disabledCommit:prepared.disabledCommit,preparationSha256:await hashFile(preparationPath),sourceSha256:frozen.environment.sourceSha256,stages:[],fixtureProcesses:[],cleanupErrors:[],
    dataReusedWithoutReset:true,databaseEditedByHarness:false,secretEditingCalled:false,cryptoBackendChanged:false,keychainOrAclModified:false,
    developerIdTrusted:false,notarizationTested:false,installerSemverUpgradeTested:false,browserEnginesLaunched:false,
    runtimeResult:'NOT_EXECUTED',compatibilityResult:'NOT_EXECUTED',startedAt:new Date().toISOString()};
  const managed=[],secrets=[],fixtureRoles=[];let b,d,observer,processes,fixture,expectedState,geoHits=0;
  const redact=value=>secrets.reduce((text,secret)=>text.replaceAll(secret,'[redacted]'),String(value));
  let queue=Promise.resolve();const save=()=>{const value=structuredClone(report);assert.ok(Buffer.byteLength(JSON.stringify(value))<=MAX_JSON);queue=queue.then(()=>receipt.write(value));return queue;};
  async function ownedData() {assert.equal(await realpath(run),run);assert.equal(await realpath(data),data);assert.deepEqual(await json(marker),owner);}
  async function step(record,name,work,timeout=25000) {
    record.phase=name;const row={name,status:'RUNNING',timeoutMs:timeout};(record.steps??=[]).push(row);await save();
    try{const value=await within(Promise.resolve().then(work),timeout,'M6_MAC_DISABLED_STEP_TIMEOUT');row.status='PASS';return value;}
    catch(error){row.status='FAIL';row.error=redact(error.message);throw error;}finally{await save();}
  }
  async function guards() {
    await frozenEnvironment(ctx);assert.equal(await hashFile(preparationPath),report.preparationSha256);
    const original=join(evidence,'original-b.json');assert.equal(await hashFile(original),prepared.originalBeforeSha256);
    const originalManifest=await json(original);await assertPrimaryUnchanged(root,originalManifest);
    const staging=prepared.source.staging;assert.equal(dirname(staging.directory),ctx.temp);assert.equal(dirname(staging.checkout),staging.directory);
    assert.equal(await realpath(staging.checkout),staging.checkout);assert.equal(await hashFile(staging.marker),staging.markerSha256);
    const value=await json(staging.marker);assert.equal(value.kind,'M6_MAC_DECLARED_DISABLED_PRIVATE_SOURCE');assert.equal(value.target,ctx.platformKey);
    assert.equal(value.baseCommit,ctx.sourceCommit);assert.equal(value.runId,ctx.runId);assert.equal(value.runAttempt,ctx.runAttempt);
    const source=restoreMacSourceManifest(prepared.source,originalManifest,await readFile(join(root,POLICY_PATH)));
    await assertMacDerivedSource(staging.checkout,source);
  }
  async function witness() {
    const roles=await Promise.all(fixtureRoles.map(async role=>({...role,observation:await inspectProcess(observer,role.pid,role.start)})));
    assert.equal(roles.length,1);assert.ok(roles.every(row=>row.observation.status==='same-running'));
    const socket=connect({host:'127.0.0.1',port:fixture.sentinel.port}),payload=randomBytes(1024);
    try{await within(new Promise((yes,no)=>{let received=Buffer.alloc(0);socket.once('error',no);socket.once('connect',()=>socket.write(payload));
      socket.on('data',bytes=>{received=Buffer.concat([received,bytes]);if(received.length>=payload.length){try{assert.deepEqual(received,payload);yes();}catch(error){no(error);}}});}),3000,'M6_MAC_DISABLED_SENTINEL_TIMEOUT');}
    finally{socket.destroy();}
    return {roles,sentinel:{ownerPid:process.pid,port:fixture.sentinel.port,payloadBytes:1024}};
  }
  async function packageSame(bound) {
    const current=await inspectCurrentMac(bound.product.executable,run);assert.deepEqual(current.evidence,bound.package);assert.deepEqual(current.signature,bound.product.signature);return current.signature;
  }
  async function stage(name,bound,create,isDisabled) {
    const product=bound.product,record={name,packageRole:isDisabled?'D':'B',package:bound.package,result:'RUNNING',requests:[],pageErrors:[],teardownPageErrors:[],
      cleanupErrors:[],runtimeRoles:[],runtimeAbsence:[],storageProbe:{status:'NOT_EXECUTED',attempts:0,completed:false}};report.stages.push(record);
    let app,page,actors=[],roles=[],cores=[],unresponsive=false,closing=false;
    const ipc=async(method,args=[],timeout=20000)=>{
      try{return await step(record,'public-'+method,()=>page.evaluate(invokePublic,{method,args}),timeout);}
      catch(error){if(error.errorCode==='M6_MAC_DISABLED_STEP_TIMEOUT')unresponsive=true;throw error;}
    };
    async function capture() {
      const main=actors.find(row=>row.kind==='product-main');assert.ok(main);const observed=await processes.observe(main,product);
      actors=uniqueRoles([...actors,...observed.applicationActors]);roles=uniqueRoles([...roles,...observed.runtimeRoles]);
      record.applicationActors=actors;record.runtimeRoles=roles;return observed;
    }
    async function absent(phase) {
      const observed=await capture();record.runtimeAbsence.push({phase,mainIdentityVerified:true,ownedRuntimeChildren:observed.runtimeRoles});assert.deepEqual(observed.runtimeRoles,[]);
    }
    try {
      await ownedData();record.signatureBefore=await step(record,'package-before',()=>packageSame(bound),180000);
      const {_electron}=await import(pathToFileURL(join(desktopRoot,'node_modules/playwright-core/index.mjs')));
      const env={...childEnvironment(process.env),MULTIZEN_USER_DATA_DIR:data,MULTIZEN_NO_TELEMETRY:'1',MULTIZEN_SKIP_ENGINE_BOOTSTRAP:'1',NODE_EXTRA_CA_CERTS:fixture.caPath};
      app=await step(record,'launch',()=>_electron.launch({executablePath:product.executable,args:[],cwd:desktopRoot,env,timeout:60000}),65000);
      actors=await captureApplicationProcesses(app,{executable:product.executable,runtime:{assets:observer}});record.applicationActors=actors;await capture();
      await app.context().route(/^https?:/,route=>route.abort());page=await step(record,'first-window',()=>app.firstWindow(),20000);
      page.on('pageerror',error=>{const message=redact(error.message);if(closing&&/^Error invoking remote method '[^']+': Error: Application is shutting down$/.test(message))record.teardownPageErrors.push(message);else record.pageErrors.push(message);});
      await step(record,'public-bridge-ready',()=>page.waitForFunction(()=>!!window.multizen?.xray&&!!window.multizen?.network));
      // This phase deliberately does not touch safeStorage or the Keychain.
      const identity=await step(record,'identity-account-options',()=>app.evaluate(({app})=>({packaged:app.isPackaged,executable:process.execPath,
        userData:app.getPath('userData'),sessionData:app.getPath('sessionData'),version:app.getVersion(),applicationName:app.getName(),
        electron:process.versions.electron,modules:process.versions.modules,platform:process.platform,arch:process.arch,uid:process.getuid(),euid:process.geteuid(),home:process.env.HOME,
        cryptoOptions:{passwordStore:app.commandLine.hasSwitch('password-store'),mockKeychain:app.commandLine.hasSwitch('use-mock-keychain'),
          runAsNode:!!process.env.ELECTRON_RUN_AS_NODE,preparedRuntimeOverride:!!process.env.MULTIZEN_XRAY_PREPARED_DIRECTORY}})),10000);
      assert.equal(identity.packaged,true);assert.equal(await realpath(identity.executable),product.executable);assert.equal(identity.version,bound.package.version);
      assert.equal(await realpath(identity.userData),data);assert.equal(await realpath(identity.sessionData),data);assert.equal(identity.platform,'darwin');assert.equal(identity.arch,ctx.arch);
      assert.equal(identity.uid,ctx.uid);assert.equal(identity.euid,ctx.euid);assert.equal(hashBytes(identity.home),ctx.homeSha256);assert.equal(identity.applicationName,'MultiZen');
      record.account={uid:identity.uid,euid:identity.euid,homeSha256:hashBytes(identity.home),applicationName:identity.applicationName,appId:bound.package.appId};
      record.nativeApplicationArchitecture=identity.arch;record.cryptoOptions=identity.cryptoOptions;
      assert.deepEqual(record.cryptoOptions,{passwordStore:false,mockKeychain:false,runAsNode:false,preparedRuntimeOverride:false});
      record.runtime={electron:identity.electron,modules:identity.modules};assert.deepEqual(record.runtime,{electron:'33.4.11',modules:'130'});
      record.isolation={userDataVerified:true,sessionDataVerified:true,userProfilesReused:false,userData:portable(data),applicationExecutable:portable(product.executable)};await save();
      record.storageProbe={status:'RUNNING',attempts:1,completed:false};
      try {
        record.storage=await step(record,'safeStorage-availability',()=>app.evaluate(({safeStorage})=>({available:safeStorage.isEncryptionAvailable(),platform:process.platform})),10000);
        record.storageProbe.completed=true;
        assert.deepEqual(record.storage,{available:true,platform:'darwin'});record.storageProbe={status:'AVAILABLE',attempts:1,completed:true};
      }catch(error){record.storageProbe.status=error.errorCode==='M6_MAC_DISABLED_STEP_TIMEOUT'?'UNKNOWN':'FAILED';if(record.storageProbe.status==='UNKNOWN')unresponsive=true;throw error;}
      record.capabilities=successful(await ipc('capabilities'));record.preflight=await ipc('preflight');
      if(isDisabled)record.preflight=explicitlyDisabled(record.preflight);else successful(record.preflight);
      if(create) {assert.deepEqual(successful(await ipc('state')).instances,[]);fixture.ids=successful(await ipc('create',[
        {uri:fixture.uri,exitPort:fixture.exit.port,username:fixture.username,password:fixture.password}],45000));report.fixtureIds=fixture.ids;}
      const state=successful(await ipc('state')),enabled=assertInstanceState(state,fixture.ids,isDisabled),stable=preservedState(state);
      assertPreservedFixture(stable,fixture.ids);assert.ok(secrets.every(secret=>!JSON.stringify(state).includes(secret)));
      if(create)expectedState=stable;else assert.deepEqual(stable,expectedState);
      record.savedState=stable;record.credentialReadbackAbsent=true;record.generation=enabled.generation??null;
      record.restoredState={enabled:enabled.enabled,status:enabled.status,errorCode:enabled.errorCode??null};
      if(isDisabled) {record.enableAttempt=explicitlyDisabled(await ipc('enable',[fixture.ids.disabledId]));
        const refused=successful(await ipc('state'));record.enableRefusalState=assertRefusedEnableState(refused,fixture.ids);
        assert.deepEqual(preservedState(refused),expectedState);await absent('before-requests');}
      else {cores=uniqueRoles([...cores,...await captureProductCores(observer,state.instances)]);await capture();
        roles=uniqueRoles([...roles,...cores]);record.runtimeRoles=roles;}
      record.independentBefore=await witness();
      for(const profile of fixture.ids.profiles) {
        const before={geo:geoHits,front:fixture.front.attempts.length,exit:fixture.exit.attempts.length},value=await ipc('request',[profile.id]);let observationMs=0;
        if(isDisabled&&profile.kind!=='ordinary'){explicitlyDisabled(value);const began=performance.now();await step(record,'refusal-queued-traffic-'+profile.kind,observeRefusalQueue,1000);observationMs=Math.floor(performance.now()-began);}
        const counts={kind:profile.kind,profileId:profile.id,observationMs,controlledGeoHits:geoHits-before.geo,xrayPeerRequests:fixture.front.attempts.length-before.front,
          authenticatedExitRequests:fixture.exit.attempts.length-before.exit};
        const row=isDisabled&&profile.kind!=='ordinary'?{...counts,outcome:'explicit-refusal',errorCode:explicitlyDisabled(value).errorCode}:
          {...counts,outcome:'success',geoIp:successful(value).geo.ip,stale:value.value.stale};
        record.requests.push(row);assertProbe(row,isDisabled);await save();
      }
      const finalState=successful(await ipc('state'));assertInstanceState(finalState,fixture.ids,isDisabled,{offEnableRefused:isDisabled});assert.deepEqual(preservedState(finalState),expectedState);
      if(isDisabled)await absent('after-requests');else await capture();assert.deepEqual(record.pageErrors,[]);record.result='PASS_DISABLED_POLICY_STAGE';
    }catch(error){record.result='FAIL';record.error=redact(error.message);record.errorCode=error.errorCode??error.code??null;record.failurePhase=record.phase;
      if(error.errorCode==='M6_MAC_DISABLED_STEP_TIMEOUT')unresponsive=true;}
    finally {
      closing=true;
      if(!app&&!actors.length)try{actors=await processes.recover(product);record.applicationActors=actors;}catch(error){record.cleanupErrors.push(redact(error.message));}
      if(actors.length) {
        try{const main=actors.find(row=>row.kind==='product-main');if(main&&(await inspectProcess(observer,main.pid,main.start)).status==='same-running')await capture();}
        catch(error){record.cleanupErrors.push(redact(error.message));}
        try {
          if(app&&!unresponsive){await within(app.close(),15000,'M6_MAC_DISABLED_CLOSE_TIMEOUT');record.applicationCleanup=await waitApplicationProcessesStopped(observer,actors);}
          else record.applicationCleanup={...await terminateApplicationProcesses(observer,actors),forced:true};
        }catch(error){record.cleanupErrors.push(redact(error.message));try{record.applicationCleanup={...await terminateApplicationProcesses(observer,actors),forced:true};}catch(failure){record.cleanupErrors.push(redact(failure.message));}}
        try{record.allApplicationActorsStopped=await waitApplicationProcessesStopped(observer,actors);}catch(error){record.cleanupErrors.push(redact(error.message));}
      }else record.applicationCleanup={confirmed:null,reason:'No saved owned launch identity'};
      try{record.runtimeCleanup=await waitProductCoresStopped(observer,uniqueRoles([...roles,...cores]));}
      catch(error){record.cleanupErrors.push(redact(error.message));try{await terminateApplicationProcesses(observer,uniqueRoles([...roles,...cores]));record.runtimeCleanup={...await waitProductCoresStopped(observer,uniqueRoles([...roles,...cores])),forced:true};}
        catch(failure){record.cleanupErrors.push(redact(failure.message));}}
      try{record.independentAfter=await witness();}catch(error){record.cleanupErrors.push(redact(error.message));}
      try{record.signatureAfter=await packageSame(bound);record.packageUnchanged=true;}catch(error){record.cleanupErrors.push(redact(error.message));}
      if(fixture.ids&&record.applicationCleanup?.confirmed&&!record.applicationCleanup.forced&&record.allApplicationActorsStopped?.confirmed&&record.runtimeCleanup?.confirmed&&!record.runtimeCleanup.forced) {
        try {
          await ownedData();const helper=join(here,'../posix/ciphertext-snapshot.py');assert.equal(await hashFile(helper),CIPHERTEXT_HELPER_SHA256);
          const destination=join(evidence,name+'-ciphertext.json');await command(process.env.PRODUCT_PYTHON??'python3',['-B',helper,'--database',join(data,'data/profiles.db'),
            '--ids',fixture.ids.nodeId,fixture.ids.proxyId,'--output',destination],{cwd:run,timeout:15000});record.ciphertext=await json(destination);
        }catch(error){record.cleanupErrors.push(redact(error.message));}
      }
      if(record.cleanupErrors.length||record.pageErrors.length||record.applicationCleanup?.confirmed!==true||record.applicationCleanup?.forced||record.allApplicationActorsStopped?.confirmed!==true||record.runtimeCleanup?.confirmed!==true||record.runtimeCleanup?.forced)record.result='FAIL';
      record.finishedAt=new Date().toISOString();await save();
    }
    assert.equal(record.result,'PASS_DISABLED_POLICY_STAGE',name+' failed; no crypto fallback, data reset or replay');
  }
  try {
    await save();await guards();const admitted=await inspectAdmittedB(ctx,run,'runtime-before');assert.deepEqual(admitted.binding,prepared.baseBinding);
    const observedD=await inspectCurrentMac(prepared.app,run);assert.deepEqual(observedD.evidence,prepared.package);
    b={package:admitted.observed.evidence,product:admitted.observed};d={package:observedD.evidence,product:observedD};observer=b.product.runtime.assets;
    report.inputs={B:{package:b.package,binding:admitted.binding},D:{package:d.package,preparationSha256:report.preparationSha256}};
    report.packageInventories={before:{B:b.package.bundleInventorySha256,D:d.package.bundleInventorySha256}};
    processes=await createProcessObserver(observer,run);report.processObserver=processes.evidence;
    const {build}=await import(pathToFileURL(join(desktopRoot,'node_modules/esbuild/lib/main.js'))),source=join(desktopRoot,'tests/fixtures/networkServers.ts'),bundle=join(run,'network-servers.cjs');
    await build({entryPoints:[source],outfile:bundle,bundle:true,platform:'node',format:'cjs',define:{'import.meta.url':JSON.stringify(pathToFileURL(source).href)},logLevel:'warning'});
    const {proxyFixture}=(await import(pathToFileURL(bundle))).default,key=await readFile(join(desktopRoot,'tests/fixtures/network-test-key.pem'));
    const geo=await ownedServer(httpsServer({key,cert:await readFile(join(desktopRoot,'tests/fixtures/network-geo-cert.pem'))},(_request,response)=>{
      geoHits++;response.setHeader('content-type','application/json');response.end(JSON.stringify({ip:'192.0.2.44',country_code:'US',country_name:'United States',timezone:'America/New_York',city:'M6 Mac D Fixture'}));}),managed);
    const username='m6-mac-disabled',password=randomBytes(18).toString('hex');secrets.push(password);
    const exit=await proxyFixture('socks5',{auth:{username,password},route:request=>request.host==='ipapi.co'&&request.port===443?{host:'127.0.0.1',port:geo.port}:null});managed.push(exit);
    const front=await proxyFixture('http',{route:request=>request.host==='ipapi.co'&&request.port===443?{host:'127.0.0.1',port:geo.port}:
      request.host==='127.0.0.1'&&request.port===exit.port?{host:'127.0.0.1',port:exit.port}:null});managed.push(front);
    const peer=await xrayAppPeer({root:desktopRoot,corePath:observer.corePath,frontPort:front.port,key,cert:await readFile(join(desktopRoot,'tests/fixtures/network-test-cert.pem')),managed,records:report.fixtureProcesses});secrets.push(peer.uuid);
    for(const item of report.fixtureProcesses) {
      const owned=managed.find(value=>value.child?.pid===item.pid);assert.ok(Number.isInteger(owned?.port)&&owned.port>0);item.port=owned.port;
      fixtureRoles.push({...await processes.remember('independent-vless-peer',item.pid,observer.corePath,process.pid),port:owned.port});
    }
    const sentinel=await ownedServer(tcpServer(socket=>socket.pipe(socket)),managed),caPath=join(run,'fixture-ca.pem');await writeFile(caPath,await readFile(join(desktopRoot,'tests/fixtures/network-test-cert.pem')));
    fixture={uri:peer.uri,username,password,exit,front,sentinel,caPath};
    await writeFile(join(data,'settings.json'),JSON.stringify({uiLanguage:'zh-CN',startupInitialized:true,closeToTray:false,autoUpdate:false,engineAutoUpdate:false,usageReporting:false,mcpHttpEnabled:false,appProxyMode:'direct'}),{flag:'wx'});
    report.runtimeResult='RUNNING';
    const keychainHooks=await attachKeychainFixture(report,['B-create','D-disabled','B-restored']);
    await keychainHooks.beforeStage('B-create');await stage('B-create',b,true,false);await keychainHooks.afterStage('B-create');
    await keychainHooks.beforeStage('D-disabled');await stage('D-disabled',d,false,true);await keychainHooks.afterStage('D-disabled');
    await keychainHooks.beforeStage('B-restored');await stage('B-restored',b,false,false);await keychainHooks.afterStage('B-restored');
    await keychainHooks.finish();
    const finalB=await inspectAdmittedB(ctx,run,'runtime-after'),finalD=await inspectCurrentMac(prepared.app,run);assert.deepEqual(finalB.binding,prepared.baseBinding);assert.deepEqual(finalD.evidence,prepared.package);
    report.packageInventories.after={B:finalB.observed.evidence.bundleInventorySha256,D:finalD.evidence.bundleInventorySha256};await guards();report.sourceGuardsVerified=true;
    report.result='AWAITING_FIXTURE_CLEANUP';
  }catch(error){report.result='FAIL';report.error=redact(error.message);report.errorCode=error.errorCode??error.code??null;}
  finally {
    for(const item of [...managed].reverse())try{await item.close();}catch(error){report.cleanupErrors.push(redact(error.message));}
    if(observer&&fixtureRoles.length)try{report.fixtureReclamation=await waitProductCoresStopped(observer,fixtureRoles);}catch(error){report.cleanupErrors.push(redact(error.message));}
    if(report.result==='AWAITING_FIXTURE_CLEANUP')try{report.acceptance=validateMacRuntimeReport(report);report.result=report.acceptance.status;}
    catch(error){report.result='FAIL';report.error=redact(error.message);}
    if(report.cleanupErrors.length)report.result='FAIL';report.runtimeResult=report.result==='PASS_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP'?'PASS':report.stages.length?'FAIL':'NOT_EXECUTED';
    report.compatibilityResult=report.result==='PASS_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP'?report.result:report.runtimeResult;report.finishedAt=new Date().toISOString();
    await save();await receipt.close();
  }
  assert.equal(report.result,'PASS_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP','Mac B/D/B failed; see bounded evidence');return report;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try{const {values}=parseArgs({strict:true,options:{output:{type:'string'}}});const report=await runMacDisabled(values);console.log(JSON.stringify({result:report.result,acceptance:report.acceptance}));}
  catch(error){console.error(JSON.stringify({result:'FAIL',message:String(error.message).slice(0,2000)}));process.exitCode=1;}
}
