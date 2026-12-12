/** Public API and evidence contract for the declared-policy B -> D -> B cycle. */
import assert from 'node:assert/strict';
import {stableState} from '../inputs.mjs';

export const DISABLED_CODE='XRAY_PLATFORM_DISABLED';
export const STAGES=['B-create','D-disabled','B-restored'];
export const ROUTES=['xray','chain','app','ordinary'];
export const CIPHERTEXT_HELPER_SHA256='6d08d4ccb977f752ff904d405162582ef8b5586d3bd3b66352fd803e332a82d2';

// Executed inside page.evaluate. Catch inside the page so stable IPC errorCode survives Playwright serialization.
export async function invokePublic({method,args=[]}) {
  try {
    const api=window.multizen;
    const methods={
      state:async()=>({nodes:await api.xray.nodes(),instances:await api.xray.list(),proxies:await api.network.list(),profiles:await api.profiles.list(),settings:await api.settings.get()}),
      capabilities:()=>api.xray.capabilities(),preflight:()=>api.xray.preflight(),enable:id=>api.xray.action(id,'enable'),request:id=>api.network.testSaved(id),
      create:async input=>{
        const parsed=await api.xray.parse(input.uri),node=await api.xray.saveNode({...parsed,name:'M6 D preserved encrypted node'});
        // Current B reuses instances for the same node unless independence is
        // explicitly requested. This fixture needs two separate saved intents.
        const enabled=(await api.xray.createConfigured({...parsed,name:'M6 D enabled intent'},true)).instance,
          disabled=(await api.xray.createConfigured({...parsed,name:'M6 D disabled intent'},true)).instance;
        if(enabled.id===disabled.id||enabled.proxyId!==node.id||disabled.proxyId!==node.id)throw new Error('M6_DISTINCT_SAME_NODE_INSTANCES_REQUIRED');
        await api.xray.action(enabled.id,'enable');
        const proxy=await api.network.create({name:'M6 D authenticated exit',type:'socks5',host:'127.0.0.1',port:input.exitPort,username:input.username,password:input.password});
        const routes=[['xray',{version:1,mode:'xray',instanceId:enabled.id}],['chain',{version:1,mode:'chain',upstream:{source:'xray',instanceId:enabled.id},exitProxyId:proxy.id}],
          ['app',{version:1,mode:'app'}],['ordinary',{version:1,mode:'profile',proxyId:proxy.id}]],profiles=[];
        for(const [kind,network]of routes){const profile=await api.profiles.create({name:'M6 D '+kind,engine:'cloakbrowser',startUrl:'about:blank',network});profiles.push({kind,id:profile.id});}
        await api.settings.update({appProxyMode:'xray',appXrayInstanceId:enabled.id});
        return {nodeId:node.id,enabledId:enabled.id,disabledId:disabled.id,proxyId:proxy.id,profiles};
      },
    };
    if(!Object.hasOwn(methods,method))throw new Error('M6_PUBLIC_METHOD_NOT_ALLOWED');
    return {ok:true,value:await methods[method](...args)};
  }catch(error){
    // invokeUi puts machine metadata in this message marker because contextBridge
    // recreates Error values and can discard the custom errorCode property.
    const message=String(error?.message??error),direct=typeof error?.errorCode==='string'?error.errorCode:null;
    const marker='MULTIZEN_UI_ERROR:',offset=message.indexOf(marker);let decoded=null;
    if(/^XRAY_[A-Z_]+$/.test(message))decoded=message;
    else if(offset>=0)try{const value=JSON.parse(message.slice(offset+marker.length));
      if(typeof value.errorCode==='string'&&/^XRAY_[A-Z_]+$/.test(value.errorCode))decoded=value.errorCode;
    }catch{}
    const code=offset>=0||decoded?decoded:direct;
    return {ok:false,errorCode:direct&&code&&direct!==code?null:code,message};
  }
}
export async function observeRefusalQueue() {
  const start=performance.now();let elapsed=0;
  while((elapsed=performance.now()-start)<250)await new Promise(yes=>setTimeout(yes,Math.ceil(250-elapsed)));
  return Math.floor(performance.now()-start);
}
export function successful(result) {assert.equal(result.ok,true,result.message??'Public IPC failed');return result.value;}
export function explicitlyDisabled(result) {assert.equal(result.ok,false,'Disabled action unexpectedly succeeded');assert.equal(result.errorCode,DISABLED_CODE,'Only an explicit policy refusal is accepted');return {ok:false,errorCode:result.errorCode};}
export function preservedState(state) {
  return {...stableState(state),references:state.instances.map(row=>({id:row.id,references:[...(row.references??[])].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))})).sort((a,b)=>a.id.localeCompare(b.id))};
}
export function assertPreservedFixture(saved,ids) {
  assert.deepEqual(ids.profiles.map(row=>row.kind),ROUTES);assert.equal(new Set(ids.profiles.map(row=>row.id)).size,4);
  assert.equal(saved.nodes.find(row=>row.id===ids.nodeId)?.hasAuth,true);assert.equal(saved.proxies.find(row=>row.id===ids.proxyId)?.hasAuth,true);
  assert.equal(saved.instances.find(row=>row.id===ids.enabledId)?.enabled,true);assert.equal(saved.instances.find(row=>row.id===ids.disabledId)?.enabled,false);
  for(const id of [ids.enabledId,ids.disabledId])assert.equal(saved.instances.find(row=>row.id===id)?.proxyId,ids.nodeId);
  assert.equal(saved.settings.appProxyMode,'xray');assert.equal(saved.settings.appXrayInstanceId,ids.enabledId);
  const expected={xray:{version:1,mode:'xray',instanceId:ids.enabledId},chain:{version:1,mode:'chain',upstream:{source:'xray',instanceId:ids.enabledId},exitProxyId:ids.proxyId},
    app:{version:1,mode:'app'},ordinary:{version:1,mode:'profile',proxyId:ids.proxyId}};
  for(const profile of ids.profiles)assert.deepEqual(saved.profiles.find(row=>row.id===profile.id)?.network,expected[profile.kind]);
  assert.deepEqual(saved.references.find(row=>row.id===ids.enabledId)?.references.map(row=>row.id).sort(),ids.profiles.filter(row=>['xray','chain'].includes(row.kind)).map(row=>row.id).sort());
}
export function assertInstanceState(state,ids,disabled,{offEnableRefused=false}={}) {
  assert.equal(state.instances.length,2);const enabled=state.instances.find(row=>row.id===ids.enabledId),off=state.instances.find(row=>row.id===ids.disabledId);
  assert.ok(!offEnableRefused||disabled,'A refused enable belongs only to the declared-disabled stage');
  // restore() visits only enabled intent. A later explicit enable(off) records
  // its exact policy failure, but must not persist enabled=true or own runtime.
  assert.equal(enabled?.enabled,true);assert.equal(off?.enabled,false);assert.equal(off?.status,offEnableRefused?'failed':'stopped');
  assert.equal(off.errorCode??null,offEnableRefused?DISABLED_CODE:null);assert.deepEqual(off.consumers,[]);
  for(const field of ['pid','port','generation'])assert.ok(!off[field]);
  if(disabled) {
    assert.equal(enabled.status,'failed');assert.equal(enabled.errorCode,DISABLED_CODE);
    for(const field of ['pid','port','generation'])assert.ok(!enabled[field],'Disabled runtime exposed '+field);
    assert.deepEqual(enabled.consumers,[]);
  }else {assert.equal(enabled.status,'ready');assert.ok(enabled.pid>1&&enabled.port>0&&enabled.generation);}
  return enabled;
}
export function assertRefusedEnableState(state,ids) {
  assertInstanceState(state,ids,true,{offEnableRefused:true});const off=state.instances.find(row=>row.id===ids.disabledId);
  return {id:off.id,enabled:off.enabled,status:off.status,errorCode:off.errorCode,
    pid:off.pid??null,port:off.port??null,generation:off.generation??null,consumers:off.consumers};
}
export function assertProbe(row,disabled) {
  assert.ok(ROUTES.includes(row.kind));
  for(const key of ['controlledGeoHits','xrayPeerRequests','authenticatedExitRequests'])assert.ok(Number.isInteger(row[key])&&row[key]>=0);
  if(disabled&&row.kind!=='ordinary') {
    assert.equal(row.outcome,'explicit-refusal');assert.equal(row.errorCode,DISABLED_CODE);
    assert.ok(Number.isFinite(row.observationMs)&&row.observationMs>=250,'At least 250 ms of measured post-refusal observation is required');
    for(const key of ['controlledGeoHits','xrayPeerRequests','authenticatedExitRequests'])assert.equal(row[key],0,'Refused route emitted traffic');
  }else {
    assert.equal(row.outcome,'success');assert.equal(row.geoIp,'192.0.2.44');assert.equal(row.stale,false);assert.ok(row.controlledGeoHits>0);
    assert.equal(row.xrayPeerRequests>0,row.kind!=='ordinary');assert.equal(row.authenticatedExitRequests>0,['chain','ordinary'].includes(row.kind));
  }
}
export function validateRuntimeReport(report) {
  assert.deepEqual(report.stages.map(row=>row.name),STAGES);assert.deepEqual(report.stages.map(row=>row.packageRole),['B','D','B']);
  assert.equal(report.dataReusedWithoutReset,true);assert.equal(report.databaseEditedByHarness,false);assert.equal(report.secretEditingCalled,false);
  const [before,disabled,after]=report.stages;assert.deepEqual(before.package,after.package);
  assertPreservedFixture(before.savedState,report.fixtureIds);
  assert.equal(before.package.manifestSourceCommit,report.sourceCommit);assert.equal(disabled.package.manifestSourceCommit,report.disabledCommit);
  assert.notEqual(report.sourceCommit,report.disabledCommit);assert.notEqual(before.package.mainSha256,disabled.package.mainSha256);
  assert.ok(before.generation&&after.generation);assert.notEqual(before.generation,after.generation);assert.equal(disabled.generation,null);
  const peerStarts=[];
  for(const stage of report.stages) {
    const isDisabled=stage.packageRole==='D';assert.equal(stage.result,'PASS_DISABLED_POLICY_STAGE');
    assert.deepEqual(stage.savedState,before.savedState);assert.equal(stage.isolation.userData,before.isolation.userData);
    assert.equal(stage.isolation.userDataVerified,true);assert.equal(stage.isolation.sessionDataVerified,true);assert.equal(stage.isolation.userProfilesReused,false);
    assert.deepEqual(stage.runtime,{electron:'33.4.11',modules:'130'});assert.equal(stage.packageUnchanged,true);assert.equal(stage.credentialReadbackAbsent,true);
    assert.equal(stage.applicationCleanup.confirmed,true);assert.notEqual(stage.applicationCleanup.forced,true);assert.equal(stage.runtimeCleanup.confirmed,true);
    assert.ok(stage.applicationActors.some(row=>row.kind==='product-main'&&row.pid>1&&/^[1-9][0-9]*$/.test(row.start)));
    assert.deepEqual(stage.pageErrors,[]);assert.deepEqual(stage.cleanupErrors,[]);
    assert.equal(stage.capabilities.availability,isDisabled?'disabled':'supported');
    if(isDisabled) {
      assert.equal(stage.capabilities.reasonCode,DISABLED_CODE);explicitlyDisabled(stage.preflight);explicitlyDisabled(stage.enableAttempt);
      assert.deepEqual(stage.enableRefusalState,{id:report.fixtureIds.disabledId,enabled:false,status:'failed',errorCode:DISABLED_CODE,
        pid:null,port:null,generation:null,consumers:[]});
      assert.equal(stage.restoredState.enabled,true);assert.equal(stage.restoredState.status,'failed');assert.equal(stage.restoredState.errorCode,DISABLED_CODE);
      assert.deepEqual(stage.runtimeRoles,[]);assert.deepEqual(stage.runtimeAbsence.map(row=>row.phase),['before-requests','after-requests']);
      for(const observation of stage.runtimeAbsence){assert.equal(observation.mainIdentityVerified,true);assert.deepEqual(observation.ownedRuntimeChildren,[]);}
    }else {
      assert.equal(stage.preflight.ok,true);assert.equal(stage.preflight.value.integrity,true);assert.equal(stage.preflight.value.storage,true);
      assert.ok(stage.runtimeRoles.some(row=>row.kind==='host')&&stage.runtimeRoles.some(row=>row.kind==='core'&&row.port>0));
    }
    assert.deepEqual(stage.requests.map(row=>row.kind),ROUTES);for(const row of stage.requests)assertProbe(row,isDisabled);
    const snapshot=stage.ciphertext;assert.equal(snapshot.status,'PASS_READ_ONLY_CIPHERTEXT_SNAPSHOT');assert.equal(snapshot.databaseUnchangedDuringRead,true);
    assert.equal(snapshot.decryptionExecuted,false);assert.equal(snapshot.credentials.length,2);assert.deepEqual(snapshot.credentials,before.ciphertext.credentials);
    for(const witness of [stage.independentBefore,stage.independentAfter]) {
      assert.equal(witness.roles.length,1);const role=witness.roles[0];assert.equal(role.kind,'independent-vless-peer');assert.equal(role.observation.status,'same-running');
      assert.equal(role.pid,report.fixtureProcesses[0].pid);assert.equal(role.parentPid,witness.sentinel.ownerPid);assert.match(role.start,/^[1-9][0-9]*$/);peerStarts.push(role.start);
      assert.equal(witness.sentinel.payloadBytes,1024);
    }
  }
  assert.equal(new Set(peerStarts).size,1);assert.equal(report.fixtureProcesses.length,1);const peer=report.fixtureProcesses[0];
  assert.equal(peer.stopped,true);assert.equal(peer.credentialInArgvOrEnv,false);assert.equal(peer.credentialInOutput,false);
  assert.equal(report.fixtureReclamation.confirmed,true);assert.deepEqual(report.cleanupErrors,[]);
  assert.deepEqual(report.packageInventories.before,report.packageInventories.after,'Complete B/D directories changed');
  assert.equal(report.sourceGuardsVerified,true);
  return {status:'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP',stages:3,publicRouteProbes:12,realAuthenticatedSuccesses:9,explicitPolicyRefusals:3,
    ciphertextScope:'Supplementary only for this scenario without secret writes; real authenticated requests remain the credential oracle',installerSemverUpgradeTested:false};
}
