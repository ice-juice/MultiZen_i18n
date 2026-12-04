import test from 'node:test';
import assert from 'node:assert/strict';
import {assertDistinctPackages,assertRoundTripStages,stableState,validateBinding,packagedMetadata,compatibilityRoot,HISTORICAL,BASELINE_LOCAL,BASELINE_RUNTIME} from './inputs.mjs';
import {mkdir,writeFile,readFile,copyFile,mkdtemp,rm,realpath} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {createHash,randomUUID} from 'node:crypto';
import {desktopRoot} from '../../m4/product/support.mjs';
test('a version-only repack cannot stand in for a second runtime package',()=>{
  const a={role:'baseline',package:{manifestSchemaVersion:1,appAsarSha256:'a',mainSha256:'m'},provenance:{sourceCommit:BASELINE_LOCAL}};
  const b={role:'candidate',package:{manifestSchemaVersion:2,appAsarSha256:'b',mainSha256:'m'},provenance:{sourceCommit:'new'}};
  assert.throws(()=>assertDistinctPackages(a,b),/metadata alone/);b.package.mainSha256='n';assertDistinctPackages(a,b);
  b.package.appAsarSha256='a';assert.throws(()=>assertDistinctPackages(a,b),/same package/);
});
test('historical baseline requires the exact delivered code and complete tuple, not its version name',()=>{
  const value={platformKey:'win32-x64',productName:'MultiZen',version:'0.4.6',manifestSchemaVersion:1,...HISTORICAL};
  const receipt={kind:'HISTORICAL_VERIFIED_WINDOWS_0_4_6',runtimeSourceCommit:BASELINE_RUNTIME};validateBinding('baseline',value,receipt);
  for(const key of Object.keys(HISTORICAL))assert.throws(()=>validateBinding('baseline',{...value,[key]:'changed'},receipt));
});
test('stable comparison retains routing, revision and enable intent while excluding fresh process state',()=>{
  const sample={nodes:[{id:'n',name:'node',revision:1,type:'vless',host:'127.0.0.1',port:1000,hasAuth:true,vless:{security:'tls'}}],
    instances:[{id:'i',name:'instance',proxyId:'n',revision:1,enabled:true,status:'ready',pid:55,port:1234,generation:'first'}],
    proxies:[],profiles:[{id:'p',name:'env',engine:'cloakbrowser',network:{version:1,mode:'xray',instanceId:'i'},updatedAt:'before'}],
    settings:{appProxyMode:'xray',appXrayInstanceId:'i',appProxyId:''}};
  const next=structuredClone(sample);next.instances[0].pid=99;next.instances[0].generation='second';next.profiles[0].updatedAt='after';
  assert.deepEqual(stableState(sample),stableState(next));
  next.instances[0].enabled=false;assert.notDeepEqual(stableState(sample),stableState(next));
  next.instances[0].enabled=true;next.profiles[0].network={version:1,mode:'direct'};assert.notDeepEqual(stableState(sample),stableState(next));
});
test('a small real ASAR resolves the unchanged portable main entry on the native host without executing it',async()=>{
  const root=join(compatibilityRoot,'.runtime/input-test',randomUUID()),app=join(root,'app');await mkdir(join(app,'out/main'),{recursive:true});
  const source=Buffer.from('throw new Error("This archive fixture must never execute");\n');
  await writeFile(join(app,'package.json'),JSON.stringify({name:'fixture',version:'0.4.6',main:'./out/main/index.js'}));
  await writeFile(join(app,'out/main/index.js'),source);
  const asar=createRequire(join(desktopRoot,'package.json'))('@electron/asar'),path=join(root,'app.asar');await asar.createPackage(app,path);
  const value=packagedMetadata(path);assert.equal(value.metadata.version,'0.4.6');assert.equal(value.mainSha256,createHash('sha256').update(source).digest('hex'));
});

