/** KF02 native A application readiness only. Never saves compatibility/business data. */
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFile,writeFile,mkdir,realpath} from 'node:fs/promises';
import {join,dirname,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {bounded,digest,safeEnvironment} from './mac-keychain-compile.mjs';
import {assertRealStorageLaunch} from './mac-storage-diagnostics.mjs';
import {validateFaultConfig} from './keychain-fault-contract.mjs';
const here=dirname(fileURLToPath(import.meta.url));
export async function main(configPath){
  assert.equal(process.platform,'darwin');assert.equal(process.argv.length,3);
  const config=JSON.parse(await readFile(configPath)),{paths}=validateFaultConfig(config,here);
  assert.equal(config.fault.caseId,'KF02-worker-native-ready');assert.equal(resolve(configPath),join(paths.run,'config.json'));
  assert.equal(process.getuid(),config.uid);assert.equal(await realpath(process.execPath),config.nodeExecutable);
  assert.equal(digest(await readFile(config.nodeExecutable)),config.fault.nodeSha256);
  const product=config.bundles.find(row=>row.role==='A');assert.ok(product);
  const output=join(paths.run,'probe-0-A.json'),data=join(paths.run,'fault-probe-data-A');await mkdir(data,{mode:0o700});
  await writeFile(join(data,'settings.json'),JSON.stringify({uiLanguage:'zh-CN',startupInitialized:true,closeToTray:false,autoUpdate:false,
    engineAutoUpdate:false,usageReporting:false,mcpHttpEnabled:false,appProxyMode:'direct'}),{flag:'wx',mode:0o600});
  const report={schemaVersion:1,status:'RUNNING',role:'A',actors:[],businessDataSaved:false,requestCount:0,cleanup:{confirmed:false},...config.context};
  const save=()=>writeFile(output,JSON.stringify(report,null,2)+'\n',{mode:0o600});await writeFile(output,JSON.stringify(report)+'\n',{flag:'wx',mode:0o600});
  const inspect=async pid=>{assert.equal(digest(await readFile(join(paths.run,'mac-keychain-fixture'))),config.helperSha256);
    const result=await bounded(join(paths.run,'mac-keychain-fixture'),['process',String(pid)],{timeout:5000,cwd:paths.run});assert.equal(result.code,0);return JSON.parse(result.stdout);};
  const timed=async(p,ms,label)=>{let timer;try{return await Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label)),ms);})]);}finally{clearTimeout(timer);}};
  let app,mainActor;
  try{
    const {_electron}=await import(pathToFileURL(join(config.projectRoot,'apps/desktop/node_modules/playwright-core/index.mjs')));
    app=await _electron.launch({executablePath:product.executable,args:[],cwd:join(config.projectRoot,'apps/desktop'),
      env:{...safeEnvironment(),MULTIZEN_USER_DATA_DIR:data,MULTIZEN_NO_TELEMETRY:'1',MULTIZEN_SKIP_ENGINE_BOOTSTRAP:'1'},timeout:60000});
    mainActor=await inspect(app.process().pid);assert.equal(mainActor.status,'running');assert.equal(mainActor.executable,product.executable);
    await app.context().route(/^https?:/,route=>route.abort());await timed(app.firstWindow(),20000,'FAULT_FIRST_WINDOW_TIMEOUT');
    const identity=await timed(app.evaluate(({app})=>({pid:process.pid,uid:process.getuid(),euid:process.geteuid(),platform:process.platform,arch:process.arch,
      electron:process.versions.electron,modules:process.versions.modules,userData:app.getPath('userData'),sessionData:app.getPath('sessionData'),
      applicationName:app.getName(),packaged:app.isPackaged,switches:{mockKeychain:app.commandLine.hasSwitch('use-mock-keychain'),
        passwordStorePresent:app.commandLine.hasSwitch('password-store'),passwordStoreValue:app.commandLine.getSwitchValue('password-store')}})),5000,'FAULT_IDENTITY_TIMEOUT');
    assert.equal(identity.pid,mainActor.pid);assert.equal(identity.uid,config.uid);assert.equal(identity.euid,config.uid);assert.equal(identity.platform,'darwin');
    assert.equal(identity.arch,process.arch);assert.equal(identity.electron,'33.4.11');assert.equal(identity.modules,'130');assert.equal(identity.packaged,true);
    assert.equal(identity.applicationName,'MultiZen');assert.equal(await realpath(identity.userData),data);assert.equal(await realpath(identity.sessionData),data);
    assertRealStorageLaunch(app.process().spawnargs,identity.switches);report.identity=identity;report.mockKeychain=false;report.passwordStorePresent=false;
    report.requestCount=1;report.storageOutcome='PENDING';await save();
    const storage=await timed(app.evaluate(({safeStorage},nonce)=>{const available=safeStorage.isEncryptionAvailable();if(!available)return {available,roundtrip:false};
      const encrypted=safeStorage.encryptString(nonce);return {available,roundtrip:safeStorage.decryptString(encrypted)===nonce,encryptedBytes:encrypted.length};},randomBytes(32).toString('hex')),10000,'FAULT_SAFESTORAGE_TIMEOUT');
    assert.equal(storage.available,true);assert.equal(storage.roundtrip,true);assert.ok(storage.encryptedBytes>0);report.storageOutcome='RETURNED';report.storage=storage;
    const rows=[],pending=[{pid:mainActor.pid,parent:process.pid}],seen=new Set();
    while(pending.length){const {pid,parent}=pending.pop();assert.ok(!seen.has(pid)&&seen.size<128);seen.add(pid);const actor=await inspect(pid);
      assert.equal(actor.status,'running');assert.equal(actor.uid,config.uid);assert.equal(actor.ppid,parent);rows.push(actor);
      pending.push(...actor.children.map(child=>({pid:child,parent:pid})));}
    report.actors=rows;report.status='PAUSED_NATIVE_APPLICATION';await save();
    await writeFile(join(paths.run,'fault-worker-ready.json'),JSON.stringify({schemaVersion:1,status:report.status,nonce:config.fault.nonce,
      configSha256:config.configSha256ForHooks,actors:rows,businessDataSaved:false})+'\n',{flag:'wx',mode:0o600});
    // No further launch/evaluate/storage work. The owner independently journals and checks the tree.
    await wait(45000);throw Error('FAULT_WORKER_CHECKPOINT_TIMEOUT');
  }catch(error){report.status='FAIL';report.error=String(error.message).slice(0,160);if(report.storageOutcome==='PENDING')report.storageOutcome='UNKNOWN';throw error;}
  finally{if(app){try{await timed(app.close(),10000,'FAULT_APPLICATION_CLOSE_TIMEOUT');report.cleanup.confirmed=true;}catch{report.cleanup.confirmed=false;}}await save();}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))try{await main(process.argv[2]);}catch(error){console.error(JSON.stringify({status:'FAIL',error:String(error.message).slice(0,160)}));process.exitCode=1;}
