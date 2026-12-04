import assert from 'node:assert/strict';
import test from 'node:test';
import {STAGES,ROUTES,DISABLED_CODE,preservedState} from '../disabled/runtime-contract.mjs';
import {validateLinuxRuntime} from './runtime-contract.mjs';
import {fixture as packageFixture} from './test-fixtures.mjs';
const route=(kind,disabled=false)=>disabled&&kind!=='ordinary'
  ?{kind,outcome:'explicit-refusal',errorCode:DISABLED_CODE,observationMs:250,controlledGeoHits:0,xrayPeerRequests:0,authenticatedExitRequests:0}
  :{kind,outcome:'success',geoIp:'192.0.2.44',stale:false,controlledGeoHits:1,xrayPeerRequests:kind==='ordinary'?0:1,authenticatedExitRequests:['ordinary','chain'].includes(kind)?1:0};
function state(disabled=false) {
  return {nodes:[{id:'node',name:'node',revision:1,type:'vless',host:'localhost',port:443,hasAuth:true,vless:{security:'tls'}}],
    instances:[{id:'on',name:'enabled',proxyId:'node',revision:1,enabled:true,status:disabled?'failed':'ready',consumers:[],
      ...(disabled?{errorCode:DISABLED_CODE}:{pid:23,port:4000,generation:'generation'}),references:[{id:'xray',name:'xray'},{id:'chain',name:'chain'}]},
      {id:'off',name:'disabled',proxyId:'node',revision:1,enabled:false,status:'stopped',references:[],consumers:[]}],
    proxies:[{id:'proxy',name:'ordinary',revision:2,type:'socks5',host:'localhost',port:4001,hasAuth:true}],
    profiles:ROUTES.map(id=>({id,name:id,engine:'cloakbrowser',network:({xray:{version:1,mode:'xray',instanceId:'on'},
      chain:{version:1,mode:'chain',upstream:{source:'xray',instanceId:'on'},exitProxyId:'proxy'},app:{version:1,mode:'app'},ordinary:{version:1,mode:'profile',proxyId:'proxy'}})[id]})),
    settings:{appProxyMode:'xray',appXrayInstanceId:'on'}};
}
function reportFixture() {
  const packageB={manifestSourceCommit:'b',mainSha256:'main-b'},packageD={manifestSourceCommit:'d',mainSha256:'main-d'};
  const witness={roles:[{kind:'independent-vless-peer',pid:10,start:'100',parentPid:5,observation:{status:'same-running'}}],sentinel:{ownerPid:5,payloadBytes:1024}};
  const ciphertext={status:'PASS_READ_ONLY_CIPHERTEXT_SNAPSHOT',databaseUnchangedDuringRead:true,decryptionExecuted:false,
    credentials:[{id:'node',protocol:'vless',bytes:32,ciphertextSha256:'vless'},{id:'proxy',protocol:'socks5',bytes:40,ciphertextSha256:'proxy'}]};
  return {sourceCommit:'b',disabledCommit:'d',dataReusedWithoutReset:true,databaseEditedByHarness:false,secretEditingCalled:false,sourceGuardsVerified:true,cleanupErrors:[],
    fixtureIds:{nodeId:'node',proxyId:'proxy',enabledId:'on',disabledId:'off',profiles:ROUTES.map(kind=>({kind,id:kind}))},
    fixtureProcesses:[{pid:10,stopped:true,credentialInArgvOrEnv:false,credentialInOutput:false}],fixtureReclamation:{confirmed:true},
    packageInventories:{before:{B:'b',D:'d'},after:{B:'b',D:'d'}},stages:STAGES.map((name,index)=>{
      const disabled=index===1;return {name,packageRole:disabled?'D':'B',package:disabled?packageD:packageB,generation:disabled?null:'generation-'+index,
        result:'PASS_DISABLED_POLICY_STAGE',savedState:preservedState(state()),isolation:{userData:'owned',userDataVerified:true,sessionDataVerified:true,userProfilesReused:false},
        runtime:{electron:'33.4.11',modules:'130'},packageUnchanged:true,credentialReadbackAbsent:true,applicationCleanup:{confirmed:true},runtimeCleanup:{confirmed:true},
        applicationActors:[{kind:'product-main',pid:20+index,start:String(200+index)}],pageErrors:[],cleanupErrors:[],
        capabilities:{availability:disabled?'disabled':'supported',...(disabled?{reasonCode:DISABLED_CODE}:{})},
        preflight:disabled?{ok:false,errorCode:DISABLED_CODE}:{ok:true,value:{integrity:true,storage:true}},
        enableAttempt:disabled?{ok:false,errorCode:DISABLED_CODE}:undefined,restoredState:disabled?{enabled:true,status:'failed',errorCode:DISABLED_CODE}:undefined,
        enableRefusalState:disabled?{id:'off',enabled:false,status:'failed',errorCode:DISABLED_CODE,pid:null,port:null,generation:null,consumers:[]}:undefined,
        runtimeRoles:disabled?[]:[{kind:'host'},{kind:'core',port:2000}],runtimeAbsence:disabled?['before-requests','after-requests'].map(phase=>({phase,mainIdentityVerified:true,ownedRuntimeChildren:[]})):[],
        requests:ROUTES.map(kind=>route(kind,disabled)),ciphertext:structuredClone(ciphertext),independentBefore:structuredClone(witness),independentAfter:structuredClone(witness)};
    })};
}

