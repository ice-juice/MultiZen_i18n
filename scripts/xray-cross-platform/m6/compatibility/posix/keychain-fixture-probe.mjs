/** One exact packaged application's real safeStorage; no business data is saved. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile, mkdir, realpath } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bounded, digest, safeEnvironment } from './mac-keychain-compile.mjs';
import { assertRealStorageLaunch } from './mac-storage-diagnostics.mjs';
const [configPath,role,output]=process.argv.slice(2),config=JSON.parse(await readFile(configPath,'utf8'));
assert.equal(process.platform,'darwin');assert.equal(process.getuid(),config.uid);assert.ok(['A','B','D'].includes(role));
assert.equal(resolve(configPath),join(config.runDirectory,'config.json'));assert.equal(dirname(output),config.runDirectory);
const product=config.bundles.find(x=>x.role===role);assert.ok(product);
const data=join(config.runDirectory,'probe-data-'+role+'-'+randomBytes(6).toString('hex'));await mkdir(data,{mode:0o700});
await writeFile(join(data,'settings.json'),JSON.stringify({uiLanguage:'zh-CN',startupInitialized:true,closeToTray:false,autoUpdate:false,
  engineAutoUpdate:false,usageReporting:false,mcpHttpEnabled:false,appProxyMode:'direct'}),{flag:'wx',mode:0o600});
const report={schemaVersion:1,status:'RUNNING',role,requestCount:0,cleanup:{confirmed:false},actors:[],businessDataSaved:false,
  sourceCommit:config.context.sourceCommit,platformKey:config.context.platformKey,runId:config.context.runId,runAttempt:config.context.runAttempt};
const save=()=>writeFile(output,JSON.stringify(report,null,2)+'\n',{mode:0o600});await save();
let app,main,failed=false;
const timed=(p,ms,label)=>{let t;return Promise.race([p,new Promise((_,reject)=>{t=setTimeout(()=>reject(Error(label)),ms);})]).finally(()=>clearTimeout(t));};
const inspect=async pid=>{const r=await bounded(join(config.runDirectory,'mac-keychain-fixture'),['process',String(pid)],{timeout:5000,cwd:config.runDirectory});assert.equal(r.code,0);return JSON.parse(r.stdout);};
async function capture() {
  if(!main)return;
  const pending=[{pid:main.pid,parent:null}],seen=new Set(),rows=new Map(report.actors.map(x=>[x.pid+':'+x.start,x]));
  while(pending.length){const {pid,parent}=pending.pop();if(seen.has(pid))continue;seen.add(pid);assert.ok(seen.size<128);
    const actor=await inspect(pid);if(actor.status==='absent')continue;if(parent!==null)assert.equal(actor.ppid,parent);
    if(pid===main.pid){assert.equal(actor.start,main.start);assert.equal(actor.executable,product.executable);}
    assert.equal(actor.uid,config.uid);rows.set(actor.pid+':'+actor.start,actor);
    pending.push(...actor.children.map(child=>({pid:child,parent:pid})));}
  report.actors=[...rows.values()];await save();
}
try {
  const {_electron}=await import(pathToFileURL(join(config.projectRoot,'apps/desktop/node_modules/playwright-core/index.mjs')));
  const env={...safeEnvironment(),MULTIZEN_USER_DATA_DIR:data,MULTIZEN_NO_TELEMETRY:'1',MULTIZEN_SKIP_ENGINE_BOOTSTRAP:'1'};
  app=await _electron.launch({executablePath:product.executable,args:[],cwd:join(config.projectRoot,'apps/desktop'),env,timeout:60000});
  main=await inspect(app.process().pid);assert.equal(main.status,'running');assert.equal(main.executable,product.executable);await capture();
  await app.context().route(/^https?:/,route=>route.abort());await timed(app.firstWindow(),20000,'FIRST_WINDOW_TIMEOUT');
  const identity=await timed(app.evaluate(({app})=>({pid:process.pid,uid:process.getuid(),euid:process.geteuid(),home:process.env.HOME,
    platform:process.platform,arch:process.arch,electron:process.versions.electron,modules:process.versions.modules,
    userData:app.getPath('userData'),sessionData:app.getPath('sessionData'),applicationName:app.getName(),packaged:app.isPackaged,
    switches:{mockKeychain:app.commandLine.hasSwitch('use-mock-keychain'),passwordStorePresent:app.commandLine.hasSwitch('password-store'),passwordStoreValue:app.commandLine.getSwitchValue('password-store')}})),5000,'PURE_IDENTITY_TIMEOUT');
  assert.equal(identity.pid,main.pid);assert.equal(identity.uid,config.uid);assert.equal(identity.euid,config.uid);assert.equal(identity.home,process.env.HOME);
  assert.equal(identity.platform,'darwin');assert.equal(identity.arch,process.arch);assert.equal(identity.electron,'33.4.11');assert.equal(identity.modules,'130');
  assert.equal(identity.packaged,true);assert.equal(identity.applicationName,'MultiZen');assert.equal(await realpath(identity.userData),data);assert.equal(await realpath(identity.sessionData),data);
  assertRealStorageLaunch(app.process().spawnargs,identity.switches);
  Object.assign(report,{mockKeychain:false,passwordStorePresent:false,identity:{...identity,home:undefined,homeSha256:digest(identity.home)}});
  report.requestCount=1;report.storageOutcome='PENDING';await save();
  const result=await timed(app.evaluate(({safeStorage},nonce)=>{
    const available=safeStorage.isEncryptionAvailable();if(!available)return {available,roundtrip:false};
    const encrypted=safeStorage.encryptString(nonce);return {available,roundtrip:safeStorage.decryptString(encrypted)===nonce,encryptedBytes:encrypted.length};
  },randomBytes(32).toString('hex')),10000,'SAFESTORAGE_TIMEOUT');
  report.storageOutcome='RETURNED';report.storage=result;assert.equal(result.available,true);assert.equal(result.roundtrip,true);assert.ok(result.encryptedBytes>0);
  await capture();report.status='PASS_REAL_SAFESTORAGE';
}catch(error){failed=true;report.status='FAIL';report.error=String(error.message).slice(0,200);if(report.storageOutcome==='PENDING')report.storageOutcome='UNKNOWN';}
finally{
  try {
    if(app){await capture();await timed(app.close(),10000,'APPLICATION_CLOSE_TIMEOUT');}
    for(const actor of report.actors){const current=await inspect(actor.pid);assert.ok(current.status==='absent'||current.start!==actor.start,'APPLICATION_ACTOR_STILL_RUNNING');}
    assert.ok(main,'APPLICATION_IDENTITY_NEVER_OBSERVED');report.cleanup.confirmed=true;
  }catch(error){failed=true;report.status='FAIL';report.cleanup.error=String(error.message).slice(0,200);}
  await save();
}
if(failed)process.exit(1);
