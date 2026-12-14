import test from 'node:test';
import assert from 'node:assert/strict';
import {invokePublic,successful,explicitlyDisabled,preservedState,assertInstanceState,assertRefusedEnableState,assertProbe,observeRefusalQueue,validateRuntimeReport,STAGES,ROUTES,DISABLED_CODE} from './runtime-contract.mjs';

test('B-D-B fixture explicitly creates distinct same-node intents under current instance reuse semantics',async()=>{
  const prior=globalThis.window,instances=[],enabled=[],profiles=[];
  try{
    globalThis.window={multizen:{xray:{
      parse:async()=>({name:'parsed',type:'vless',host:'127.0.0.1',port:1234,uuid:'synthetic-secret'}),
      saveNode:async()=>({id:'node'}),
      create:async()=>({id:'reused',proxyId:'node'}),
      createConfigured:async(input,independent)=>{
        assert.equal(input.uuid,'synthetic-secret');
        const instance=independent?{id:'instance-'+instances.length,proxyId:'node'}:{id:'reused',proxyId:'node'};
        instances.push(instance);return {instance};
      },action:async(id,action)=>enabled.push({id,action})},
      network:{create:async()=>({id:'exit'})},profiles:{create:async input=>{const p={...input,id:'profile-'+profiles.length};profiles.push(p);return p;}},
      settings:{update:async()=>{}}}};
    const result=successful(await invokePublic({method:'create',args:[{uri:'synthetic-uri',exitPort:2345,username:'user',password:'synthetic-password'}]}));
    assert.equal(instances.length,2);assert.notEqual(result.enabledId,result.disabledId);
    assert.deepEqual(enabled,[{id:result.enabledId,action:'enable'}]);
    assert.ok(instances.every(row=>row.proxyId===result.nodeId));assert.equal(profiles.length,4);
    assert.equal(profiles[0].network.instanceId,result.enabledId);assert.equal(profiles[1].network.upstream.instanceId,result.enabledId);
    globalThis.window.multizen.xray.createConfigured=async()=>({instance:{id:'reused',proxyId:'node'}});
    const rejected=await invokePublic({method:'create',args:[{uri:'synthetic-uri'}]});
    assert.equal(rejected.ok,false);assert.match(rejected.message,/M6_DISTINCT_SAME_NODE_INSTANCES_REQUIRED/);
    assert.equal(enabled.length,1,'Refused fixture must not enable a reused instance');
  }finally{if(prior===undefined)delete globalThis.window;else globalThis.window=prior;}
});

test('public IPC refusal keeps exact metadata through a serialized result',async()=>{
  const prior=globalThis.window;
  try {
    globalThis.window={multizen:{xray:{preflight:async()=>{throw Object.assign(new Error('policy disabled'),{errorCode:DISABLED_CODE});}}}};
    const value=JSON.parse(JSON.stringify(await invokePublic({method:'preflight'})));assert.deepEqual(explicitlyDisabled(value),{ok:false,errorCode:DISABLED_CODE});
    assert.equal((await invokePublic({method:'__proto__'})).ok,false);assert.equal((await invokePublic({method:'replace-private-handler'})).ok,false);
  }finally{if(prior===undefined)delete globalThis.window;else globalThis.window=prior;}
});
test('generic exceptions, timeout and a successful return never count as explicit disabled policy',()=>{
  for(const errorCode of [null,'M6_DISABLED_STEP_TIMEOUT','XRAY_NOT_READY','PROXY_TEST_FAILED','XRAY_ASSET_MISSING'])
    assert.throws(()=>explicitlyDisabled({ok:false,errorCode}));
  assert.throws(()=>explicitlyDisabled({ok:true,value:null}));assert.throws(()=>successful({ok:false,message:'failed'}));
});
test('public invoke decodes the real preload marker after contextBridge drops custom fields',async()=>{
  const prior=globalThis.window;
  try {
    const original=Object.assign(new Error('MULTIZEN_UI_ERROR:'+JSON.stringify({errorCode:DISABLED_CODE})),{errorCode:DISABLED_CODE});
    const bridged=new Error(original.message);assert.equal(bridged.errorCode,undefined);
    globalThis.window={multizen:{xray:{preflight:async()=>{throw bridged;}}}};
    assert.deepEqual(explicitlyDisabled(await invokePublic({method:'preflight'})),{ok:false,errorCode:DISABLED_CODE});
    for(const message of ['MULTIZEN_UI_ERROR:{broken','MULTIZEN_UI_ERROR:'+JSON.stringify({errorCode:'PROXY_TEST_FAILED'}),'unrelated failure']) {
      globalThis.window.multizen.xray.preflight=async()=>{throw new Error(message);};
      const result=await invokePublic({method:'preflight'});assert.throws(()=>explicitlyDisabled(result));
    }
    globalThis.window.multizen.xray.preflight=async()=>{throw Object.assign(new Error('MULTIZEN_UI_ERROR:'+JSON.stringify({errorCode:'XRAY_NOT_READY'})),{errorCode:DISABLED_CODE});};
    assert.equal((await invokePublic({method:'preflight'})).errorCode,null);
  }finally{if(prior===undefined)delete globalThis.window;else globalThis.window=prior;}
});
const route=(kind,disabled=false)=>disabled&&kind!=='ordinary'
  ?{kind,outcome:'explicit-refusal',errorCode:DISABLED_CODE,observationMs:250,controlledGeoHits:0,xrayPeerRequests:0,authenticatedExitRequests:0}
  :{kind,outcome:'success',geoIp:'192.0.2.44',stale:false,controlledGeoHits:1,xrayPeerRequests:kind==='ordinary'?0:1,authenticatedExitRequests:['ordinary','chain'].includes(kind)?1:0};