function linuxFixture() {
  const report=reportFixture(),f=packageFixture(),packageD=f.disabledPackage,packageB={...structuredClone(packageD),manifestSourceCommit:f.source.baseCommit,mainSha256:'b-main'};
  const session={sessionId:'desktop-11111111111111111111111111111111',dbusAddressSha256:'a'.repeat(64),display:':99'},account={uid:1001,euid:1001,homeSha256:'b'.repeat(64)};
  report.sourceCommit=f.source.baseCommit;report.disabledCommit=f.source.disabledCommit;report.sessionId=session.sessionId;
  report.updater={B:packageB.updaterConfiguration,D:packageD.updaterConfiguration};report.environmentOverrideUsed=false;
  report.privateSessionClosure='DEFERRED_TO_M5_OUTER_GATE';report.browserEnginesLaunched=false;report.installerSemverUpgradeTested=false;
  for(const row of report.stages)Object.assign(row,{package:row.packageRole==='B'?packageB:packageD,account:{...account},session:{...session},
    storage:{platform:'linux',available:true,backend:'gnome_libsecret'},secretServiceOwnerSha256:'c'.repeat(64),linuxLaunch:{status:'PASS_LINUX_ELECTRON_LAUNCH'},
    leaseReleaseStatus:'CONFIRMED',leaseCleanup:{confirmed:true},allApplicationActorsStopped:{confirmed:true}});
  return {report,admitted:{sourceCommit:f.source.baseCommit,disabledCommit:f.source.disabledCommit,session,account,packages:{B:packageB,D:packageD}}};
}
test('Linux contract accepts the fixed three-stage business proof only with real-session and normal lease evidence',()=>{
  const {report,admitted}=linuxFixture();const result=validateLinuxRuntime(report,admitted);
  assert.equal(result.realAuthenticatedSuccesses,9);assert.equal(result.explicitPolicyRefusals,3);assert.equal(result.uiRendererSandboxAccepted,false);
});
test('Linux session, backend, updater and pending/forced cleanup cannot borrow a business PASS',()=>{
  for(const edit of [v=>v.stages[1].session.sessionId='other',v=>v.stages[1].account.uid=0,v=>delete v.stages[1].storage.backend,
    v=>v.stages[2].storage.backend='basic_text',v=>v.stages[1].secretServiceOwnerSha256='other',v=>v.stages[1].leaseReleaseStatus='PENDING_CONTROLLER_ACK',
    v=>v.stages[1].runtimeCleanup.forced=true,v=>v.stages[1].allApplicationActorsStopped.confirmed=false,v=>v.updater.D.sha256='d'.repeat(64),
    v=>v.stages[1].enableRefusalState.enabled=true,v=>v.stages[1].requests[0].controlledGeoHits=1,v=>v.browserEnginesLaunched=true]) {
    const {report,admitted}=linuxFixture();edit(report);assert.throws(()=>validateLinuxRuntime(report,admitted));
  }
});