async function replacementArchives(t) {
  const parent=await realpath(tmpdir()),root=await realpath(await mkdtemp(join(parent,'m6-asar-replacement-')));
  t.after(async()=>{assert.equal(dirname(await realpath(root)),parent);await rm(root,{recursive:true,force:true});});
  const asar=createRequire(join(desktopRoot,'package.json'))('@electron/asar'),values={};
  for(const [role,version,main,source]of [
    ['A','0.4.6','out/main/index.js',Buffer.from('A'.repeat(1024))],
    ['B','0.4.7','dist/application/start.js',Buffer.from('S'.repeat(32768))],
  ]) {
    const folder=join(root,'source-'+role);await mkdir(dirname(join(folder,main)),{recursive:true});
    const metadata={name:'nonexecuted-archive-fixture',productName:'MultiZen',version,main:'./'+main};
    await writeFile(join(folder,'package.json'),JSON.stringify(metadata));await writeFile(join(folder,main),source);
    const path=join(root,role+'.asar');await asar.createPackage(folder,path);
    values[role]={path,metadata,main,mainSha256:createHash('sha256').update(source).digest('hex'),bytes:await readFile(path)};
  }
  assert.notEqual(asar.getRawHeader(values.A.path).headerSize,asar.getRawHeader(values.B.path).headerSize);
  return {root,asar,values,current:join(root,'installed-app.asar')};
}
test('same installed path A B A B always reads the current ASAR header, metadata and main bytes',async t=>{
  const {asar,values,current}=await replacementArchives(t);
  // The pinned dependency caches headers by path and rereads data from disk.
  // Demonstrate the actual fault before asking the inspector to handle it.
  await copyFile(values.A.path,current);assert.equal(JSON.parse(asar.extractFile(current,'package.json').toString()).version,'0.4.6');
  await copyFile(values.B.path,current);const stale=asar.extractFile(current,'package.json').toString();
  assert.match(stale,/^S/);assert.throws(()=>JSON.parse(stale),SyntaxError);
  for(const role of ['A','B','A','B']) {
    await copyFile(values[role].path,current);const before=await readFile(current),actual=packagedMetadata(current);
    assert.deepEqual(actual,{metadata:values[role].metadata,main:values[role].main,mainSha256:values[role].mainSha256});
    assert.deepEqual(await readFile(current),before,'Inspection must not mutate the installed archive');
  }
});
test('metadata inspection invalidates only its archive and preserves JSON and main-path failures',async t=>{
  const {root,asar,values,current}=await replacementArchives(t),other=join(root,'other.asar');
  await copyFile(values.A.path,other);asar.extractFile(other,'package.json');
  await copyFile(values.B.path,current);packagedMetadata(current);
  assert.equal(asar.uncache(other),true,'Unrelated archive cache must remain intact');
  assert.equal(asar.uncache(current),false,'The inspected archive must not retain a header for a future overwrite');
  const malformed=join(root,'malformed');await mkdir(malformed);await writeFile(join(malformed,'package.json'),'not valid JSON');
  const invalid=join(root,'invalid.asar');await asar.createPackage(malformed,invalid);await copyFile(invalid,current);
  assert.throws(()=>packagedMetadata(current),SyntaxError);assert.equal(asar.uncache(current),false);
  await writeFile(join(malformed,'package.json'),JSON.stringify({main:'../outside.js'}));await asar.createPackage(malformed,invalid);await copyFile(invalid,current);
  assert.throws(()=>packagedMetadata(current),/Unsafe packaged main path/);
  await copyFile(values.B.path,current);assert.equal(packagedMetadata(current).mainSha256,values.B.mainSha256);
});
test('roundtrip acceptance rejects changed routes, wrong rollback package, missing authenticated traffic or uncertain cleanup',()=>{
  const stages=()=>['A-create','B-upgrade-data','A-rollback-data'].map((name,index)=>({name,packageRole:index===1?'candidate':'baseline',package:{appAsarSha256:index===1?'B':'A'},
    result:'PASS_APPLICATION_STAGE',savedState:{settings:{appProxyMode:'xray',appXrayInstanceId:'i'}},generation:String(index),
    isolation:{userData:'owned-userData',userDataVerified:true,sessionDataVerified:true},applicationCleanup:{confirmed:true},
    runtimeCleanup:{confirmed:true,roles:[{observation:{status:'missing'},port:1234,portBindable:true}]},packageUnchanged:true,cleanupErrors:[],
    runtimeRoles:[{kind:'host'},{kind:'core'}],independentAfter:{roles:[{observation:{status:'same-running'}}],sentinel:{payloadBytes:1024}},
    requests:['xray','chain','app','ordinary'].map(kind=>({kind,geoIp:'192.0.2.44',controlledGeoHits:1,xrayPeerRequests:kind==='ordinary'?0:1,authenticatedExitRequests:['chain','ordinary'].includes(kind)?1:0}))}));
  assertRoundTripStages(stages());
  for(const change of [v=>{v[1].savedState.settings.appProxyMode='direct';},v=>{v[2].package.appAsarSha256='different';},
    v=>{v[1].requests[1].authenticatedExitRequests=0;},v=>{v[1].applicationCleanup.forced=true;},v=>{v[1].runtimeCleanup.roles[0].observation.status='unknown';}]) {
    const value=stages();change(value);assert.throws(()=>assertRoundTripStages(value));
  }
});
