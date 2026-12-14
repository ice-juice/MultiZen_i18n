import test from 'node:test';
import assert from 'node:assert/strict';
import {validateInstalledCycle,STAGES} from './runtime-contract.mjs';
const routes=['xray','chain','app','ordinary'];
function fixture(){
  const account={sidSha256:'sid',profileSha256:'profile'},ids={nodeId:'node',proxyId:'proxy',enabledId:'on',disabledId:'off',profiles:routes.map(kind=>({kind,id:kind}))};
  const state={nodes:[{id:'node',hasAuth:true}],proxies:[{id:'proxy',hasAuth:true}],instances:[{id:'on',proxyId:'node',enabled:true},{id:'off',proxyId:'node',enabled:false}],
    settings:{appProxyMode:'xray',appXrayInstanceId:'on'},references:[{id:'on',references:[{id:'xray'},{id:'chain'}]},{id:'off',references:[]}],
    profiles:routes.map(id=>({id,network:({xray:{version:1,mode:'xray',instanceId:'on'},chain:{version:1,mode:'chain',upstream:{source:'xray',instanceId:'on'},exitProxyId:'proxy'},app:{version:1,mode:'app'},ordinary:{version:1,mode:'profile',proxyId:'proxy'}})[id]}))};
  const witness={roles:[{pid:10,start:'100',observation:{status:'same-running'}}],sentinel:{payloadBytes:1024}};
  return {kind:'M6_WINDOWS_INSTALLED_SEMVER_ROUNDTRIP',platformKey:'win32-x64',sourceCommit:'b'.repeat(64),result:'PASS_WINDOWS_MANUAL_NSIS_SEMVER_ROUNDTRIP',
    inputs:{baseline:{provenance:{sourceCommit:'6ff86bcc19811531477c9e3edd3fbfb38cb40ca69e7bfe8b93ae56d6250a06ee'}},candidate:{package:{version:'0.4.7'},provenance:{sourceCommit:'b'.repeat(64)}}},
    fixtureIds:ids,admission:{account,protectionModifiedByHarness:false},automaticUpdateExecuted:false,otherPlatformsAccepted:false,dataReusedWithoutReset:true,databaseEditedByHarness:false,
    fixtureProcesses:[{pid:10,stopped:true}],fixtureReclamation:{confirmed:true,roles:[{portBindable:true}]},cleanupErrors:[],
    installationFinal:{status:'PASS_WINDOWS_NSIS_INSTALLER_BYTES_RESTORED',originalBRestored:true},
    installations:STAGES.map((stage,index)=>({stage,status:'PASS_REAL_NSIS_TRANSITION',toVersion:index%2?'0.4.7':'0.4.6',installer:{sha256:index%2?'B':'A'},
      protectionModifiedByHarness:false,process:{exitCode:0,timedOut:false,cleanupConfirmed:true}})),
    stages:STAGES.map((name,index)=>({name,packageRole:index%2?'candidate':'baseline',package:{version:index%2?'0.4.7':'0.4.6',mainSha256:index%2?'mainB':'mainA',appAsarSha256:index%2?'asarB':'asarA'},
      result:'PASS_APPLICATION_STAGE',savedState:structuredClone(state),isolation:{userData:'one-owned-data',applicationExecutable:'one-installed-path',userDataVerified:true,sessionDataVerified:true,userProfilesReused:false},
      runtime:{electron:'33.4.11',modules:'130'},storageAvailable:true,account:structuredClone(account),applicationSidSha256:'sid',preflight:{integrity:true,storage:true},
      credentialReadbackAbsent:true,packageUnchanged:true,generation:'generation'+index,applicationCleanup:{confirmed:true},runtimeCleanup:{confirmed:true},cleanupErrors:[],pageErrors:[],
      requests:routes.map(kind=>({kind,geoIp:'192.0.2.44',controlledGeoHits:1,xrayPeerRequests:kind==='ordinary'?0:1,authenticatedExitRequests:['chain','ordinary'].includes(kind)?1:0})),
      ciphertext:{status:'PASS_READ_ONLY_CIPHERTEXT_SNAPSHOT',databaseUnchangedDuringRead:true,decryptionExecuted:false,credentials:[{id:'node',hash:'a'},{id:'proxy',hash:'b'}]},
      independentBefore:structuredClone(witness),independentAfter:structuredClone(witness)}))};
}
test('four real-install and application oracles grant only native Windows manual NSIS scope',()=>{
  const result=validateInstalledCycle(fixture());assert.equal(result.realAuthenticatedRequests,16);assert.equal(result.automaticUpdateExecuted,false);
  assert.equal(result.otherPlatformsAccepted,false);assert.equal(result.minimumOsValidationComplete,false);assert.equal(result.publicationAuthorized,false);
});
test('partial cycles, renamed versions, changed SID/data, altered protection, failed cleanup or missing B restoration fail',()=>{
  const changes=[r=>r.stages.pop(),r=>r.installations.pop(),r=>r.installations[2].installer.sha256='another A',r=>r.stages[1].package.version='0.4.6',
    r=>r.stages[1].package.mainSha256='mainA',r=>r.stages[1].account.sidSha256='other',r=>r.stages[2].applicationSidSha256='other',
    r=>r.stages[2].isolation.userData='reset',r=>r.stages[2].isolation.applicationExecutable='directory swap',
    r=>r.stages[1].savedState.instances[0].enabled=false,r=>r.stages[2].ciphertext.credentials[0].hash='rewritten',r=>r.stages[2].requests[1].authenticatedExitRequests=0,
    r=>r.installations[1].process.exitCode=1,r=>r.installations[2].protectionModifiedByHarness=true,r=>r.stages[2].applicationCleanup.forced=true,
    r=>r.fixtureReclamation.roles[0].portBindable=false,r=>r.installationFinal.originalBRestored=false,r=>r.automaticUpdateExecuted=true,r=>r.otherPlatformsAccepted=true];
  for(const [i,change]of changes.entries()){const value=fixture();change(value);assert.throws(()=>validateInstalledCycle(value),'mutation '+i);}
});
test('later stable candidate versions still require both exact upgrade and restore transitions',()=>{
  const value=fixture();value.inputs.candidate.package.version='0.4.8';
  for(const index of [1,3]){value.stages[index].package.version='0.4.8';value.installations[index].toVersion='0.4.8';}
  assert.deepEqual(validateInstalledCycle(value).versions,['0.4.6','0.4.8','0.4.6','0.4.8']);
  value.installations[3].toVersion='0.4.7';assert.throws(()=>validateInstalledCycle(value));
});
