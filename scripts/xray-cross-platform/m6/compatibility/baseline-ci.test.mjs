import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,readdir,symlink,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {createRequire} from 'node:module';
import {shortStaging,verifyStaging,noLinks,writeLog,MAX_LOG_BYTES,measureDependencyPaths,measureApplicationPaths} from './baseline-support.mjs';
import {fetchEnvironment,fetchBaseline,collectEvidence,validateSourceIdentities} from './baseline-ci.mjs';
import {BASELINE_REMOTE} from './inputs.mjs';
import {desktopRoot} from '../../m4/product/support.mjs';
import {packageStageEnvironment} from './prepare-windows-baseline.mjs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';

async function fixture(t) {
  // Hosted Windows TEMP may contain RUNNER~1. Canonicalize only the new owned
  // fixture; production noLinks still rejects aliases and redirected paths.
  const path=await realpath(await mkdtemp(join(tmpdir(),'m6-pure-')));
  // This is the exact newly created test fixture, never a product/user directory.
  t.after(()=>rm(path,{recursive:true,force:true}));return path;
}

test('short staging is newly owned, canonical, and rejects a changed owner marker',async t=>{
  const temp=await fixture(t),owned=await shortStaging({temp,runId:'12',runAttempt:'1'},BASELINE_REMOTE);
  assert.equal(dirname(owned.directory),temp);assert.match(owned.directory,/m6-[A-Za-z0-9]{6}$/);
  assert.equal(owned.checkout,join(owned.directory,'s'));await verifyStaging(owned);
  await writeFile(owned.marker,'changed');await assert.rejects(()=>verifyStaging(owned),/ownership changed/);
});

test('path checking rejects a Windows junction or POSIX directory symlink in any ancestor',async t=>{
  const temp=await fixture(t),target=join(temp,'real'),redirect=join(temp,'redirect');
  await mkdir(target);await writeFile(join(target,'file.json'),'{}');
  await symlink(target,redirect,process.platform==='win32'?'junction':'dir');
  await assert.rejects(()=>noLinks(join(redirect,'file.json')),/Link or special path rejected/);
});

test('installed-tree path measurement includes a not-yet-created SQLite binding and generated application resources',
  {skip:process.platform!=='win32'},async t=>{
  const temp=await fixture(t),desktop=join(temp,'apps/desktop'),sqlite=join(desktop,'node_modules/better-sqlite3');
  await mkdir(sqlite,{recursive:true});await writeFile(join(sqlite,'package.json'),'{"name":"better-sqlite3"}');
  const modules=await measureDependencyPaths(temp);
  assert.equal(modules.observedFiles,1);assert.deepEqual(modules.anticipatedNativeBindings,['better-sqlite3/build/Release/better_sqlite3.node']);
  assert.ok(modules.maxima.unpacked.path.endsWith('better_sqlite3.node'));
  assert.deepEqual(await readdir(sqlite),['package.json'],'Measuring a future binding must not create it');
  await mkdir(join(desktop,'out/main'),{recursive:true});await writeFile(join(desktop,'out/main/index.js'),'fixture');
  await mkdir(join(desktop,'resources/companion'),{recursive:true});await writeFile(join(desktop,'resources/companion/manifest.json'),'{}');
  const application=await measureApplicationPaths(temp);assert.equal(application.observedFiles,2);
  assert.ok(application.longest.includes('output\\win-unpacked\\resources\\companion'));
});

test('the real pinned builder excludes map and declaration payloads but retains the long JavaScript path and native bindings',async t=>{
  const temp=await fixture(t),app=join(temp,'app'),camoufox=join(app,'node_modules/camoufox-js');
  const lru=join(camoufox,'node_modules/lru-cache'),browser=join(lru,'dist/commonjs/browser');await mkdir(browser,{recursive:true});
  await writeFile(join(camoufox,'package.json'),'{"name":"camoufox-js"}');
  const names=['diagnostics-channel-browser.d.ts.map','diagnostics-channel-browser.js.map','diagnostics-channel.d.ts','diagnostics-channel.js','binding.node'];
  for(const name of names)await writeFile(join(browser,name),'fixture');
  const require=createRequire(join(desktopRoot,'package.json'));
  assert.equal(require('app-builder-lib/package.json').version,'25.1.8');
  const {getNodeModuleFileMatcher}=require('app-builder-lib/out/fileMatcher.js');
  const {computeNodeModuleFileSets}=require('app-builder-lib/out/util/appFileCopier.js'),{Platform}=require('app-builder-lib/out/core.js');
  const config={files:['out/**/*','package.json','!**/*.map','!node_modules/@multizen/**']};
  const info={config,appInfo:{type:'commonjs'},getNodeDependencyInfo:()=>({value:Promise.resolve([
    {name:'camoufox-js',dir:camoufox,conflictDependency:[{name:'lru-cache',dir:lru}]},
  ])})};
  const matcher=getNodeModuleFileMatcher(app,join(temp,'output'),value=>value,{}, {config,debugLogger:{isEnabled:false}});
  const sets=await computeNodeModuleFileSets({config,info,platform:Platform.WINDOWS},matcher);
  const actual=new Set(sets.flatMap(set=>set.files));
  for(const name of names)assert.equal(actual.has(join(browser,name)),['diagnostics-channel.js','binding.node'].includes(name),name);
  assert.deepEqual((await readdir(browser)).sort(),[...names].sort(),'Payload selection must not delete source or staging files');
});

