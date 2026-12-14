/** Reuse the genuine A export, build its original NSIS in a fresh stage, freeze A/B. */
import {assert,readFile,join,dirname,resolve,noLinks,writeJson,hashFile,projectRoot,desktopRoot,here,evidence,json,ref,context,frozen,command,inventory} from './support.mjs';
import {verifyStaging} from '../compatibility/baseline-support.mjs';
import {evidenceRoot as baselineRoot} from '../compatibility/baseline-ci.mjs';
import {compatibilityRoot,BASELINE_REMOTE,inspectWindowsPackage,bindInput,readBoundInput} from '../compatibility/inputs.mjs';
import {inspectConfiguration} from '../../m4/installation/windows/updater-config.mjs';
import {inside} from '../../m4/product/support.mjs';
import {randomUUID} from 'node:crypto';

async function bindInstallerInput(options){
  // The original binder deliberately owns only compatibilityRoot outputs.
  // Keep that guard intact, then retain its result in this entrance's evidence.
  assert.ok(inside(evidence,resolve(options.output)));
  const bound=await bindInput({...options,output:join(compatibilityRoot,'.runtime/installer-inputs',randomUUID()+'.json')});
  await writeJson(options.output,bound);return bound;
}

export async function prepare(){
  const output=join(evidence,'preparation.json');await assert.rejects(readFile(output),{code:'ENOENT'});
  const freeze=await frozen(),ctx=await context(),oldRoot=join(compatibilityRoot,'evidence/windows-roundtrip'),m4=join(projectRoot,'scripts/xray-cross-platform/evidence/m4/product-ci/win32-x64');
  const baselinePath=join(baselineRoot,'baseline-build.json'),original=await json(baselinePath),originalInput=await readBoundInput(join(baselineRoot,'baseline-input.json'),join(here,'.runtime/inspect-a'));
  assert.equal(original.status,'PASS_BASELINE_SOURCE_PACKAGE');assert.equal(original.sourceCommit,BASELINE_REMOTE);assert.equal(original.package.version,'0.4.6');
  for(const [name,key] of [['sourceCommit','GITHUB_SHA'],['runId','GITHUB_RUN_ID'],['runAttempt','GITHUB_RUN_ATTEMPT']])assert.equal(original.context[name],ctx[key]);
  const checkout=original.staging.checkout;await verifyStaging(original.staging);
  const verifyA=async()=>{await verifyStaging(original.staging);for(const file of original.sourceFiles)assert.equal(await hashFile(await noLinks(join(checkout,file.path))),file.sha256);};
  await verifyA();
  const oldAInventory=await inventory(dirname(original.executable),'old-a-before');
  const installationPath=join(m4,'windows-installation/evidence.json'),installation=await json(installationPath);
  assert.equal(installation.status,'PASS_WINDOWS_NSIS_INSTALLATION');assert.equal(installation.sourceCommit,ctx.GITHUB_SHA);
  const bOriginal=await json(join(m4,'candidate.json')),bInput=join(evidence,'b-immutable-input.json');
  await bindInstallerInput({role:'candidate',executable:join(projectRoot,bOriginal.executable),receiptPath:join(m4,'candidate.json'),output:bInput});
  const b=await readBoundInput(bInput,join(here,'.runtime/inspect-b'));assert.equal(b.input.package.version,(await json(join(desktopRoot,'package.json'))).version);
  assert.equal(await hashFile(join(projectRoot,installation.producer.installer)),installation.producer.installerSha256);
  const report={schemaVersion:1,kind:'M6_GENUINE_INSTALLER_PREPARATION',status:'RUNNING',context:ctx,sourceSha256:freeze.sourceSha256,
    baselineBuild:await ref(baselinePath),m4Installation:await ref(installationPath),m4Gate:await ref(join(m4,'gate.json')),
    roundtripGate:await ref(join(oldRoot,'gate.json')),disabledGate:await ref(join(compatibilityRoot,'disabled/evidence/windows/gate.json')),
    installedDirectory:dirname(join(projectRoot,installation.installed.executable)),oldBaselineInventoryBefore:oldAInventory,oldBaselineUnchanged:false,automaticUpdateExecuted:false};
  await writeJson(output,report);
  try {
    const stageScript=join(checkout,'scripts/automation-implementation/package-stage.mjs'),privateDesktop=join(checkout,'apps/desktop');
    assert.equal(await hashFile(stageScript),original.sourceFiles.find(row=>row.path==='scripts/automation-implementation/package-stage.mjs').sha256);
    // No --reuse-stage: the old script's output directory is fixed within its
    // UUID stage, so reusing it would overwrite the previously admitted A.
    const buildCommand=await command('genuine-a-normal-nsis',process.execPath,[stageScript,'--installer'],checkout,20*60*1000,
      {UV_THREADPOOL_SIZE:'1',YARN_ENABLE_SCRIPTS:'false',YARN_ENABLE_GLOBAL_CACHE:'false',USE_HARD_LINKS:'false'});
    const built=await json(join(privateDesktop,'release/automation-staging/latest.json'));
    assert.equal(built.version,'0.4.6');assert.ok(built.installer&&built.installer.architecture==='x64');
    assert.ok(inside(join(privateDesktop,'release/automation-staging'),resolve(built.executable)));
    assert.ok(inside(built.stage,resolve(built.installer.path)));await noLinks(built.installer.path);
    assert.notEqual(resolve(built.executable),resolve(original.executable));assert.equal(await hashFile(built.installer.path),built.installer.sha256);
    const inspected=await inspectWindowsPackage(built.executable,join(here,'.runtime/inspect-a-nsis'));
    assert.equal(inspected.evidence.version,'0.4.6');assert.equal(inspected.evidence.mainSha256,original.package.mainSha256);
    assert.equal(inspected.evidence.coreSha256,original.package.coreSha256);assert.equal(inspected.evidence.hostSha256,original.package.hostSha256);
    await verifyA();assert.deepEqual((await inspectWindowsPackage(original.executable,join(here,'.runtime/inspect-old-a-after'))).evidence,originalInput.input.package);
    report.oldBaselineInventoryAfter=await inventory(dirname(original.executable),'old-a-after');
    assert.deepEqual(await json(oldAInventory.path),await json(report.oldBaselineInventoryAfter.path),'Normal A NSIS build changed the earlier A package');
    const aReceipt=join(evidence,'a-source-build.json');await writeJson(aReceipt,{schemaVersion:1,kind:'M6_GENUINE_BASELINE_SOURCE_BUILD',status:'PASS_BASELINE_SOURCE_PACKAGE',
      sourceCommit:original.sourceCommit,sourceArchiveSha256:original.sourceArchiveSha256,sourceFiles:original.sourceFiles,context:original.context,staging:original.staging,
      package:inspected.evidence,executable:inspected.executable,originalBuild:await ref(baselinePath),installerBuild:built,sourceCodeUnchanged:true,
      toolchain:{...original.toolchain,packaging:'Original genuine-source package-stage --installer in a new UUID stage; publish never'},
      steps:[buildCommand.row],compatibilityResult:'NOT_EXECUTED',scope:'Genuine unchanged A, normal NSIS in a distinct new stage; not installation acceptance'});
    const aInput=join(evidence,'a-input.json');await bindInstallerInput({role:'baseline',executable:inspected.executable,receiptPath:aReceipt,output:aInput});
    report.A={version:'0.4.6',input:await ref(aInput),sourceDirectory:dirname(inspected.executable),installer:{path:built.installer.path,sha256:built.installer.sha256},
      inventory:await inventory(dirname(inspected.executable),'a-source'),updaterConfiguration:await inspectConfiguration(join(inspected.resources,'app-update.yml'))};
    report.B={version:b.input.package.version,input:await ref(bInput),sourceDirectory:dirname(b.product.executable),
      installer:{path:join(projectRoot,installation.producer.installer),sha256:installation.producer.installerSha256},
      inventory:await inventory(dirname(b.product.executable),'b-source'),updaterConfiguration:await inspectConfiguration(join(b.product.resources,'app-update.yml'))};
    await frozen();report.status='PASS_GENUINE_INSTALLER_PREPARATION';report.oldBaselineUnchanged=true;await writeJson(output,report);return report;
  }catch(error){report.status='FAIL';report.error=String(error.message).slice(0,1500);await writeJson(output,report);throw error;}
}
