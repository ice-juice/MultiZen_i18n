/** Complete native Mac D through the unchanged current unified entry; no GUI/Keychain probe. */
import assert from 'node:assert/strict';
import {inspectConfiguration} from '../../../m4/installation/windows/updater-config.mjs';
import {readFile,readdir,mkdir,realpath,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join,resolve,dirname} from 'node:path';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import {reserveReceipt} from '../../../../../apps/desktop/scripts/xray/build-support.mjs';
import {deriveMacDisabledSource,git} from './source-variant.mjs';
import {inspectAdmittedB,frozenEnvironment} from './admission.mjs';
import {inspectCurrentMac,validateMacPreparation} from './package-contract.mjs';
import {root,here,paths,nativeContext,json,writeJson,hashFile,inside,ordinary,command,writeLog,childEnvironment,MAX_JSON} from './mac-support.mjs';

export async function prepareMacDisabled(values={}) {
  const ctx=await nativeContext(),{evidence}=paths(ctx),output=resolve(values.output??join(evidence,'preparation.json'));
  assert.equal(dirname(output),evidence);await frozenEnvironment(ctx);
  const stage=join(here,'.runtime/prepare-inspection',ctx.platformKey);await mkdir(stage,{recursive:true});
  const receipt=await reserveReceipt(output),report={schemaVersion:1,kind:'M6_DECLARED_MAC_DISABLED_PACKAGE_PREPARATION',status:'RUNNING',...ctx,
    steps:[],runtimeResult:'NOT_EXECUTED',compatibilityResult:'NOT_EXECUTED',guiApplicationLaunched:false,cryptoAvailabilityTested:false,startedAt:new Date().toISOString()};
  let derived;
  const save=async()=>{assert.ok(Buffer.byteLength(JSON.stringify(report,null,2))<=MAX_JSON);await receipt.write(report);};
  async function step(name,executable,args,cwd,timeout,env=childEnvironment(process.env)) {
    const row={name,status:'RUNNING',startedAt:new Date().toISOString(),credentialEnvironmentAbsent:true};report.steps.push(row);await save();
    try{const result=await command(executable,args,{cwd,timeout,env});row.log=await writeLog(join(evidence,name+'.log'),result);row.status='PASS';return result;}
    catch(error){row.status='FAIL';row.code=error.code??null;row.log=await writeLog(join(evidence,name+'.log'),{stdout:error.stdout??'',stderr:error.stderr??error.message});throw error;}
    finally{row.finishedAt=new Date().toISOString();await save();}
  }
  try {
    await save();const admitted=await inspectAdmittedB(ctx,stage,'prepare-before');report.baseBinding=admitted.binding;
    derived=await deriveMacDisabledSource({sourceRoot:root,baseCommit:ctx.sourceCommit,target:ctx.platformKey,tempRoot:ctx.temp,runId:ctx.runId,runAttempt:ctx.runAttempt});
    // sourceFiles is the canonical source manifest; originalB is the same
    // full tree's unchanged-B witness and is retained separately in
    // original-b.json. Keep it out of the bounded preparation report so the
    // report stays below MAX_JSON without weakening either on-disk artifact.
    const {originalB: _originalB, sourceFiles: _sourceFiles, ...sourceForReport} = derived.source;
    report.source=sourceForReport;report.disabledCommit=derived.source.disabledCommit;
    const originalPath=join(evidence,'original-b.json');await writeJson(originalPath,derived.original,{exclusive:true,compact:true});report.originalBeforeSha256=await hashFile(originalPath);await save();
    const checkout=derived.checkout,desktop=join(checkout,'apps/desktop'),require=createRequire(join(desktop,'package.json'));
    assert.equal(JSON.parse(await readFile(join(checkout,'package.json'),'utf8')).packageManager,'yarn@4.5.0');
    assert.equal((await step('yarn-version','corepack',['yarn','--version'],checkout,120000)).stdout.trim(),'4.5.0');
    await step('locked-dependencies','corepack',['yarn','install','--immutable','--mode=skip-build'],checkout,600000);
    const dependency=async name=>{const path=await realpath(require.resolve(name));assert.ok(inside(checkout,path));await ordinary(path);return path;};
    assert.equal(JSON.parse(await readFile(await dependency('electron/package.json'),'utf8')).version,'33.4.11');
    await step('private-electron-download',process.execPath,[await dependency('electron/install.js')],desktop,300000);
    const outputDirectory=join(desktop,'release/disabled-output');
    await step('unchanged-unified-package-entry',process.execPath,[join(desktop,'scripts/xray/entry.mjs'),'package','--target',ctx.platformKey,'--publish','never','--output',outputDirectory],desktop,20*60*1000);
    const entries=await readdir(join(desktop,'release/xray-staging'));assert.equal(entries.length,1);assert.match(entries[0],/^entry-[0-9a-f-]{36}$/);
    const entryRoot=join(desktop,'release/xray-staging',entries[0]),entry=await json(join(entryRoot,'entry-receipt.json')),
      packaging=await json(join(entryRoot,ctx.platformKey,'package-receipt.json')),native=await json(join(entryRoot,'native-rebuild.json')),guard=await json(join(entryRoot,'workspace-native-guard.json'));
    const runtimeDirectory=resolve(checkout,packaging.resourceDirectory);assert.ok(inside(outputDirectory,runtimeDirectory));
    const bundle=resolve(runtimeDirectory,'../../..');assert.ok(bundle.endsWith('.app'));
    const inspected=await inspectCurrentMac(bundle,stage,{sourceDesktop:desktop});assert.equal(join(inspected.resources,'xray'),runtimeDirectory);
    assert.deepEqual(packaging.runtime,JSON.parse(await readFile(join(runtimeDirectory,'manifest.runtime.json'),'utf8')));
    // A native ABI load is not a GUI launch or safeStorage/Keychain acceptance.
    const probe="const a=require(process.argv[1]);if(typeof a.Database!=='function')throw Error('SQLITE_NATIVE_EXPORT_MISSING');console.log(JSON.stringify({electron:process.versions.electron,node:process.versions.node,abi:process.versions.modules,platform:process.platform,arch:process.arch,sqliteNativeLoaded:true}));";
    const loaded=await step('packaged-electron-sqlite-abi',inspected.executable,['-e',probe,inspected.sqlite],derived.source.staging.directory,30000,
      {...childEnvironment(process.env),ELECTRON_RUN_AS_NODE:'1'});
    const embeddedRuntime=JSON.parse(loaded.stdout.trim());report.nativeAbiProcessLaunched=true;
    const rechecked=await inspectCurrentMac(bundle,stage,{sourceDesktop:desktop});assert.deepEqual(rechecked.evidence,inspected.evidence,'ABI probe changed D');
    const originalB=await derived.verify(),after=await inspectAdmittedB(ctx,stage,'prepare-after');assert.deepEqual(after.binding,admitted.binding,'Original B package changed during D preparation');
    const updater={B:await inspectConfiguration(join(admitted.observed.resources,'app-update.yml')),D:await inspectConfiguration(join(inspected.resources,'app-update.yml'))};
    const expectedArtifacts=['MultiZen-mac-'+ctx.platformKey.slice(7)+'.dmg','MultiZen-mac-'+ctx.platformKey.slice(7)+'.zip'].sort();
    assert.deepEqual((await readdir(outputDirectory)).filter(name=>/\.(?:dmg|zip)$/.test(name)).sort(),expectedArtifacts);
    report.normalPackageArtifacts=await Promise.all(expectedArtifacts.map(async name=>({path:join(outputDirectory,name),sha256:await hashFile(join(outputDirectory,name))})));
    const validation={entry,packaging,native,guard,embeddedRuntime,signed:inspected.signature,originalB,updater};
    const result=validateMacPreparation({source:derived.source,basePackage:admitted.observed.evidence,disabledPackage:inspected.evidence,...validation});
    await writeJson(join(evidence,'disabled-package-inventory.json'),inspected.files,{exclusive:true});
    await writeFile(join(evidence,'source-diff.patch'),await git(checkout,['diff','--no-ext-diff','--no-textconv','--binary',derived.source.baseCommit,'HEAD','--',derived.source.policy.path]),{flag:'wx'});
    Object.assign(report,result,{package:inspected.evidence,signature:inspected.signature,app:bundle,executable:inspected.executable,validation,
      inventoryFileSha256:await hashFile(join(evidence,'disabled-package-inventory.json')),finishedAt:new Date().toISOString()});await save();return report;
  }catch(error) {
    report.status='FAIL';report.error=String(error.message).slice(0,3000);
    if(error.gitFailure)report.gitFailure=error.gitFailure;
    if(derived)try{report.sourceGuardsOnFailure=await derived.verify();}catch(failure){report.sourceGuardError=String(failure.message).slice(0,2000);}
    report.finishedAt=new Date().toISOString();await save();throw error;
  }finally{await receipt.close();}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try{const {values}=parseArgs({strict:true,options:{output:{type:'string'}}});const report=await prepareMacDisabled(values);
    console.log(JSON.stringify({status:report.status,target:report.platformKey,disabledCommit:report.disabledCommit,compatibilityResult:report.compatibilityResult}));}
  catch(error){console.error(JSON.stringify({status:'FAIL',message:String(error.message).slice(0,2000)}));process.exitCode=1;}
}
