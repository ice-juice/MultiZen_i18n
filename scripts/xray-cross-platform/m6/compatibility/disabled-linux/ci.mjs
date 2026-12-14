/** Bounded pre-session D entry and text-only evidence collection. */
import assert from 'node:assert/strict';
import {mkdir,readdir,lstat,realpath,copyFile,readFile,writeFile} from 'node:fs/promises';
import {constants} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {executeBounded} from '../../../../../apps/desktop/scripts/xray/build-support.mjs';
import {root,here,nativeContext,paths,CONTRACT,childEnvironment,hashFile} from './support.mjs';

export const EVIDENCE=new Set(['preparation.json','environment.json','original-b-source.json','m5-private-before.json','m5-private-after.json',
  'bundle-before-helper.json','package-before-helper.json','helper.json','disabled-package-inventory.json','source-diff.patch','preparation-wrapper.json',
  ...CONTRACT.preparationSteps.map(name=>name+'.log')]);

export async function collect(source,destination) {
  source=await realpath(resolve(source));destination=resolve(destination);await mkdir(destination,{recursive:true});
  assert.equal(await realpath(destination),destination);assert.deepEqual(await readdir(destination),[],'New D collection directory required');
  const files=[];
  for(const name of await readdir(source)) {
    assert.ok(EVIDENCE.has(name),'Unexpected preparation payload cannot enter evidence: '+name);
    const path=join(source,name),stat=await lstat(path);
    assert.ok(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1&&stat.size<=8*1024*1024,
      `Only bounded original evidence files: ${name} bytes=${stat.size} links=${stat.nlink}`);
    if(name.endsWith('.json'))JSON.parse(await readFile(path,'utf8'));
    const target=join(destination,name);await copyFile(path,target,constants.COPYFILE_EXCL);
    const sha256=await hashFile(path);assert.equal(await hashFile(target),sha256);files.push({file:name,bytes:stat.size,sha256});
  }
  assert.ok(files.length);const manifest={kind:'M6_LINUX_DISABLED_PREPARATION_COLLECTION',files,nativeAcceptance:false};
  await writeFile(join(destination,'files.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});return manifest;
}

export async function main(argv=process.argv.slice(2)) {
  const {values,positionals}=parseArgs({args:argv,allowPositionals:true,strict:true,options:{source:{type:'string'},destination:{type:'string'}}});
  assert.equal(positionals.length,1);
  if(positionals[0]==='collect')return collect(values.source,values.destination);
  assert.equal(positionals[0],'prepare');assert.equal(values.source,undefined);assert.equal(values.destination,undefined);
  const ctx=await nativeContext();
  const result=await executeBounded(process.execPath,[join(here,'prepare-linux.mjs')],{cwd:root,env:childEnvironment(),
    timeout:CONTRACT.budgets.preparationSeconds*1000,closeGrace:10000,maxOutputBytes:4*1024*1024});
  await mkdir(paths(ctx).evidence,{recursive:true});
  await writeFile(join(paths(ctx).evidence,'preparation-wrapper.json'),JSON.stringify({kind:'M6_LINUX_D_BOUNDED_PREPARATION_WRAPPER',...ctx,
    exitCode:result.code,cleanupConfirmed:result.closeConfirmed,timedOut:result.timedOut,overflow:result.overflow,
    stdoutTail:result.stdout.slice(-32768),stderrTail:result.stderr.slice(-32768),compatibilityResult:'NOT_EXECUTED'},null,2)+'\n',{flag:'wx'});
  assert.ok(result.code===0&&result.closeConfirmed&&!result.timedOut&&!result.overflow,'M6_D_BOUNDED_PREPARATION_FAILED');
  const report=JSON.parse(await readFile(join(paths(ctx).evidence,'preparation.json'),'utf8'));
  assert.equal(report.status,'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION');assert.equal(report.compatibilityResult,'NOT_EXECUTED');
  return {status:report.status,platformKey:ctx.platformKey,disabledCommit:report.disabledCommit,compatibilityResult:report.compatibilityResult};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try{console.log(JSON.stringify(await main()));}
  catch(error){console.error(JSON.stringify({status:'FAIL_LINUX_D_CI_ENTRY',type:error.name,message:String(error.message).slice(0,2000)}));process.exitCode=2;}
}
