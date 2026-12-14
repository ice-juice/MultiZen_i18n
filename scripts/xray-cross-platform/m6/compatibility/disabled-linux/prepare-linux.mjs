/** Build original D before the private session; never requires a B product package. */
import assert from 'node:assert/strict';
import {readFile,readdir,mkdir,realpath,writeFile,lstat,open} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join,resolve,dirname} from 'node:path';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import {reserveReceipt,executeBounded} from '../../../../../apps/desktop/scripts/xray/build-support.mjs';
import {deriveLinuxDisabledSource,git} from './source-variant.mjs';
import {inspectCurrentLinux,validatePreparation,assertHelperMetadataOnly} from './package-contract.mjs';
import {validateM5Preparation} from '../linux/contract.mjs';
import {elfArchitecture} from '../linux/package.mjs';
import {root,here,paths,nativeContext,json,hashFile,inside,portable,childEnvironment,frozenSources,CONTRACT} from './support.mjs';

export async function prepareLinuxDisabled(values={}) {
  const started=performance.now(),deadline=started+CONTRACT.budgets.preparationSeconds*1000;
  const remaining=limit=>{const value=Math.min(limit,Math.floor(deadline-performance.now()-5000));assert.ok(value>0,'M6_D_PREPARATION_DEADLINE');return value;};
  const ctx=await nativeContext(),{evidence,m5}=paths(ctx),output=resolve(values.output??join(evidence,'preparation.json'));
  assert.equal(dirname(output),evidence);await mkdir(evidence,{recursive:true});assert.equal(await realpath(evidence),evidence);
  assert.deepEqual(await readdir(evidence),[],'D preparation needs a fresh report directory');
  const preparedPath=join(m5,'prepared-runtime.json'),prepared=await json(preparedPath),runtime=await json(join(m5,'electron-runtime.json'));
  validateM5Preparation(prepared,runtime,ctx);const frozen=await frozenSources(ctx,prepared),preparedHash=await hashFile(preparedPath);
  const stage=join(here,'.runtime/prepare-inspection',ctx.platformKey+'-'+ctx.runId+'-'+ctx.runAttempt);await mkdir(stage,{recursive:true});
  const receipt=await reserveReceipt(output),report={schemaVersion:1,kind:'M6_DECLARED_LINUX_DISABLED_PACKAGE_PREPARATION',status:'RUNNING',...ctx,
    steps:[],runtimeResult:'NOT_EXECUTED',compatibilityResult:'NOT_EXECUTED',candidateBPackage:'NOT_REQUIRED_BEFORE_M5_SESSION',
    guiApplicationLaunched:false,cryptoAvailabilityTested:false,sessionBound:false,sourceSha256:frozen,m5PreparedRuntimeSha256:preparedHash,
    startedAt:new Date().toISOString(),preparationBudgetSeconds:CONTRACT.budgets.preparationSeconds};
  let derived;
  const save=()=>receipt.write(report,{compact:true,maxBytes:8*1024*1024});
  const writeJson=async(path,value)=>{
    const bytes=Buffer.from(JSON.stringify(value)+'\n');assert.ok(bytes.length<=8*1024*1024,'Preparation JSON size limit: '+path);
    await writeFile(path,bytes,{flag:'wx'});
  };
  async function step(name,executable,args,cwd,limit,overrides={}) {
    const timeout=remaining(limit),row={name,status:'RUNNING',timeoutMs:timeout};report.steps.push(row);await save();
    try {
      const result=await executeBounded(executable,args,{cwd,env:childEnvironment(overrides),timeout,closeGrace:5000,maxOutputBytes:4*1024*1024});
      const log=join(evidence,name+'.log');await writeFile(log,result.stdout+'\n'+result.stderr,{flag:'wx'});
      Object.assign(row,{exitCode:result.code,cleanupConfirmed:result.closeConfirmed,timedOut:result.timedOut,overflow:result.overflow,log:portable(log),logSha256:await hashFile(log)});
      assert.ok(result.code===0&&result.closeConfirmed&&!result.timedOut&&!result.overflow,'M6_LINUX_D_PREPARATION_STEP_FAILED:'+name);
      remaining(1);row.status='PASS';return result;
    }catch(error){row.status='FAIL';row.error=String(error.message).slice(0,3000);throw error;}
    finally{await save();}
  }
  try {
    await save();await writeJson(join(evidence,'environment.json'),{schemaVersion:1,kind:'M6_LINUX_D_PRE_SESSION_CONTEXT',status:'PASS_NATIVE_IDENTITY',...ctx,
      sourceSha256:frozen,m5PreparedRuntimeSha256:preparedHash,candidateBPackage:'NOT_REQUIRED_BEFORE_M5_SESSION',compatibilityResult:'NOT_EXECUTED',sessionBound:false});
    const helper=join(here,'helper.py');
    await step('verify-m5-private-before','/usr/bin/python3',['-I','-B',helper,'inspect','--output',join(evidence,'m5-private-before.json')],root,30000);
    assert.deepEqual((await json(join(evidence,'m5-private-before.json'))).privateInputs,prepared.privateInputs);
    derived=await deriveLinuxDisabledSource({sourceRoot:root,baseCommit:ctx.sourceCommit,target:ctx.platformKey,tempRoot:ctx.temp,runId:ctx.runId,runAttempt:ctx.runAttempt});
    report.source=derived.source;report.disabledCommit=derived.source.disabledCommit;
    await writeJson(join(evidence,'original-b-source.json'),derived.original);report.originalBeforeSha256=await hashFile(join(evidence,'original-b-source.json'));await save();
    const checkout=derived.checkout,desktop=join(checkout,'apps/desktop'),require=createRequire(join(desktop,'package.json'));
    assert.equal(JSON.parse(await readFile(join(checkout,'package.json'),'utf8')).packageManager,'yarn@4.5.0');
    assert.equal((await step('yarn-version','corepack',['yarn','--version'],checkout,120000)).stdout.trim(),'4.5.0');
    await step('locked-dependencies','corepack',['yarn','install','--immutable','--mode=skip-build'],checkout,600000);
    const dependency=async name=>{const path=await realpath(require.resolve(name));assert.ok(inside(checkout,path));return path;};
    assert.equal(JSON.parse(await readFile(await dependency('electron/package.json'),'utf8')).version,'33.4.11');
    await step('private-electron-download',process.execPath,[await dependency('electron/install.js')],desktop,300000);
    const packageOutput=join(desktop,'release/disabled-output');
    await step('unchanged-unified-package-entry',process.execPath,[join(desktop,'scripts/xray/entry.mjs'),'package','--target',ctx.platformKey,'--publish','never','--output',packageOutput],desktop,900000);
    const images=(await readdir(packageOutput)).filter(name=>name.endsWith('.AppImage'));assert.equal(images.length,1,'Exactly one normal D AppImage is required');
    const imagePath=join(packageOutput,images[0]),imageStat=await lstat(imagePath);assert.ok(imageStat.isFile()&&!imageStat.isSymbolicLink());
    const imageFd=await open(imagePath,'r'),header=Buffer.alloc(64);try{assert.equal((await imageFd.read(header,0,64,0)).bytesRead,64);}finally{await imageFd.close();}
    assert.equal(elfArchitecture(header),ctx.platformKey);assert.deepEqual(header.subarray(8,11),Buffer.from([65,73,2]));
    report.appImage={path:imagePath,sha256:await hashFile(imagePath),bytes:imageStat.size,architecture:ctx.platformKey,normalPackageEntry:true,mounted:false};
    const directories=await readdir(join(desktop,'release/xray-staging'));assert.equal(directories.length,1);assert.match(directories[0],/^entry-[0-9a-f-]{36}$/);
    const entryRoot=join(desktop,'release/xray-staging',directories[0]),entry=await json(join(entryRoot,'entry-receipt.json')),
      packaging=await json(join(entryRoot,ctx.platformKey,'package-receipt.json')),native=await json(join(entryRoot,'native-rebuild.json')),guard=await json(join(entryRoot,'workspace-native-guard.json'));
    const packageDirectory=join(packageOutput,ctx.arch==='x64'?'linux-unpacked':'linux-arm64-unpacked'),executable=join(packageDirectory,'@multizendesktop');
    assert.equal(resolve(checkout,packaging.resourceDirectory),join(packageDirectory,'resources/xray'));
    const before=await inspectCurrentLinux(executable,stage,{sourceDesktop:desktop});assert.equal(before.evidence.executableSha256,prepared.privateInputs.electronSha256);
    assert.equal(before.evidence.helperSha256,prepared.privateInputs.helper.sha256);await writeJson(join(evidence,'bundle-before-helper.json'),before.files);
    await writeJson(join(evidence,'package-before-helper.json'),{kind:'M6_DECLARED_LINUX_DISABLED_BEFORE_HELPER',baseCommit:ctx.sourceCommit,verificationSourceCommit:ctx.sourceCommit,
      disabledCommit:derived.source.disabledCommit,source:derived.source,ownerMarker:derived.source.staging.marker,executable,package:before.evidence});
    await step('configure-one-official-d-helper','/usr/bin/python3',['-I','-B',helper,'apply','--package-receipt',join(evidence,'package-before-helper.json'),'--output',join(evidence,'helper.json')],root,60000);
    report.helper=await json(join(evidence,'helper.json'));assert.equal(report.helper.status,'PASS_DECLARED_D_HELPER_CONFIGURATION');
    const inspected=await inspectCurrentLinux(executable,stage,{sourceDesktop:desktop});assertHelperMetadataOnly(before.files,inspected.files);
    await writeJson(join(evidence,'disabled-package-inventory.json'),inspected.files);
    const probe="const a=require(process.argv[1]);if(typeof a.Database!=='function')throw Error('SQLITE_NATIVE_EXPORT_MISSING');console.log(JSON.stringify({electron:process.versions.electron,node:process.versions.node,abi:process.versions.modules,platform:process.platform,arch:process.arch,sqliteNativeLoaded:true}));";
    const loaded=await step('packaged-electron-sqlite-abi',inspected.executable,['-e',probe,inspected.sqlite],derived.source.staging.directory,30000,{ELECTRON_RUN_AS_NODE:'1'});
    const embeddedRuntime=JSON.parse(loaded.stdout.trim());report.nativeAbiProcessLaunched=true;
    assert.deepEqual((await inspectCurrentLinux(executable,stage,{sourceDesktop:desktop})).evidence,inspected.evidence);
    const originalB=await derived.verify();
    await step('verify-m5-private-after','/usr/bin/python3',['-I','-B',helper,'inspect','--output',join(evidence,'m5-private-after.json')],root,30000);
    assert.deepEqual((await json(join(evidence,'m5-private-after.json'))).privateInputs,prepared.privateInputs);assert.equal(await hashFile(preparedPath),preparedHash);
    for(const [name,digest]of Object.entries(frozen))assert.equal(await hashFile(join(root,name)),digest);
    const validation={entry,packaging,native,guard,embeddedRuntime,originalB,privateSourceVerified:true};
    const result=validatePreparation({source:derived.source,disabledPackage:inspected.evidence,prepared,...validation});
    assert.deepEqual(report.steps.map(row=>row.name),CONTRACT.preparationSteps);assert.ok(report.steps.every(row=>row.status==='PASS'));
    await writeFile(join(evidence,'source-diff.patch'),await git(checkout,['diff','--no-ext-diff','--no-textconv','--binary',ctx.sourceCommit,'HEAD','--',derived.source.policy.path]),{flag:'wx'});
    assert.equal(await hashFile(imagePath),report.appImage.sha256);
    remaining(1);Object.assign(report,result,{package:inspected.evidence,packageDirectory,executable,validation,updater:inspected.updater,
      inventoryFileSha256:await hashFile(join(evidence,'disabled-package-inventory.json')),finishedAt:new Date().toISOString()});await save();return report;
  }catch(error){report.status='FAIL';report.error=String(error.message).slice(0,3000);
    if(derived)try{report.sourceGuardsOnFailure=await derived.verify();}catch(failure){report.sourceGuardError=String(failure.message).slice(0,2000);}
    await save();throw error;
  }finally{await receipt.close();}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try{const {values}=parseArgs({strict:true,options:{output:{type:'string'}}});const report=await prepareLinuxDisabled(values);
    console.log(JSON.stringify({status:report.status,platformKey:report.platformKey,disabledCommit:report.disabledCommit,compatibilityResult:report.compatibilityResult}));}
  catch(error){console.error(JSON.stringify({status:'FAIL',message:String(error.message).slice(0,2000)}));process.exitCode=1;}
}