test('legacy duplicate destination copying uses one filesystem worker only in the isolated package-stage child',async t=>{
  const temp=await fixture(t),original=join(temp,'original'),staged=join(temp,'staged');await mkdir(original);await mkdir(staged);
  const payload=Buffer.alloc(512*1024,0x61),expected=createHash('sha256').update(payload).digest('hex');
  await writeFile(join(original,'xray.exe'),payload);await writeFile(join(staged,'xray.exe'),payload);
  const script=join(temp,'copy.cjs');
  await writeFile(script,`const {createRequire}=require('node:module'),r=createRequire(${JSON.stringify(join(desktopRoot,'package.json'))});
const {doMergeConfigs}=r('app-builder-lib/out/util/config/config.js'),{getFileMatchers,copyFiles}=r('app-builder-lib/out/fileMatcher.js');
const {readFile}=require('node:fs/promises'),{createHash}=require('node:crypto'),{join}=require('node:path');
(async()=>{const base=process.argv[2],output=join(base,'output');
const config=doMergeConfigs([{extraResources:[{from:join(base,'original'),to:'xray',filter:['*.exe']}]},{extraResources:[{from:join(base,'staged'),to:'xray'}]}]);
const matchers=getFileMatchers(config,'extraResources',output,{defaultSrc:base,globalOutDir:output,customBuildOptions:{},macroExpander:x=>x});
await copyFiles(matchers);console.log(JSON.stringify({workerPool:process.env.UV_THREADPOOL_SIZE,mappings:matchers.length,sameDestination:matchers[0].to===matchers[1].to,
sha256:createHash('sha256').update(await readFile(join(output,'xray/xray.exe'))).digest('hex')}));})();`);
  const inherited={...process.env,UV_THREADPOOL_SIZE:'4',USE_HARD_LINKS:'false'};
  assert.equal(packageStageEnvironment('locked-dependencies',inherited).UV_THREADPOOL_SIZE,'4');
  const env=packageStageEnvironment('original-baseline-private-package-stage',inherited);assert.equal(inherited.UV_THREADPOOL_SIZE,'4');
  const result=JSON.parse((await promisify(execFile)(process.execPath,[script,temp],{env,windowsHide:true,timeout:30000,maxBuffer:8192})).stdout.trim());
  assert.deepEqual(result,{workerPool:'1',mappings:2,sameDestination:true,sha256:expected});
});

test('fetch authentication is scoped to child environment with trace and inherited Git injection removed',()=>{
  const env=fetchEnvironment({GH_TOKEN:'fixture-secret',GITHUB_TOKEN:'other',GIT_TRACE:'1',GIT_TRACE_CURL:'1',
    GIT_CURL_VERBOSE:'1',GIT_CONFIG_COUNT:'99',GIT_CONFIG_KEY_9:'unsafe',PATH:'path'});
  assert.equal(env.GH_TOKEN,undefined);assert.equal(env.GITHUB_TOKEN,undefined);assert.equal(env.GIT_TRACE,undefined);
  assert.equal(env.GIT_TRACE_CURL,undefined);assert.equal(env.GIT_CONFIG_KEY_9,undefined);assert.equal(env.GIT_CURL_VERBOSE,undefined);
  assert.equal(env.GIT_CONFIG_COUNT,'2');assert.equal(env.GIT_CONFIG_KEY_1,'credential.helper');assert.equal(env.GIT_CONFIG_VALUE_1,'');
  assert.equal(env.GIT_CONFIG_VALUE_0,'AUTHORIZATION: basic '+Buffer.from('x-access-token:fixture-secret').toString('base64'));
});

