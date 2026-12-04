/** Bounded CI evidence and private Windows baseline staging; no product launch. */
import assert from 'node:assert/strict';
import {machine} from 'node:os';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {lstat,realpath,mkdtemp,mkdir,readFile,writeFile,readdir} from 'node:fs/promises';
import {dirname,join,resolve,parse,relative,sep,win32,isAbsolute} from 'node:path';
import {hashFile,inside,projectRoot} from '../../m4/product/support.mjs';

export const MAX_JSON_BYTES=2*1024*1024,MAX_LOG_BYTES=1024*1024,MAX_EVIDENCE_BYTES=16*1024*1024;
export const WINDOWS_PATH_BUDGET=240;
export const STAGE_UUID='00000000-0000-0000-0000-000000000000';
const payloadRules={kind:'PINNED_BASELINE_PAYLOAD_FILTERS',builderVersion:'25.1.8',excludedSuffixes:['.map','.d.ts']};
const builderFilterSources={
  'out/fileMatcher.js':'55003e18726ba1fcfc56f2a00e9ece624f4ec522426cc0e18a8f0651534ef079',
  'out/util/appFileCopier.js':'2799fbd0535c7e6e2e9383deac16a33d3298d7a9ccc7b8beb7a64713e5a4a799',
  'out/util/NodeModuleCopyHelper.js':'0af657de017fa8832087f86e972ba5022f0995a6a5fb1398354d8c837c6bf53e',
};

export async function baselinePayloadPolicy(checkout) {
  const desktop=join(checkout,'apps/desktop'),require=createRequire(join(desktop,'package.json'));
  const metadata=await noLinks(require.resolve('app-builder-lib/package.json')),builder=dirname(metadata);
  assert.ok(inside(checkout,builder),'Baseline packager must be installed in the private export');
  assert.equal(JSON.parse(await readFile(metadata,'utf8')).version,payloadRules.builderVersion);
  const configPath=await noLinks(join(desktop,'electron-builder.yml'));
  const config=createRequire(metadata)('js-yaml').load(await readFile(configPath,'utf8'));
  assert.deepEqual(config.files,['out/**/*','package.json','!**/*.map','!node_modules/@multizen/**'],'Baseline payload patterns changed');
  assert.deepEqual(config.asarUnpack,['**/*.node','node_modules/better-sqlite3/**/*','node_modules/playwright-core/**/*','node_modules/camoufox-js/**/*']);
  assert.ok(!config.onNodeModuleFile&&!config.disableDefaultIgnoredFiles,'Baseline default filters must remain active');
  const sources={'apps/desktop/electron-builder.yml':await hashFile(configPath)};
  for(const [name,expected]of Object.entries(builderFilterSources)) {
    const path=await noLinks(join(builder,name)),hash=await hashFile(path);
    assert.equal(hash,expected,'Pinned baseline file-selection implementation changed: '+name);
    sources[relative(checkout,path).split(sep).join('/')]=hash;
  }
  return {...payloadRules,sources,scope:'Only proven excluded final payload suffixes; source and robocopy inventories stay complete'};
}

export function requireHostedBuild(environment,platform=process.platform,arch=process.arch,nativeMachine=machine()) {
  assert.equal(platform+'-'+arch,'win32-x64','Native Windows x64 Node is required');
  assert.ok(['AMD64','X86_64'].includes(nativeMachine.toUpperCase()),'Native Windows x64 CPU is required');
  assert.equal(environment.GITHUB_ACTIONS,'true','Baseline preparation is restricted to the disposable CI Windows runner');
  assert.equal(environment.RUNNER_OS,'Windows');assert.equal(environment.RUNNER_ARCH,'X64');
  assert.equal(environment.RUNNER_ENVIRONMENT,'github-hosted','Self-hosted runners cannot build this baseline');
  assert.equal(environment.PROCESSOR_ARCHITECTURE?.toUpperCase(),'AMD64');
  assert.ok(!environment.PROCESSOR_ARCHITEW6432,'Emulated/WOW64 processes cannot build this baseline');
  for(const key of ['GITHUB_RUN_ID','GITHUB_RUN_ATTEMPT'])assert.match(environment[key]??'',/^[1-9][0-9]*$/,'CI run identity is required');
  assert.match(environment.GITHUB_SHA??'',/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/,'CI source identity is required');
}