test('disabled routes need explicit refusal plus zero origin, peer and exit increments',()=>{
  for(const kind of ROUTES){assertProbe(route(kind,true),true);assertProbe(route(kind),false);}
  for(const key of ['controlledGeoHits','xrayPeerRequests','authenticatedExitRequests']){
    const value=route('chain',true);value[key]=1;assert.throws(()=>assertProbe(value,true));
  }
  assert.throws(()=>assertProbe({...route('xray',true),errorCode:'TIMEOUT'},true));
  assert.throws(()=>assertProbe({...route('ordinary',true),authenticatedExitRequests:0},true));
  assert.throws(()=>assertProbe({...route('ordinary'),xrayPeerRequests:1},false));
  for(const observationMs of [undefined,0,249,NaN])assert.throws(()=>assertProbe({...route('xray',true),observationMs},true));
});
test('measured refusal observation includes asynchronously queued traffic',async()=>{
  let hits=0;const queued=setTimeout(()=>hits++,15);
  try {
    const observationMs=await observeRefusalQueue();assert.ok(Number.isFinite(observationMs)&&observationMs>=250);assert.equal(hits,1);
    assert.throws(()=>assertProbe({...route('xray',true),observationMs,controlledGeoHits:hits},true));
  }finally{clearTimeout(queued);}
});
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
test('D preserves enabled intent, stable references and revisions while requiring failed/no-runtime state',()=>{
  const b=state(),d=state(true);assert.deepEqual(preservedState(b),preservedState(d));assertInstanceState(d,{enabledId:'on',disabledId:'off'},true);
  for(const change of [v=>v.instances[0].enabled=false,v=>v.instances[0].pid=42,v=>v.instances[0].generation='old',v=>v.instances[0].errorCode='XRAY_NOT_READY',v=>v.instances[1].enabled=true]) {
    const value=state(true);change(value);assert.throws(()=>assertInstanceState(value,{enabledId:'on',disabledId:'off'},true));
  }
  d.instances[0].references.pop();assert.notDeepEqual(preservedState(d),preservedState(b));
});
test('an explicitly refused enable records failed only after the attempt and preserves false intent with no runtime',()=>{
  const before=state(true),ids={enabledId:'on',disabledId:'off'},after=structuredClone(before),off=after.instances[1];
  assertInstanceState(before,ids,true);off.status='failed';off.errorCode=DISABLED_CODE;
  assert.deepEqual(assertRefusedEnableState(after,ids),{id:'off',enabled:false,status:'failed',errorCode:DISABLED_CODE,pid:null,port:null,generation:null,consumers:[]});
  assert.deepEqual(preservedState(after),preservedState(before));assert.throws(()=>assertInstanceState(after,ids,true));
  assert.throws(()=>assertRefusedEnableState(before,ids));assert.throws(()=>assertInstanceState(after,ids,false,{offEnableRefused:true}));
  for(const edit of [v=>v.enabled=true,v=>v.errorCode='XRAY_NOT_READY',v=>v.pid=123,v=>v.port=1234,v=>v.generation='unexpected',v=>v.consumers=[{id:'unexpected'}]]){
    const bad=structuredClone(after);edit(bad.instances[1]);assert.throws(()=>assertRefusedEnableState(bad,ids));
  }
});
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
test('B/D/B result requires nine real authenticated successes and three explicit refusals',()=>{
  assert.deepEqual(validateRuntimeReport(reportFixture()),{status:'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP',stages:3,publicRouteProbes:12,realAuthenticatedSuccesses:9,
    explicitPolicyRefusals:3,ciphertextScope:'Supplementary only for this scenario without secret writes; real authenticated requests remain the credential oracle',installerSemverUpgradeTested:false});
});
test('state loss, unknown refusal, wrong B return, unconfirmed cleanup and cosmetic ciphertext evidence cannot pass',()=>{
  const changes=[r=>r.stages[1].requests[0].errorCode='TIMEOUT',r=>r.stages[1].requests[0].controlledGeoHits=1,
    r=>r.stages[1].requests[3].authenticatedExitRequests=0,r=>r.stages[2].package={manifestSourceCommit:'other'},
    r=>r.stages[2].generation=r.stages[0].generation,r=>r.stages[1].savedState.instances.find(row=>row.id==='on').enabled=false,
    r=>r.stages[1].applicationCleanup.forced=true,r=>r.stages[1].applicationCleanup.confirmed=null,
    r=>r.stages[1].runtimeAbsence[0].mainIdentityVerified=false,r=>r.stages[1].runtimeRoles.push({kind:'host'}),
    r=>delete r.stages[1].enableRefusalState,r=>r.stages[1].enableRefusalState.enabled=true,r=>r.stages[1].enableRefusalState.errorCode='XRAY_NOT_READY',
    r=>r.stages[2].ciphertext.credentials[0].ciphertextSha256='rewritten',r=>r.stages[1].ciphertext.decryptionExecuted=true,
    r=>r.stages[1].independentAfter.roles[0].observation.status='unknown',r=>r.fixtureReclamation.confirmed=false,
    r=>r.packageInventories.after.D='tampered',r=>r.sourceGuardsVerified=false,r=>r.secretEditingCalled=true];
  for(const [index,change]of changes.entries()){const value=reportFixture();change(value);assert.throws(()=>validateRuntimeReport(value),'Mutation '+index+' must fail');}
});
