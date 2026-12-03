import {copyFile,readdir,lstat} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {assert,readFile,writeFile,mkdir,join,resolve,noLinks,writeJson,hashFile,projectRoot,here,evidence,runtimeRoot,json,ref,context,sources,frozen,command} from './support.mjs';
import {prepare} from './prepare.mjs';
import {validateInstalledCycle} from './runtime-contract.mjs';
import {inside} from '../../m4/product/support.mjs';

export async function gate(){
  const environment=await frozen(),ctx=await context(),path=join(evidence,'runtime.json'),report={schemaVersion:1,kind:'M6_WINDOWS_INSTALLER_SEMVER_GATE',status:'FAIL',
    platformKey:'win32-x64',sourceCommit:ctx.GITHUB_SHA,runId:ctx.GITHUB_RUN_ID,runAttempt:ctx.GITHUB_RUN_ATTEMPT,sourceSha256:environment.sourceSha256,
    originalBRestored:false,automaticUpdateExecuted:false,otherPlatformsAccepted:false,publicationAuthorized:false};
  try{
    const prepared=await json(join(evidence,'preparation.json')),runtime=await json(path);assert.equal(prepared.status,'PASS_GENUINE_INSTALLER_PREPARATION');
    assert.equal(runtime.preparationSha256,await hashFile(join(evidence,'preparation.json')));assert.deepEqual(runtime.sourceSha256,environment.sourceSha256);
    assert.equal(runtime.sourceCommit,ctx.GITHUB_SHA);assert.equal(runtime.runId,ctx.GITHUB_RUN_ID);assert.equal(runtime.runAttempt,ctx.GITHUB_RUN_ATTEMPT);
    report.acceptance=validateInstalledCycle(runtime);
    for(const [index,stage]of runtime.stages.entries()){
      const role=index%2?'B':'A',input=await json(prepared[role].input.path);assert.equal(await hashFile(prepared[role].input.path),prepared[role].input.sha256);
      assert.deepEqual(stage.package,input.package);assert.deepEqual(runtime.installations[index].installer,prepared[role].installer);
      assert.deepEqual(stage.ciphertext,await json(join(evidence,stage.name+'-ciphertext.json')));
    }
    const session=resolve(projectRoot,runtime.installationSession);assert.ok(inside(runtimeRoot,session));
    await noLinks(session);const state=await json(session);assert.deepEqual(state.transitions,runtime.installations);assert.equal(state.originalBRestored,true);
    assert.deepEqual(await json(state.admission.path),runtime.admission);assert.equal(await hashFile(state.admission.path),state.admission.sha256);
    const verified=await command('verify-final-installed-b','python',['-B',join(here,'installation.py'),'final','--session',session,'--execute-hosted-install']);
    assert.deepEqual(JSON.parse(verified.result.stdout),runtime.installationFinal);
    await copyFile(session,join(evidence,'final-session.json'));await copyFile(state.admission.path,join(evidence,'admission.json'));
    report.runtime=await ref(path);report.preparation=await ref(join(evidence,'preparation.json'));report.finalSession=await ref(join(evidence,'final-session.json'));
    report.runtimeSha256=report.runtime.sha256;report.preparationSha256=report.preparation.sha256;report.finalSessionSha256=report.finalSession.sha256;
    report.environmentSha256=await hashFile(join(evidence,'environment.json'));report.admissionSha256=await hashFile(join(evidence,'admission.json'));report.executionId=runtime.executionId;
    report.originalBRestored=true;report.status='PASS_WINDOWS_MANUAL_NSIS_SEMVER_ROUNDTRIP';
  }catch(error){report.error=String(error.message).slice(0,1800);}
  await writeJson(join(evidence,'gate.json'),report);assert.equal(report.status,'PASS_WINDOWS_MANUAL_NSIS_SEMVER_ROUNDTRIP');return report;
}
export async function collect(){
  const ctx=await context(),destination=join(runtimeRoot,'upload');await mkdir(destination,{recursive:true});assert.deepEqual(await readdir(destination),[]);
  const allowed=new Set(['environment.json','commands.json','preparation.json','runtime.json','gate.json','a-source-build.json','a-input.json','b-immutable-input.json',
    'a-source-inventory.json','b-source-inventory.json','old-a-before-inventory.json','old-a-after-inventory.json','final-session.json','admission.json',...['A-create','B-upgrade','A-rollback','B-restored'].flatMap(name=>[name+'-ciphertext.json',name+'-crash.json']),
    ...['genuine-a-normal-nsis','a-source-inventory','b-source-inventory','old-a-before-inventory','old-a-after-inventory','run-installed-cycle','verify-final-installed-b','pure-tests','python-tests'].map(name=>name+'.log')]);
  const files=[];let total=0;
  for(const name of await readdir(evidence)){assert.ok(allowed.has(name),'Unexpected installer evidence file: '+name);const path=await noLinks(join(evidence,name)),stat=await lstat(path);
    assert.ok(stat.isFile()&&stat.nlink===1&&stat.size<=(name.endsWith('.json')?2:1)*1024*1024);total+=stat.size;assert.ok(total<=32*1024*1024);
    if(name.endsWith('.json'))JSON.parse(await readFile(path,'utf8'));await copyFile(path,join(destination,name));files.push({file:name,bytes:stat.size,sha256:await hashFile(path)});}
  await writeJson(join(destination,'index.json'),{kind:'M6_WINDOWS_INSTALLER_EVIDENCE',context:ctx,files,bytes:total,scope:'Bounded evidence only; never installers or userData'});
}
export async function main(mode){
  await context();await mkdir(evidence,{recursive:true});await mkdir(runtimeRoot,{recursive:true});
  if(mode==='record'){await writeFile(join(evidence,'environment.json'),JSON.stringify({kind:'M6_WINDOWS_INSTALLER_ENVIRONMENT',context:await context(),sourceSha256:await sources()},null,2)+'\n',{flag:'wx'});return;}
  if(mode==='collect')return collect();await frozen();
  if(mode==='test'){await command('pure-tests',process.execPath,['--test',join(here,'runtime-contract.test.mjs'),join(here,'predependency.test.mjs')],projectRoot,240000);return command('python-tests','python',['-B','-m','unittest','discover','-s',here,'-p','test_installation.py']);}
  if(mode==='prepare')return prepare();
  if(mode==='run')return command('run-installed-cycle',process.execPath,[join(here,'run-windows.mjs'),'--preparation',join(evidence,'preparation.json'),'--output',join(evidence,'runtime.json')],projectRoot,45*60*1000);
  if(mode==='gate')return gate();throw new Error('Expected record, test, prepare, run, gate or collect');
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))try{await main(process.argv[2]);}catch(error){console.error(JSON.stringify({status:'FAIL_WINDOWS_INSTALLER_COMPATIBILITY',message:String(error.message).slice(0,1500)}));process.exitCode=2;}
