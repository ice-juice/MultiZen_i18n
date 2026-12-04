/** CI-only genuine baseline build. It never changes the primary checkout or publishes. */
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir,readFile,copyFile,lstat} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs,promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {BASELINE_LOCAL,BASELINE_REMOTE,compatibilityRoot,inspectWindowsPackage,bindInput} from './inputs.mjs';
import {hashFile,inside,desktopRoot} from '../../m4/product/support.mjs';
import {hostedContext,noLinks,shortStaging,verifyStaging,writeJson,writeLog,measureDependencyPaths,measureApplicationPaths,assertPathBudget,fixedHostedPathModel,WINDOWS_PATH_BUDGET,baselinePayloadPolicy} from './baseline-support.mjs';
export {requireHostedBuild} from './baseline-support.mjs';

export function requireBaselineCommit(commit) {assert.ok([BASELINE_LOCAL,BASELINE_REMOTE].includes(commit),'Source must be the genuine pinned baseline commit');}
export function packageStageEnvironment(name,environment) {
  const result={...environment};
  // The unchanged legacy config inherits two resource mappings to one target.
  // Serial native copyFile work prevents Windows sharing violations without
  // patching that source/config, skipping files or retrying the package build.
  if(name==='original-baseline-private-package-stage')result.UV_THREADPOOL_SIZE='1';
  return result;
}
export function validateExportEntry(mode,path) {
  assert.ok(['100644','100755'].includes(mode),'Baseline export accepts only audited regular source files');
  assert.ok(path&&!path.startsWith('/')&&!path.includes('\\')&&!path.includes(':')&&!path.split('/').some(part=>!part||part==='.'||part==='..'),'Unsafe Git export entry');
}
export async function prepareBaseline(values) {
  const context=await hostedContext();
  assert.ok(values['source-checkout']&&values.output,'Required: --source-checkout <checkout containing genuine baseline> --output <receipt.json>');
  const sourceCheckout=await noLinks(resolve(values['source-checkout'])),sourceRef=values['source-ref']??BASELINE_REMOTE;
  assert.equal(sourceCheckout.toLowerCase(),context.workspace.toLowerCase(),'Baseline objects must come from this CI checkout');
  const execute=promisify(execFile),git=async args=>(await execute('git',args,{cwd:sourceCheckout,timeout:20000,maxBuffer:8*1024*1024})).stdout;
  const sourceCommit=(await git(['rev-parse','--verify',sourceRef+'^{commit}'])).trim();requireBaselineCommit(sourceCommit);
  const output=resolve(values.output);assert.ok(inside(compatibilityRoot,output));await mkdir(dirname(output),{recursive:true});await noLinks(dirname(output));
  const owned=await shortStaging(context,sourceCommit),run=owned.directory,checkout=owned.checkout,archive=join(run,'baseline-source.zip');
  const report={schemaVersion:1,kind:'M6_GENUINE_BASELINE_SOURCE_BUILD',status:'RUNNING',sourceCommit,startedAt:new Date().toISOString(),steps:[],
    context,staging:owned,pathModel:fixedHostedPathModel(),
    boundaries:['Genuine pinned Git objects exported to a new private tree; primary checkout is never built or rewritten',
      'Baseline runtime source and version are not patched; original Windows preparation and staging scripts are used',
      'Node/Electron native preparation occurs only inside the private exported tree',
      'Unpacked application only: no installer execution, publishing, userData or compatibility PASS claim']};
  const save=()=>writeJson(output,report);
  async function command(name,executable,args,cwd,timeout) {
    const step={name,startedAt:new Date().toISOString(),status:'RUNNING'};report.steps.push(step);await save();console.log('BASELINE '+name);
    try {
      await verifyStaging(owned);
      const env=packageStageEnvironment(name,{...process.env,YARN_ENABLE_SCRIPTS:'false',YARN_ENABLE_GLOBAL_CACHE:'false',USE_HARD_LINKS:'false',
        PATH:dirname(process.execPath)+';'+(process.env.PATH??'')});
      if(name==='original-baseline-private-package-stage')step.nodeFsWorkerPoolSize=Number(env.UV_THREADPOOL_SIZE);
      delete env.ELECTRON_RUN_AS_NODE;delete env.ELECTRON_RENDERER_URL;
      delete env.GH_TOKEN;delete env.GITHUB_TOKEN;
      for(const key of Object.keys(env))if(/^GIT_(?:TRACE|CONFIG)|^GIT_CURL_VERBOSE$/.test(key))delete env[key];
      const result=await execute(executable,args,{cwd,env,timeout,maxBuffer:4*1024*1024,windowsHide:true});
      step.log=await writeLog(join(dirname(output),name+'.log'),result.stdout,result.stderr);step.status='PASS';return result;
    }catch(error){step.status='FAIL';step.exitCode=error.code??null;step.signal=error.signal??null;step.message=String(error.message).slice(0,1500);
      step.log=await writeLog(join(dirname(output),name+'.log'),error.stdout??'',error.stderr??error.message);throw error;}
    finally{step.finishedAt=new Date().toISOString();await save();}
  }
  try {
    const entries=(await git(['ls-tree','-rz','--full-tree',sourceCommit])).split('\0').filter(Boolean).map(line=>{
      const split=line.indexOf('\t'),[mode,type,object]=line.slice(0,split).split(' '),path=line.slice(split+1);
      assert.equal(type,'blob');assert.ok(['100644','100755'].includes(mode),'Symlinks/submodules are not accepted in the source baseline export');
      // Source executability is preserved by Git; both modes are ordinary files.
      validateExportEntry(mode,path);return {mode,object,path};
    });
    const longestSource=entries.map(entry=>join(checkout,entry.path)).sort((a,b)=>b.length-a.length)[0];
    report.sourcePathBudget={files:entries.length,maximum:longestSource.length,longest:longestSource,budget:WINDOWS_PATH_BUDGET};
    await save();assert.ok(longestSource.length<=WINDOWS_PATH_BUDGET,'Exported source path budget exceeded');
    await command('archive-source','git',['-C',sourceCheckout,'archive','--format=zip','--output',archive,sourceCommit],sourceCheckout,60000);
    report.sourceArchiveSha256=await hashFile(archive);
    const extract=createRequire(join(desktopRoot,'package.json'))('extract-zip');await extract(archive,{dir:checkout});
    const original=[];
    for(const entry of entries) {
      const path=join(checkout,entry.path);assert.ok(inside(checkout,resolve(path)));const stat=await lstat(path);assert.ok(stat.isFile()&&!stat.isSymbolicLink());
      original.push({...entry,sha256:await hashFile(path)});
    }
    const baseDesktop=join(checkout,'apps/desktop'),metadata=JSON.parse(await readFile(join(baseDesktop,'package.json'),'utf8'));
    assert.equal(metadata.version,'0.4.6');assert.equal(JSON.parse(await readFile(join(checkout,'package.json'),'utf8')).packageManager,'yarn@4.5.0');
    const yarnCli=values['yarn-cli']?resolve(values['yarn-cli']):join(dirname(process.execPath),'node_modules/corepack/dist/yarn.js');
    const yarnVersion=await command('yarn-version',process.execPath,[yarnCli,'--version'],checkout,120000);assert.equal(yarnVersion.stdout.trim(),'4.5.0');
    await command('locked-dependencies',process.execPath,[yarnCli,'install','--immutable','--mode=skip-build'],checkout,600000);
    const sourceRequire=createRequire(join(baseDesktop,'package.json'));
    assert.equal(JSON.parse(await readFile(sourceRequire.resolve('electron/package.json'),'utf8')).version,'33.4.11');
    await command('private-electron-download',process.execPath,[sourceRequire.resolve('electron/install.js')],baseDesktop,300000);
    const sqliteDirectory=dirname(sourceRequire.resolve('better-sqlite3/package.json')),prebuild=sourceRequire.resolve('prebuild-install/bin.js');
    assert.equal(JSON.parse(await readFile(join(sqliteDirectory,'package.json'),'utf8')).version,'11.10.0');
    const payloadPolicy=await baselinePayloadPolicy(checkout);
    report.pathBudgetBeforeNative=await measureDependencyPaths(checkout,payloadPolicy);await save();assertPathBudget(report.pathBudgetBeforeNative);
    await command('private-node-sqlite',process.execPath,[prebuild,'--runtime=node','--target='+process.versions.node,'--arch=x64'],sqliteDirectory,300000);
    if(values['core-input']) {
      const manifest=JSON.parse(await readFile(join(baseDesktop,'resources/xray/manifest.json'),'utf8')),core=resolve(values['core-input']);
      assert.equal(await hashFile(core),manifest.executableSha256,'Reusable core must equal the actual baseline pin');
      await copyFile(core,join(baseDesktop,'resources/xray/xray.exe'));report.reusedExactPinnedCoreSha256=manifest.executableSha256;
    }
    await command('original-baseline-xray-preparation',process.execPath,[join(baseDesktop,'scripts/prepare-xray.mjs')],baseDesktop,240000);
    await command('original-baseline-application-build',process.execPath,[join(baseDesktop,'node_modules/electron-vite/bin/electron-vite.js'),'build'],baseDesktop,300000);
    report.pathBudgetBeforeStage=await measureDependencyPaths(checkout,await baselinePayloadPolicy(checkout));await save();assertPathBudget(report.pathBudgetBeforeStage);
    report.applicationPathBudget=await measureApplicationPaths(checkout);await save();
    assert.ok(report.applicationPathBudget.maximum<=WINDOWS_PATH_BUDGET,'Generated application path budget exceeded');
    await command('original-baseline-private-package-stage',process.execPath,[join(checkout,'scripts/automation-implementation/package-stage.mjs')],checkout,600000);
    const staged=JSON.parse(await readFile(join(baseDesktop,'release/automation-staging/latest.json'),'utf8'));
    const executable=resolve(staged.executable);assert.ok(inside(checkout,executable));
    const inspected=await inspectWindowsPackage(executable,run);assert.equal(inspected.evidence.manifestSchemaVersion,1);
    assert.equal(inspected.evidence.mainSha256,await hashFile(join(baseDesktop,'out/main/index.js')),'Packaged main differs from genuine-source build');
    const changed=[];
    for(const entry of original)if(await hashFile(join(checkout,entry.path))!==entry.sha256)changed.push(entry.path);
    assert.deepEqual(changed,[],'A tracked baseline source/config was rewritten by the build');
    await verifyStaging(owned);
    report.sourceCodeUnchanged=true;report.sourceFiles=original;report.package=inspected.evidence;report.executable=executable;
    report.toolchain={node:process.versions.node,yarn:'4.5.0',electron:'33.4.11',nodeSqlite:'11.10.0',packaging:'original genuine-baseline scripts, --dir and publish never'};
    report.compatibilityResult='NOT_EXECUTED';report.status='PASS_BASELINE_SOURCE_PACKAGE';report.finishedAt=new Date().toISOString();await save();
    const inputPath=join(dirname(output),'baseline-input.json');await bindInput({role:'baseline',executable,receiptPath:output,output:inputPath});
    return {report,inputPath};
  }catch(error){report.status='FAIL';report.error=String(error.message).slice(0,4000);report.finishedAt=new Date().toISOString();await save();throw error;}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const {values}=parseArgs({strict:true,options:{'source-checkout':{type:'string'},'source-ref':{type:'string'},'yarn-cli':{type:'string'},'core-input':{type:'string'},output:{type:'string'}}});
  const result=await prepareBaseline(values);console.log(JSON.stringify({status:result.report.status,sourceCommit:result.report.sourceCommit,input:result.inputPath}));
}