export async function noLinks(path) {
  const absolute=resolve(path),root=parse(absolute).root;
  let current=root;
  for(const name of ['',...relative(root,absolute).split(sep).filter(Boolean)]) {
    if(name)current=join(current,name);
    const stat=await lstat(current);
    assert.ok(!stat.isSymbolicLink()&&(stat.isDirectory()||current===absolute&&stat.isFile()),'Link or special path rejected: '+current);
    assert.equal(resolve(await realpath(current)).toLowerCase(),current.toLowerCase(),'Redirected path rejected: '+current);
  }
  return absolute;
}

export async function hostedContext(environment=process.env) {
  requireHostedBuild(environment);assert.equal(process.versions.node,'22.23.5');assert.equal(process.versions.modules,'127');
  assert.ok(environment.GITHUB_WORKSPACE&&isAbsolute(environment.GITHUB_WORKSPACE),'Absolute CI checkout is required');
  assert.equal((await noLinks(environment.GITHUB_WORKSPACE)).toLowerCase(),projectRoot.toLowerCase(),'CI checkout differs from the executing source');
  assert.ok(environment.RUNNER_TEMP&&isAbsolute(environment.RUNNER_TEMP),'Absolute RUNNER_TEMP is required');
  const temp=await noLinks(environment.RUNNER_TEMP);assert.ok((await lstat(temp)).isDirectory());
  return {platform:process.platform,arch:process.arch,nativeMachine:machine(),node:process.versions.node,nodeAbi:process.versions.modules,
    runnerEnvironment:environment.RUNNER_ENVIRONMENT,runId:environment.GITHUB_RUN_ID,runAttempt:environment.GITHUB_RUN_ATTEMPT,
    sourceCommit:environment.GITHUB_SHA,workspace:projectRoot,temp};
}

export async function shortStaging(context,sourceCommit) {
  await noLinks(context.temp);
  const directory=await mkdtemp(join(context.temp,'m6-')),checkout=join(directory,'s');
  assert.ok(inside(context.temp,directory)&&dirname(directory)===context.temp);
  await noLinks(directory);await mkdir(checkout);await noLinks(checkout);
  const marker=join(directory,'m6-owner.json');
  await writeFile(marker,JSON.stringify({kind:'M6_BASELINE_PRIVATE_STAGING',nonce:randomUUID(),runId:context.runId,
    runAttempt:context.runAttempt,sourceCommit,checkout},null,2)+'\n',{flag:'wx'});
  const markerSha256=await hashFile(marker);
  return {directory,checkout,marker,markerSha256,cleanup:'Disposable hosted runner lifetime; no recursive deletion'};
}

export async function verifyStaging(owned) {
  await noLinks(owned.directory);await noLinks(owned.checkout);await noLinks(owned.marker);
  assert.equal(await hashFile(owned.marker),owned.markerSha256,'Private staging ownership changed');
  assert.equal(dirname(owned.checkout),owned.directory);
}

export async function writeJson(path,value) {
  const data=JSON.stringify(value,null,2)+'\n';assert.ok(Buffer.byteLength(data)<=MAX_JSON_BYTES,'JSON evidence exceeds its limit');
  await writeFile(path,data);
}

