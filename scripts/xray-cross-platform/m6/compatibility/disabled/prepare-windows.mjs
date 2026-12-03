/** Hosted Windows D preparation only. No application execution, IPC, installation or publication. */
import assert from 'node:assert/strict';
import {inspectConfiguration} from '../../../m4/installation/windows/updater-config.mjs';
import {execFile} from 'node:child_process';
import {promisify,parseArgs} from 'node:util';
import {createRequire} from 'node:module';
import {readFile,mkdir,readdir,lstat,writeFile} from 'node:fs/promises';
import {join,resolve,dirname,relative,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {hostedContext,noLinks,writeJson,writeLog,MAX_JSON_BYTES} from '../baseline-support.mjs';
import {compatibilityRoot,readBoundInput,inspectWindowsPackage} from '../inputs.mjs';
import {validateM4Admission,requireRunIdentity} from '../roundtrip-contract.mjs';
import {projectRoot,hashFile,inside} from '../../../m4/product/support.mjs';
import {deriveDisabledSource,git,cleanEnvironment,TARGET} from './source-variant.mjs';
import {validatePreparation} from './contract.mjs';

const execute=promisify(execFile);
const defaultOutput=join(compatibilityRoot,'disabled/evidence/windows/preparation.json');
const json=async path=>{await noLinks(path);assert.ok((await lstat(path)).size<=MAX_JSON_BYTES);return JSON.parse(await readFile(path,'utf8'));};
const bRoot=join(compatibilityRoot,'evidence/windows-roundtrip');
const m4Root=join(projectRoot,'scripts/xray-cross-platform/evidence/m4/product-ci/win32-x64');
const m4Names={environment:'environment.json',gate:'gate.json',candidate:'candidate.json',installation:'windows-installation/evidence.json',
  matrix:'matrix-executables.json',product:'product/product.json',shared:'shared/shared.json'};

async function admittedB(context,inspection) {
  const admission=await json(join(bRoot,'admission.json'));requireRunIdentity(admission,context,'D source admission');
  assert.equal(admission.status,'PASS_SAME_JOB_INSTALLED_B_ADMISSION');
  const receipts={context};
  for(const [key,name]of Object.entries(m4Names)) {
    receipts[key]=await json(join(m4Root,name));assert.equal(await hashFile(join(m4Root,name)),admission.m4ReceiptSha256[key]);
  }
  receipts.candidateRaw=await readFile(join(m4Root,'candidate.json'));
  assert.deepEqual(validateM4Admission(receipts),admission.selectedB);
  const installer=resolve(projectRoot,receipts.installation.producer.installer);assert.ok(inside(projectRoot,installer));
  assert.equal(await hashFile(await noLinks(installer)),admission.selectedB.installerSha256,'Admitted B installer changed');
  const candidatePath=join(bRoot,'candidate-input.json');assert.equal(await hashFile(candidatePath),admission.candidateInputSha256);
  const bound=await readBoundInput(candidatePath,inspection);
  assert.equal(bound.input.provenance.sourceCommit,context.sourceCommit);assert.equal(bound.input.role,'candidate');
  assert.equal(resolve(bound.input.executable),resolve(projectRoot,admission.selectedB.executable));
  for(const [path,sha256]of Object.entries(receipts.environment.sourceSha256)) {
    const absolute=resolve(projectRoot,path);assert.ok(inside(projectRoot,absolute));assert.equal(await hashFile(await noLinks(absolute)),sha256);
  }
  return {input:bound.input,inventorySha256:admission.selectedB.installedInventorySha256,
    admissionSha256:await hashFile(join(bRoot,'admission.json')),inputSha256:await hashFile(candidatePath)};
}
export async function prepareWindowsDisabled({output=defaultOutput,'yarn-cli':yarnOverride}={}) {
  const context=await hostedContext();assert.equal(process.env.GITHUB_JOB,'product');assert.equal(process.env.PRODUCT_PLATFORM,TARGET);
  assert.equal(process.env.PRODUCT_MACHINE,'AMD64');
  output=resolve(output);assert.ok(inside(join(compatibilityRoot,'disabled'),output),'D evidence must stay in its owned subtree');
  await mkdir(dirname(output),{recursive:true});await noLinks(dirname(output));
  const inspection=join(compatibilityRoot,'.runtime/disabled-inspection');await mkdir(inspection,{recursive:true});
  const report={schemaVersion:1,kind:'M6_DECLARED_DISABLED_PACKAGE_PREPARATION',status:'RUNNING',platformKey:TARGET,
    sourceCommit:context.sourceCommit,runId:context.runId,runAttempt:context.runAttempt,job:'product',steps:[],
    compatibilityResult:'NOT_EXECUTED',runtimeResult:'NOT_EXECUTED',startedAt:new Date().toISOString()};
  const save=()=>writeJson(output,report);await save();let derived;
  async function command(name,script,args,cwd,timeout,executable=process.execPath) {
    const step={name,status:'RUNNING',startedAt:new Date().toISOString(),childCredentialEnvironmentAbsent:true};report.steps.push(step);await save();
    console.log('DISABLED '+name);
    try {
      const env={...cleanEnvironment(),PYTHONDONTWRITEBYTECODE:'1',YARN_ENABLE_SCRIPTS:'false',YARN_ENABLE_GLOBAL_CACHE:'false',USE_HARD_LINKS:'false',
        PATH:dirname(process.execPath)+';'+(process.env.PATH??'')};
      const result=await execute(executable,[script,...args],{cwd,env,windowsHide:true,timeout,maxBuffer:4*1024*1024});
      step.log=await writeLog(join(dirname(output),name+'.log'),result.stdout,result.stderr);step.status='PASS';return result;
    }catch(error){step.status='FAIL';step.exitCode=error.code??null;step.log=await writeLog(join(dirname(output),name+'.log'),error.stdout??'',error.stderr??error.message);throw error;}
    finally{step.finishedAt=new Date().toISOString();await save();}
  }
  async function inventory(phase) {
    const target=join(dirname(output),'b-'+phase+'-inventory.json'),portable=path=>relative(projectRoot,path).split(sep).join('/');
    await command('b-'+phase+'-inventory',join(compatibilityRoot,'inspect-package-tree.py'),
      ['--input',portable(join(bRoot,'candidate-input.json')),'--output',portable(target)],projectRoot,180000,'python');
    return json(target);
  }
  try {
    const base=await admittedB(context,inspection);report.baseBinding={admissionSha256:base.admissionSha256,inputSha256:base.inputSha256,package:base.input.package};
    report.baseBefore=await inventory('before');assert.equal(report.baseBefore.inventorySha256,base.inventorySha256);
    derived=await deriveDisabledSource({sourceRoot:projectRoot,baseCommit:context.sourceCommit,tempRoot:context.temp,runId:context.runId,runAttempt:context.runAttempt});
    report.source=derived.provenance;
    await writeJson(join(dirname(output),'original-b.json'),derived.original);
    report.originalBeforeSha256=await hashFile(join(dirname(output),'original-b.json'));await save();
    const privateRoot=derived.checkout,desktop=join(privateRoot,'apps/desktop'),require=createRequire(join(desktop,'package.json'));
    const privateDependency=async name=>{const path=await noLinks(require.resolve(name));assert.ok(inside(privateRoot,path),'Dependency escaped private D: '+name);return path;};
    assert.equal(JSON.parse(await readFile(join(privateRoot,'package.json'),'utf8')).packageManager,'yarn@4.5.0');
    const yarn=yarnOverride?await noLinks(resolve(yarnOverride)):join(dirname(process.execPath),'node_modules/corepack/dist/yarn.js');
    assert.equal((await command('yarn-version',yarn,['--version'],privateRoot,120000)).stdout.trim(),'4.5.0');
    await command('locked-dependencies',yarn,['install','--immutable','--mode=skip-build'],privateRoot,600000);
    assert.equal(JSON.parse(await readFile(await privateDependency('electron/package.json'),'utf8')).version,'33.4.11');
    await command('private-electron-download',await privateDependency('electron/install.js'),[],desktop,300000);
    const packageOutput=join(desktop,'release/disabled-output');
    await command('unchanged-unified-package-entry',join(desktop,'scripts/xray/entry.mjs'),
      ['package','--target',TARGET,'--config',join(desktop,'packaging/windows/x64.json'),'--publish','never','--output',packageOutput],desktop,20*60*1000);
    const stages=await readdir(join(desktop,'release/xray-staging'));assert.equal(stages.length,1,'D must have one fresh package entry');
    assert.match(stages[0],/^entry-[0-9a-f-]{36}$/);const stage=join(desktop,'release/xray-staging',stages[0]);await noLinks(stage);
    const entry=await json(join(stage,'entry-receipt.json')),packaging=await json(join(stage,TARGET,'package-receipt.json')),
      native=await json(join(stage,'native-rebuild.json')),guard=await json(join(stage,'workspace-native-guard.json'));
    const executable=join(packageOutput,'win-unpacked/MultiZen.exe'),disabled=await inspectWindowsPackage(executable,inspection);
    const updater={B:await inspectConfiguration(join(dirname(base.input.executable),'resources/app-update.yml')),D:await inspectConfiguration(join(disabled.resources,'app-update.yml'))};
    const installerName='MultiZen-'+disabled.evidence.version+'-windows-x64-setup.exe';
    assert.deepEqual((await readdir(packageOutput)).filter(name=>name.endsWith('.exe')),[installerName]);
    report.normalPackageArtifacts=[{role:'nsis',path:join(packageOutput,installerName),sha256:await hashFile(await noLinks(join(packageOutput,installerName)))}];
    assert.equal(resolve(privateRoot,packaging.resourceDirectory),join(disabled.resources,'xray'));
    assert.equal(disabled.evidence.mainSha256,await hashFile(join(desktop,'out/main/index.js')));
    const config=require(await privateDependency('js-yaml')).load(await readFile(join(desktop,'electron-builder.yml'),'utf8'));
    const sameBlob=async path=>assert.equal((await git(privateRoot,['rev-parse',derived.provenance.baseCommit+':'+path])).trim(),
      (await git(privateRoot,['rev-parse',derived.provenance.disabledCommit+':'+path])).trim());
    for(const path of ['apps/desktop/electron-builder.yml','apps/desktop/packaging/windows/x64.json','apps/desktop/packaging/windows/x64.nsh','apps/desktop/package.json','apps/desktop/resources/xray/XrayHost.cs',
      'apps/desktop/resources/xray/manifest.json','apps/desktop/scripts/xray/entry.mjs'])await sameBlob(path);
    const identity={appId:config.appId,productName:config.productName,version:JSON.parse(await readFile(join(desktop,'package.json'),'utf8')).version,
      configUnchanged:true,hostSourceBlobUnchanged:true,coreManifestBlobUnchanged:true};
    const originalB=await derived.verify();await admittedB(context,inspection);
    report.baseAfter=await inventory('after');assert.deepEqual(report.baseAfter,report.baseBefore,'Complete original B package changed');
    const validation={source:derived.provenance,basePackage:base.input.package,disabledPackage:disabled.evidence,identity,entry,packaging,native,guard,
      originalB,privateSourceVerified:true,updater};
    Object.assign(report,validatePreparation(validation),{disabledCommit:derived.provenance.disabledCommit,package:disabled.evidence,executable,
      validation:{identity,entry,packaging,native,guard,originalB,privateSourceVerified:true,updater},
      toolchain:{node:process.versions.node,yarn:'4.5.0',electron:'33.4.11',electronAbi:'130'},finishedAt:new Date().toISOString()});
    await save();
    await writeFile(join(dirname(output),'source-diff.patch'),await git(privateRoot,['diff','--no-ext-diff','--no-textconv','--binary',
      derived.provenance.baseCommit,derived.provenance.disabledCommit,'--',derived.provenance.policy.path]),{flag:'wx'});
    return report;
  }catch(error) {
    report.status='FAIL';report.error=String(error.message).slice(0,3000);
    if(derived)try{report.originalAndPrivateSourceFinal=await derived.verify();}catch(verifyError){report.sourceGuardError=String(verifyError.message).slice(0,2000);}
    report.finishedAt=new Date().toISOString();await save();throw error;
  }
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try{const {values}=parseArgs({strict:true,options:{output:{type:'string'},'yarn-cli':{type:'string'}}});
    const report=await prepareWindowsDisabled(values);console.log(JSON.stringify({status:report.status,disabledCommit:report.disabledCommit,compatibilityResult:report.compatibilityResult}));}
  catch(error){console.error(JSON.stringify({status:'FAIL',message:String(error.message).slice(0,2000)}));process.exitCode=1;}
}
