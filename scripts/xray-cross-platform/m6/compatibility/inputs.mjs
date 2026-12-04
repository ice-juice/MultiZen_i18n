/** Complete-package identity and public-state comparison for the Windows T14 cycle. */
import assert from 'node:assert/strict';
import {readFile,mkdir,realpath,lstat,writeFile} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {dirname,join,resolve,relative,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {runtimeVerifier,ordinaryFile,hashFile,desktopRoot,projectRoot,inside} from '../../m4/product/support.mjs';
export const compatibilityRoot=dirname(fileURLToPath(import.meta.url));
export const BASELINE_LOCAL='47a84bde5b8dc83344e857e4aae5f9ca5b555e57';
export const BASELINE_REMOTE='6ff86bcc19811531477c9e3edd3fbfb38cb40ca69e7bfe8b93ae56d6250a06ee';
export const BASELINE_RUNTIME='a9175036f4db3a36d2481885b75cf16256e20ff1';
export const HISTORICAL={executableSha256:'4e0311e07df2ccbf95e4f57717f477a2bcd25505128c9f0dc738fb5a172e432c',
  appAsarSha256:'064d66bf4076f35f18bf2ef5c51c0aa1409a25f4b23b854376e94f8006822e4b',
  mainSha256:'89036ffeaa6175910f37bde78f099e55cc9f67929fa056fe437a246b39fdd1d7',
  coreSha256:'1ca7a2cf61ba2c5d20b21a80d405b57933939751081cb289f07bd8ddf7cc3185',
  hostSha256:'4f589a136ef88fc1e3bca9a3d54887be92fd5f3b4b290074332a383d0b19175e'};
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const required=requireName=>createRequire(join(desktopRoot,'package.json'))(requireName);
export function packagedMetadata(asarPath) {
  const asar=required('@electron/asar'),archive=resolve(asarPath);
  // NSIS replaces A/B at the same path. ASAR caches its header by path while
  // reading payload bytes from disk, so every inspection needs a fresh header.
  asar.uncache(archive);
  try {
    const metadata=JSON.parse(asar.extractFile(archive,'package.json').toString('utf8'));
    const main=String(metadata.main??'').replace(/^\.\//,'');
    assert.ok(main&&!main.startsWith('/')&&!main.includes('..')&&!main.includes('\\'),'Unsafe packaged main path');
    // @electron/asar's filesystem lookup uses the native path separator.
    return {metadata,main,mainSha256:digest(asar.extractFile(archive,main.split('/').join(sep)))};
  } finally {asar.uncache(archive);}
}
export async function inspectWindowsPackage(input,stage) {
  const executable=await ordinaryFile(resolve(input)),resources=await realpath(join(dirname(executable),'resources'));
  const asarPath=await ordinaryFile(join(resources,'app.asar'));
  const {metadata,mainSha256}=packagedMetadata(asarPath);
  const verify=await runtimeVerifier(stage),runtimeDirectory=join(resources,'xray'),assets=await verify(runtimeDirectory,{platform:'win32',arch:'x64'});
  const schema=assets.manifestSchemaVersion,manifestName=schema===2?'manifest.runtime.json':'manifest.json';
  const manifest=JSON.parse(await readFile(join(runtimeDirectory,manifestName),'utf8'));
  const sqlite=join(resources,'app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node');
  await ordinaryFile(sqlite);
  const evidence={platformKey:'win32-x64',version:metadata.version,productName:metadata.productName??metadata.name,
    executableSha256:await hashFile(executable),appAsarSha256:await hashFile(asarPath),mainSha256,
    coreSha256:assets.coreSha256,hostSha256:assets.hostSha256,packagedSqliteSha256:await hashFile(sqlite),manifestSchemaVersion:schema,
    manifestSha256:await hashFile(join(runtimeDirectory,manifestName)),hostIntegritySha256:schema===1?await hashFile(join(runtimeDirectory,'host-integrity.json')):null,
    runtimeVersion:assets.version,entryProtocol:assets.entryProtocol,hostProtocolVersion:assets.hostProtocolVersion,
    manifestSourceCommit:schema===2?manifest.sourceCommit:null};
  return {executable,resources,assets,evidence};
}
export function validateBinding(role,actual,receipt) {
  assert.equal(actual.platformKey,'win32-x64');assert.equal(actual.productName,'MultiZen');
  if(role==='baseline'&&receipt.kind==='HISTORICAL_VERIFIED_WINDOWS_0_4_6') {
    assert.equal(actual.version,'0.4.6');assert.equal(actual.manifestSchemaVersion,1);
    for(const [key,value]of Object.entries(HISTORICAL))assert.equal(actual[key],value,'Historical package differs: '+key);
    assert.equal(receipt.runtimeSourceCommit,BASELINE_RUNTIME);
  }else if(role==='baseline') {
    assert.equal(receipt.kind,'M6_GENUINE_BASELINE_SOURCE_BUILD');assert.equal(receipt.status,'PASS_BASELINE_SOURCE_PACKAGE');
    assert.ok([BASELINE_LOCAL,BASELINE_REMOTE].includes(receipt.sourceCommit));assert.equal(receipt.sourceCodeUnchanged,true);
    assert.match(receipt.sourceArchiveSha256,/^[a-f0-9]{64}$/);assert.equal(actual.manifestSchemaVersion,1);
    assert.deepEqual(actual,receipt.package,'Source-build package receipt differs');
  }else {
    assert.equal(role,'candidate');assert.equal(actual.manifestSchemaVersion,2);
    for(const key of ['executableSha256','appAsarSha256','coreSha256','hostSha256','packagedSqliteSha256'])assert.equal(actual[key],receipt[key],'Candidate receipt differs: '+key);
    assert.equal(actual.manifestSha256,receipt.runtimeManifestSha256);assert.equal(actual.manifestSourceCommit,receipt.sourceCommit);
    assert.match(receipt.sourceCommit,/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
  }
}
export function assertDistinctPackages(a,b) {
  assert.equal(a.role,'baseline');assert.equal(b.role,'candidate');
  assert.equal(a.package.manifestSchemaVersion,1);assert.equal(b.package.manifestSchemaVersion,2);
  assert.notEqual(a.package.appAsarSha256,b.package.appAsarSha256,'The same package cannot impersonate an upgrade');
  assert.notEqual(a.package.mainSha256,b.package.mainSha256,'Version metadata alone cannot establish different runtime code');
  assert.notEqual(a.provenance.sourceCommit,b.provenance.sourceCommit);
}
export function stableState({nodes,instances,proxies,profiles,settings}) {
  const sort=values=>values.sort((a,b)=>a.id.localeCompare(b.id));
  return {
    nodes:sort(nodes.map(({id,name,revision,type,host,port,hasAuth,vless})=>({id,name,revision,type,host,port,hasAuth,vless}))),
    instances:sort(instances.map(({id,name,proxyId,revision,enabled})=>({id,name,proxyId,revision,enabled}))),
    proxies:sort(proxies.map(({id,name,revision,type,host,port,hasAuth})=>({id,name,revision,type,host,port,hasAuth}))),
    profiles:sort(profiles.map(({id,name,engine,network})=>({id,name,engine,network}))),
    settings:{appProxyMode:settings.appProxyMode,appXrayInstanceId:settings.appXrayInstanceId,appProxyId:settings.appProxyId},
  };
}
export function assertRoundTripStages(stages) {
  assert.deepEqual(stages.map(value=>value.name),['A-create','B-upgrade-data','A-rollback-data']);
  assert.deepEqual(stages.map(value=>value.packageRole),['baseline','candidate','baseline']);
  assert.deepEqual(stages[0].package,stages[2].package,'Rollback did not return to the exact original package');
  const expected=stages[0].savedState,data=stages[0].isolation.userData;
  for(const stage of stages) {
    assert.equal(stage.result,'PASS_APPLICATION_STAGE');assert.deepEqual(stage.savedState,expected);
    assert.equal(stage.isolation.userData,data);assert.equal(stage.isolation.userDataVerified,true);assert.equal(stage.isolation.sessionDataVerified,true);
    assert.equal(stage.applicationCleanup?.confirmed,true);assert.notEqual(stage.applicationCleanup.forced,true);
    assert.equal(stage.runtimeCleanup?.confirmed,true);assert.equal(stage.packageUnchanged,true);assert.deepEqual(stage.cleanupErrors,[]);
    assert.ok(stage.runtimeRoles.some(value=>value.kind==='host')&&stage.runtimeRoles.some(value=>value.kind==='core'));
    assert.deepEqual(stage.requests.map(value=>value.kind),['xray','chain','app','ordinary']);
    for(const request of stage.requests) {
      assert.equal(request.geoIp,'192.0.2.44');assert.ok(request.controlledGeoHits>0);
      assert.equal(request.xrayPeerRequests>0,request.kind!=='ordinary');
      assert.equal(request.authenticatedExitRequests>0,['chain','ordinary'].includes(request.kind));
    }
    assert.ok(stage.runtimeCleanup.roles.every(role=>['missing','different','same-stopped'].includes(role.observation.status)&&(!role.port||role.portBindable===true)));
    assert.ok(stage.independentAfter.roles.every(role=>role.observation.status==='same-running'));assert.equal(stage.independentAfter.sentinel.payloadBytes,1024);
  }
  assert.equal(new Set(stages.map(value=>value.generation)).size,3,'A cold launch reused a prior generation');
}
export async function bindInput({role,executable,receiptPath,output,historical=false}) {
  assert.ok(['baseline','candidate'].includes(role));
  const destination=resolve(output);assert.ok(inside(compatibilityRoot,destination),'Input receipt must remain under the compatibility workspace');
  await mkdir(dirname(destination),{recursive:true});const stage=join(compatibilityRoot,'.runtime/input-inspection',randomUUID());await mkdir(stage,{recursive:true});
  const observed=await inspectWindowsPackage(executable,stage);
  const receipt=historical?{kind:'HISTORICAL_VERIFIED_WINDOWS_0_4_6',runtimeSourceCommit:BASELINE_RUNTIME,sourceCommit:BASELINE_LOCAL}:
    JSON.parse(await readFile(resolve(receiptPath),'utf8'));
  validateBinding(role,observed.evidence,receipt);
  const result={schemaVersion:1,kind:'M6_COMPLETE_APPLICATION_INPUT',role,executable:observed.executable,package:observed.evidence,
    provenance:{kind:receipt.kind??'M4_CANDIDATE_RECEIPT',sourceCommit:receipt.sourceCommit,runtimeSourceCommit:receipt.runtimeSourceCommit??receipt.sourceCommit,
      receiptSha256:historical?digest(JSON.stringify(HISTORICAL)):await hashFile(resolve(receiptPath)),
      receiptPath:historical?null:resolve(receiptPath),
      sourceCodeUnchanged:receipt.sourceCodeUnchanged??null,sourceArchiveSha256:receipt.sourceArchiveSha256??null},
    observedAt:new Date().toISOString(),scope:'Read-only complete package binding; application not launched or installed'};
  await writeFile(destination,JSON.stringify(result,null,2)+'\n');return result;
}
export async function readBoundInput(path,stage) {
  const input=JSON.parse(await readFile(resolve(path),'utf8'));assert.equal(input.kind,'M6_COMPLETE_APPLICATION_INPUT');assert.equal(input.schemaVersion,1);
  assert.ok(['baseline','candidate'].includes(input.role));
  const product=await inspectWindowsPackage(input.executable,stage);assert.deepEqual(product.evidence,input.package,'Bound package bytes changed');
  if(input.provenance.kind!=='HISTORICAL_VERIFIED_WINDOWS_0_4_6') {
    assert.ok(typeof input.provenance.receiptPath==='string'&&inside(projectRoot,resolve(input.provenance.receiptPath)),'Build provenance must be a task-owned repository receipt');
    assert.equal(await hashFile(input.provenance.receiptPath),input.provenance.receiptSha256,'Build provenance changed');
    validateBinding(input.role,product.evidence,JSON.parse(await readFile(input.provenance.receiptPath,'utf8')));
  }
  if(input.role==='baseline') {
    assert.ok([BASELINE_LOCAL,BASELINE_REMOTE].includes(input.provenance.sourceCommit));
    if(input.provenance.kind==='HISTORICAL_VERIFIED_WINDOWS_0_4_6')validateBinding('baseline',input.package,{kind:input.provenance.kind,runtimeSourceCommit:input.provenance.runtimeSourceCommit});
    else {assert.equal(input.provenance.kind,'M6_GENUINE_BASELINE_SOURCE_BUILD');assert.equal(input.provenance.sourceCodeUnchanged,true);assert.match(input.provenance.sourceArchiveSha256,/^[a-f0-9]{64}$/);}
  } else assert.equal(input.provenance.sourceCommit,input.package.manifestSourceCommit);
  return {input,product,inputSha256:await hashFile(resolve(path))};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const {values}=parseArgs({strict:true,options:{role:{type:'string'},executable:{type:'string'},receipt:{type:'string'},output:{type:'string'},historical:{type:'boolean'}}});
  assert.ok(values.role&&values.executable&&values.output&&(values.historical||values.receipt),'Required: --role --executable --output and --historical or --receipt');
  const result=await bindInput({role:values.role,executable:values.executable,receiptPath:values.receipt,output:values.output,historical:values.historical});
  console.log(JSON.stringify({status:'BOUND_NOT_EXECUTED',role:result.role,version:result.package.version,asar:result.package.appAsarSha256,source:result.provenance.sourceCommit}));
}