export async function writeLog(path,stdout='',stderr='') {
  const data=Buffer.from(String(stdout)+'\n'+String(stderr));
  const notice=Buffer.from('\n[bounded evidence: middle of command output omitted]\n');
  const half=Math.floor((MAX_LOG_BYTES-notice.length)/2);
  const kept=data.length>MAX_LOG_BYTES?Buffer.concat([data.subarray(0,half),notice,data.subarray(-half)]):data;
  await writeFile(path,kept);
  return {file:parse(path).base,bytes:kept.length,originalBytes:data.length,truncated:data.length>MAX_LOG_BYTES,sha256:await hashFile(path)};
}

export function buildPathBudget(checkout,modulePaths,payloadPolicy) {
  assert.ok(win32.isAbsolute(checkout));
  if(payloadPolicy) {
    assert.equal(payloadPolicy.kind,payloadRules.kind);assert.equal(payloadPolicy.builderVersion,payloadRules.builderVersion);
    assert.deepEqual(payloadPolicy.excludedSuffixes,payloadRules.excludedSuffixes,'Unproved payload exclusions are not accepted');
  }
  const desktop=win32.join(checkout,'apps/desktop'),stage=win32.join(desktop,'release/automation-staging',STAGE_UUID);
  const groups={source:[],stagingCopy:[],unpacked:[]},unfiltered=[];let excludedUnpackedFiles=0;
  for(const item of modulePaths) {
    const path=item.replaceAll('\\','/');
    assert.ok(path&&!win32.isAbsolute(path)&&!path.includes(':')&&path.split('/').every(part=>part&&part!=='.'&&part!=='..'));
    groups.source.push(win32.join(desktop,'node_modules',path));
    groups.stagingCopy.push(win32.join(stage,'app/node_modules',path));
    if(path.endsWith('.node')||/^(better-sqlite3|playwright-core|camoufox-js)\//.test(path)) {
      const destination=win32.join(stage,'output/win-unpacked/resources/app.asar.unpacked/node_modules',path);unfiltered.push(destination);
      if(payloadPolicy?.excludedSuffixes.some(suffix=>path.endsWith(suffix)))excludedUnpackedFiles++;
      else groups.unpacked.push(destination);
    }
  }
  const maxima=Object.fromEntries(Object.entries(groups).map(([name,paths])=>{
    const path=paths.sort((a,b)=>b.length-a.length||a.localeCompare(b))[0]??null;
    return [name,{path,characters:path?.length??0}];
  }));
  return {checkout,budget:WINDOWS_PATH_BUDGET,units:'Windows UTF-16 code units; excludes terminating NUL',
    stageUuidCharacters:STAGE_UUID.length,modulePaths:modulePaths.length,maxima,
    payloadPolicy:payloadPolicy??null,excludedUnpackedFiles,
    unfilteredUnpackedMaximum:unfiltered.length?Math.max(...unfiltered.map(path=>path.length)):0,
    maximum:Math.max(...Object.values(maxima).map(item=>item.characters))};
}

export function assertPathBudget(budget) {
  assert.ok(budget.modulePaths>0&&budget.maximum<=WINDOWS_PATH_BUDGET,'Windows baseline path budget exceeded: '+budget.maximum+' > '+WINDOWS_PATH_BUDGET);
}

export async function measureDependencyPaths(checkout,payloadPolicy) {
  const root=join(checkout,'apps/desktop/node_modules'),pending=[root],paths=[],sqlite=[];
  while(pending.length) {
    const directory=pending.pop();
    for(const entry of await readdir(directory,{withFileTypes:true})) {
      if(entry.isSymbolicLink())continue; // The original robocopy uses /XJ.
      const path=join(directory,entry.name),portable=relative(root,path).split(sep).join('/');
      if(portable==='@multizen')continue; // Explicit exclusion in the original stage script.
      if(entry.isDirectory()) {
        pending.push(path);
        if(entry.name==='better-sqlite3') {
          const metadata=JSON.parse(await readFile(join(path,'package.json'),'utf8'));
          if(metadata.name==='better-sqlite3')sqlite.push(portable+'/build/Release/better_sqlite3.node');
        }
      }else {assert.ok(entry.isFile(),'Special dependency entry rejected');paths.push(portable);}
      assert.ok(paths.length+pending.length<150000,'Dependency path inventory exceeds its bound');
    }
  }
  assert.ok(sqlite.length,'Real SQLite package is required');
  return {observedFiles:paths.length,anticipatedNativeBindings:sqlite,
    ...buildPathBudget(checkout,[...new Set([...paths,...sqlite])],payloadPolicy)};
}

