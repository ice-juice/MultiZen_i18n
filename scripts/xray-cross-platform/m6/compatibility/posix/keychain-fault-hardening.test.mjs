/** Targeted ordering/capability tests; no native process, signal or Keychain action. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {crc32} from 'node:zlib';
import {join,resolve,dirname,basename} from 'node:path';
import {mkdtemp,mkdir,writeFile,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {verifyPythonImages,inspectFaultPackage} from './keychain-fault-admission.mjs';
import {inventory,inventoryHash} from './mac-package.mjs';
import {deadlineBudget,assertDirectory} from './keychain-fault-io.mjs';
import {decodeK2aArchive,verifyConfigPlist} from './keychain-fault-archive.mjs';
import {metadataCollector} from './keychain-fault-collection.mjs';
import {normalK2aRaw,context} from './keychain-fault-test-fixture.mjs';
import {freshFaultConfig} from './keychain-fault-ci.mjs';
import {bounded,digest} from './mac-keychain-compile.mjs';
function zipFixture(raw,{rename=name=>name,mode=0o100600}={}){
  const locals=[],centrals=[];let offset=0;
  for(const [name,bytes]of Object.entries(raw)){
    const filename=Buffer.from(rename(name)),local=Buffer.alloc(30),central=Buffer.alloc(46),crc=crc32(bytes);
    local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt32LE(crc,14);local.writeUInt32LE(bytes.length,18);local.writeUInt32LE(bytes.length,22);local.writeUInt16LE(filename.length,26);
    central.writeUInt32LE(0x02014b50);central.writeUInt16LE(0x0314,4);central.writeUInt16LE(20,6);central.writeUInt32LE(crc,16);central.writeUInt32LE(bytes.length,20);central.writeUInt32LE(bytes.length,24);
    central.writeUInt16LE(filename.length,28);central.writeUInt32LE((mode<<16)>>>0,38);central.writeUInt32LE(offset,42);locals.push(local,filename,bytes);centrals.push(central,filename);offset+=local.length+filename.length+bytes.length;
  }
  const directory=Buffer.concat(centrals),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(Object.keys(raw).length,8);end.writeUInt16LE(Object.keys(raw).length,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...locals,directory,end]);
}
test('both exact Python images must match fresh bytes before the caller can execute Python',async()=>{
  const launcher=resolve('fixed-launcher'),runtime=resolve('fixed-runtime'),files=new Map([[launcher,Buffer.from('launcher bytes')],[runtime,Buffer.from('runtime bytes')]]);
  const config={pythonExecutable:launcher,pythonIdentity:{launcher:{path:launcher,sha256:digest(files.get(launcher))},runtime:{path:runtime,sha256:digest(files.get(runtime))}}};
  for(const change of [()=>{},()=>files.set(launcher,Buffer.from('changed launcher')),()=>files.set(runtime,Buffer.from('changed runtime'))]){
    const copy=new Map(files);change();let executed=false;
    const work=async()=>{await verifyPythonImages(config,{canonical:async path=>path,readImage:async path=>files.get(path)});executed=true;};
    if([...files].every(([path,bytes])=>digest(bytes)===config.pythonIdentity[path===launcher?'launcher':'runtime'].sha256))await work();else await assert.rejects(work(),/IMAGE_CHANGED/);
    assert.equal(executed,[...files].every(([path,bytes])=>digest(bytes)===config.pythonIdentity[path===launcher?'launcher':'runtime'].sha256));files.clear();for(const row of copy)files.set(...row);
  }
  await assert.rejects(verifyPythonImages(config,{canonical:async()=>resolve('alias'),readImage:async()=>Buffer.from('')}),/ALIAS/);
});
test('absolute deadline aborts pending work and refuses all subsequent command starts',async()=>{
  let clock=0,fire,cleared,started;const ready=new Promise(resolve=>{started=resolve;});
  const budget=deadlineBudget(10,{now:()=>clock,schedule:(callback,delay)=>{assert.equal(delay,10);fire=callback;return 7;},clear:timer=>{cleared=timer;}});
  const running=budget.run(()=>{started();return new Promise(()=>{});});await ready;
  clock=10;fire();await assert.rejects(running,/ABSOLUTE_DEADLINE/);assert.equal(budget.signal.aborted,true);assert.equal(cleared,7);
  let called=false;await assert.rejects(budget.run(()=>{called=true;}),/ABSOLUTE_DEADLINE/);assert.equal(called,false);
  await assert.rejects(bounded('this-command-must-never-start',[],{signal:budget.signal}),/DEADLINE_ABORTED/);
});
test('expiry at every pre-work checkpoint aborts even before the timer callback can run',async()=>{
  for(const expiredCall of [1,2,3]){
    let reads=0,called=false;const timers=[];
    const budget=deadlineBudget(10,{now:()=>reads++<expiredCall?0:10,schedule:callback=>{timers.push(callback);return 7;},clear:()=>{}});
    await assert.rejects(budget.run(()=>{called=true;}),/ABSOLUTE_DEADLINE/);
    assert.equal(called,false);assert.equal(budget.signal.aborted,true);
    assert.equal(timers.length,expiredCall===3?1:0);
    await assert.rejects(bounded('this-command-must-never-start',[],{signal:budget.signal}),/DEADLINE_ABORTED/);
  }
});
test('a synchronous expired checkpoint aborts already running signal-aware work',async()=>{
  let clock=0,started;const ready=new Promise(resolve=>{started=resolve;});
  const budget=deadlineBudget(10,{now:()=>clock,schedule:()=>7,clear:()=>{}});
  const running=budget.run(()=>new Promise((_,reject)=>{budget.signal.addEventListener('abort',()=>reject(Error('observed abort'))),started();}));
  await ready;clock=10;assert.throws(()=>budget.remaining(),/ABSOLUTE_DEADLINE/);
  assert.equal(budget.signal.aborted,true);await assert.rejects(running,/observed abort/);
});
test('directory readback rejects foreign ownership, symlinks and broadened permissions',()=>{
  const good={isDirectory:()=>true,isSymbolicLink:()=>false,uid:501,mode:0o40700};assertDirectory(good,501);
  for(const value of [{...good,uid:502},{...good,mode:0o40777},{...good,isSymbolicLink:()=>true},{...good,isDirectory:()=>false}])assert.throws(()=>assertDirectory(value,501));
});
test('metadata parser validates real ZIP/XML bytes without starting Python or any system command',async()=>{
  const {raw}=normalK2aRaw();assert.deepEqual(await decodeK2aArchive(zipFixture(raw)),raw);
  for(const archive of [zipFixture(raw,{rename:name=>'../'+name}),zipFixture(raw,{mode:0o120777}),zipFixture({...raw,'private.keychain-db':Buffer.from('must refuse')}),zipFixture({...raw,'fixture.json':Buffer.from('{}')})])await assert.rejects(decodeK2aArchive(archive));
  assert.throws(()=>verifyConfigPlist({},Buffer.from('<?xml version="1.0"?><!ENTITY attack SYSTEM "x"><plist><dict/></plist>')),/ENTITY/);
});
test('collection adapter only exposes fixed metadata reads and evidence writes',async()=>{
  const current=normalK2aRaw('darwin-x64',context.runId,context.runAttempt).graph;
  const config=freshFaultConfig({current,pair:{targets:{'darwin-x64':{},'darwin-arm64':{}}},manifestSha256:'a'.repeat(64),nodeSha256:'b'.repeat(64)},context,'KF01-owner-after-seal');
  const reads=[],writes=[],io=metadataCollector(config,{read:async path=>{reads.push(path);return Buffer.from('{}');},write:async path=>{writes.push(path);}});
  assert.deepEqual(Object.keys(io).sort(),['readPrivate','reduce','validateArchive','writeCollection','writeExclusive']);
  await io.readPrivate(join(config.runDirectory,'journal.json'));await io.writeCollection(config.output.replace('fixture.json','collection.json'),'{}');
  assert.throws(()=>io.readPrivate('/Library/Keychains/login.keychain-db'));assert.throws(()=>io.writeExclusive(join(config.runDirectory,'config.json'),'{}'));
  assert.equal(reads.length,1);assert.equal(writes.length,1);for(const name of ['admit','verifyPackages','launchOwner','recover','controller','killExact'])assert.equal(io[name],undefined);
});
test('all actual package reinspections only read the admitted tree and run fixed read-only signature commands',async()=>{
  const temporaryRoot=await realpath(tmpdir()),folder=await realpath(await mkdtemp(join(temporaryRoot,'m6-fault-inspect-')));
  try{for(const role of ['A','B','D']){
    const here=join(folder,'posix-'+role),bundle=join(folder,role+'.app'),resources=join(bundle,'Contents/Resources'),executable=join(bundle,'Contents/MacOS/MultiZen');
    await mkdir(dirname(executable),{recursive:true});await mkdir(join(resources,'xray'),{recursive:true});await writeFile(executable,'synthetic executable');await writeFile(join(resources,'app.asar'),'synthetic ASAR');
    if(role!=='A'){await writeFile(join(resources,'xray/core'),'synthetic core');await writeFile(join(resources,'xray/host'),'synthetic host');
      await writeFile(join(resources,'xray/manifest.runtime.json'),JSON.stringify({core:{file:'core'},host:{file:'host'}}));}
    const before=await inventory(bundle,'x64'),evidence={platformKey:'darwin-x64',bundleInventorySha256:inventoryHash(before),
      executableSha256:digest('synthetic executable'),appAsarSha256:digest('synthetic ASAR'),coreSha256:digest('synthetic core'),hostSha256:digest('synthetic host')};
    const receipt=Buffer.from(JSON.stringify({app:bundle,package:evidence,baseBinding:{package:evidence}})),receiptPath=role==='A'?join(here,'evidence/ci/darwin-x64/baseline-build.json'):join(here,'../disabled-macos/evidence/darwin-x64/preparation.json');
    await mkdir(dirname(receiptPath),{recursive:true});await writeFile(receiptPath,receipt);const calls=[],config={context,receiptSha256:{a:digest(receipt),d:digest(receipt)}},row={role,bundle,executable,inventorySha256:evidence.bundleInventorySha256};
    const execute=async(command,args)=>{calls.push({command,args});assert.equal(command,'/usr/bin/codesign');assert.ok(['--verify','--display'].includes(args[0]));assert.ok(!args.includes('--sign')&&!args.includes('--force'));
      return {code:0,stdout:'',stderr:'Signature=adhoc\nIdentifier=com.multizen.desktop\n'};};
    assert.deepEqual((await inspectFaultPackage(row,config,here,{execute})).evidence,evidence);assert.deepEqual(await inventory(bundle,'x64'),before);
    assert.equal(calls.length,role==='A'?2:6);const prior=calls.length;await writeFile(join(resources,'app.asar'),'changed bytes');
    await assert.rejects(inspectFaultPackage(row,config,here,{execute}),/FULL_PACKAGE_CHANGED/);assert.equal(calls.length,prior);
  }}finally{assert.equal(dirname(folder),temporaryRoot);assert.match(basename(folder),/^m6-fault-inspect-[A-Za-z0-9]+$/);await rm(folder,{recursive:true,force:true});}
});