test('current verification code and the genuine old baseline retain separate source and run identities',()=>{
  const context={sourceCommit:'2'.repeat(64),runId:'123',runAttempt:'2'};
  const environment={...context,status:'PASS_NATIVE_IDENTITY',platformKey:'win32-x64'};
  const build={sourceCommit:BASELINE_REMOTE,context:{...context}};
  validateSourceIdentities(context,environment,build);
  assert.throws(()=>validateSourceIdentities(context,{...environment,sourceCommit:BASELINE_REMOTE},build),/Verification identity differs/);
  assert.throws(()=>validateSourceIdentities(context,environment,{...build,sourceCommit:context.sourceCommit}),/pinned old commit/);
  assert.throws(()=>validateSourceIdentities(context,environment,{...build,context:{...context,runId:'different-run'}}),/context differs/);
  const oldContext={...context,sourceCommit:BASELINE_REMOTE};
  assert.throws(()=>validateSourceIdentities(oldContext,{...environment,...oldContext},{...build,context:oldContext}),/cannot stand in/);
});

function fakeGit(changeRefs=false) {
  const calls=[];let refsRead=0;
  return {calls,execute:async(command,args,options)=>{
    calls.push({command,args,options});
    if(args[0]==='fetch')return {stdout:''};
    if(args[0]==='remote')return {stdout:'https://github.com/ice-juice/MultiZen_i18n.git\n'};
    if(args[0]==='for-each-ref')return {stdout:++refsRead>1&&changeRefs?'refs/heads/main changed':'refs/heads/main unchanged'};
    if(args.includes('--show-object-format'))return {stdout:'sha256\n'};
    if(args.at(-1)==='HEAD')return {stdout:'2'.repeat(64)};
    if(args.at(-1)===BASELINE_REMOTE+'^{commit}')return {stdout:BASELINE_REMOTE};
    if(args.at(-1)===BASELINE_REMOTE+'^{tree}')return {stdout:'3'.repeat(64)};
    throw new Error('Unexpected command');
  }};
}

test('baseline fetch requests only the exact object and refuses changed refs',async t=>{
  const temp=await fixture(t),mock=fakeGit(),output=join(temp,'fetch.json');
  const result=await fetchBaseline({}, {GH_TOKEN:'fixture-secret'},mock.execute,output);
  assert.equal(result.status,'PASS_EXACT_BASELINE_OBJECT_PRESENT');assert.equal(result.refsUnchanged,true);
  const fetch=mock.calls.find(call=>call.args[0]==='fetch');
  assert.deepEqual(fetch.args,['fetch','--no-tags','--no-prune','--no-write-fetch-head','--no-recurse-submodules','--no-auto-maintenance','--refmap=','origin',BASELINE_REMOTE]);
  assert.ok(!JSON.stringify(fetch.args).includes('fixture-secret'));
  const failure=fakeGit(true);await assert.rejects(()=>fetchBaseline({}, {GH_TOKEN:'fixture-secret'},failure.execute,output),/changed HEAD or a ref/);
  assert.equal(JSON.parse(await readFile(output,'utf8')).status,'FAIL');
});

test('command logs preserve both ends within their byte bound and can be uploaded after a failed command',async t=>{
  const temp=await fixture(t),source=join(temp,'evidence'),destination=join(temp,'upload');await mkdir(source);
  const record=await writeLog(join(source,'pure-tests.log'),'begin\n'+'x'.repeat(2*MAX_LOG_BYTES),'end-failure');
  assert.equal(record.truncated,true);assert.ok(record.bytes<=MAX_LOG_BYTES);
  const text=await readFile(join(source,'pure-tests.log'),'utf8');assert.ok(text.startsWith('begin'));assert.ok(text.endsWith('end-failure'));
  const report=await collectEvidence(source,destination);assert.equal(report.compatibilityResult,'NOT_EXECUTED');assert.equal(report.packagesUploaded,false);
  assert.deepEqual((await readdir(destination)).sort(),['evidence-index.json','pure-tests.log']);
});

test('artifact collection rejects packages and oversized logs before copying any evidence',async t=>{
  const temp=await fixture(t),source=join(temp,'evidence'),destination=join(temp,'upload');await mkdir(source);
  await writeFile(join(source,'baseline-build.json'),'{}');await writeFile(join(source,'package.exe'),'fixture');
  await assert.rejects(()=>collectEvidence(source,destination),/Unexpected evidence file/);assert.deepEqual(await readdir(destination),[]);
  await rm(join(source,'package.exe'));await writeFile(join(source,'pure-tests.log'),'x'.repeat(MAX_LOG_BYTES+1));
  await assert.rejects(()=>collectEvidence(source,destination),/exceeds its bound/);assert.deepEqual(await readdir(destination),[]);
});