export async function measureApplicationPaths(checkout) {
  const desktop=join(checkout,'apps/desktop'),stage=win32.join(checkout,'apps/desktop/release/automation-staging',STAGE_UUID);
  const projected=[];let observedFiles=0;
  for(const subtree of ['out','resources']) {
    const base=join(desktop,subtree),pending=[base];await noLinks(base);
    while(pending.length) {
      const directory=pending.pop();
      for(const entry of await readdir(directory,{withFileTypes:true})) {
        assert.ok(!entry.isSymbolicLink(),'Generated application links are not accepted');
        const path=join(directory,entry.name);
        if(entry.isDirectory())pending.push(path);
        else {
          assert.ok(entry.isFile(),'Generated application special entry rejected');observedFiles++;
          const name=relative(base,path);
          projected.push(win32.join(stage,'app',subtree,name));
          if(subtree==='resources') {
            const [first,...rest]=name.split(sep);
            if(['xray','tray','companion','linux'].includes(first))
              projected.push(win32.join(stage,'output/win-unpacked/resources',first==='linux'?'linux-sandbox':first,...rest));
          }
          assert.ok(observedFiles<10000,'Generated application inventory exceeds its bound');
        }
      }
    }
  }
  assert.ok(observedFiles>0,'Generated application is empty');
  const longest=projected.sort((a,b)=>b.length-a.length||a.localeCompare(b))[0];
  return {observedFiles,budget:WINDOWS_PATH_BUDGET,maximum:longest.length,longest};
}

export function fixedHostedPathModel() {
  const prefix='D:\\a\\MultiZen_i18n\\MultiZen_i18n';
  const representative=['better-sqlite3/build/Release/better_sqlite3.node',
    'better-sqlite3/build/Release/obj/sqlite3/sqlite3.obj',
    'better-sqlite3/deps/sqlite3/sqlite3.c',
    '@modelcontextprotocol/sdk/node_modules/ajv/dist/vocabularies/unevaluated/unevaluatedProperties.js.map',
    'camoufox-js/node_modules/lru-cache/dist/commonjs/browser/diagnostics-channel-browser.d.ts.map',
    'camoufox-js/node_modules/lru-cache/dist/commonjs/browser/diagnostics-channel.d.ts',
    'camoufox-js/node_modules/lru-cache/dist/commonjs/browser/diagnostics-channel.js'];
  const oldCheckout=win32.join(prefix,'scripts/xray-cross-platform/m6/compatibility/.runtime/source-build',STAGE_UUID,'source');
  const priorCheckout='D:\\a\\_temp\\m6a-123456\\s',shortCheckout='D:\\a\\_temp\\m6-123456\\s';
  return {kind:'FIXED_HOSTED_PATH_MODEL',scope:'Representative model, not an exhaustive baseline dependency inventory; actual private lockfile installation is measured before staging',
    hostedCheckout:prefix,old:buildPathBudget(oldCheckout,representative),
    priorShortUnfiltered:buildPathBudget(priorCheckout,representative),priorShortPayload:buildPathBudget(priorCheckout,representative,payloadRules),
    short:buildPathBudget(shortCheckout,representative,payloadRules),
    sqliteBinding:{old:buildPathBudget(oldCheckout,[representative[0]]).maxima,short:buildPathBudget(shortCheckout,[representative[0]]).maxima},
    compilerObjectPath:'Conservative model only; original scripts install prebuilt SQLite and do not run a local compiler for SQLite'};
}
