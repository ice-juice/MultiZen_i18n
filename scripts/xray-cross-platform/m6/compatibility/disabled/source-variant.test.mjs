import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,mkdir,writeFile,readFile,rm,link} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname,relative,isAbsolute,sep} from 'node:path';
import {POLICY_PATH,POLICY_EMPTY,TARGET,replacePolicy,deriveDisabledSource,git,snapshotPrimary,
  assertPrimaryUnchanged,assertIndependentObjects,cleanEnvironment} from './source-variant.mjs';
import {validatePreparation} from './contract.mjs';

const policy=eol=>Buffer.from(['// real source fixture',POLICY_EMPTY,'export const untouched = "中文";',''].join(eol));
async function fixture(t,{format='sha1',eol='\n',autocrlf='false'}={}) {
  const base=await realpath(await mkdtemp(join(tmpdir(),'m6d-test-'))),source=join(base,'b'),temp=join(base,'private');
  t.after(async()=>{const part=relative(await realpath(tmpdir()),base);assert.ok(part&&!isAbsolute(part)&&!part.startsWith('..'+sep)&&part!=='..');await rm(base,{recursive:true,force:true});});
  await mkdir(source);await mkdir(temp);await git(source,['init','--object-format='+format]);
  await git(source,['config','core.autocrlf',autocrlf]);
  await mkdir(dirname(join(source,POLICY_PATH)),{recursive:true});await writeFile(join(source,POLICY_PATH),policy(eol));
  await writeFile(join(source,'package.json'),'{"version":"0.4.6"}'+eol);await writeFile(join(source,'.gitignore'),'node_modules/'+eol);
  await git(source,['add','.']);const tree=(await git(source,['write-tree'])).trim();
  const commit=(await git(source,['commit-tree',tree],{input:'B fixture\n',env:{...cleanEnvironment(),GIT_AUTHOR_NAME:'fixture',GIT_AUTHOR_EMAIL:'fixture@example.invalid',
    GIT_COMMITTER_NAME:'fixture',GIT_COMMITTER_EMAIL:'fixture@example.invalid'}})).trim();
  await git(source,['update-ref','HEAD',commit]);await git(source,['tag','keep-this-B',commit]);
  await mkdir(join(source,'node_modules'));await writeFile(join(source,'node_modules/sentinel.node'),'not executable; native byte sentinel');
  return {source,temp,commit,derive:()=>deriveDisabledSource({sourceRoot:source,tempRoot:temp,baseCommit:commit,runId:'123',runAttempt:'1'})};
}
for(const eol of ['\n','\r\n'])test('policy replacement preserves '+JSON.stringify(eol)+' and unrelated UTF-8 bytes',()=>{
  const before=policy(eol),after=replacePolicy(before);
  assert.equal(after.toString(),before.toString().replace('Object.freeze([])','Object.freeze(["win32-x64"])'));
  assert.ok(before.equals(policy(eol)));
});
test('policy replacement rejects another target, pre-disabled, ambiguous and invalid UTF-8 source',()=>{
  assert.throws(()=>replacePolicy(policy('\n'),'darwin-arm64'));
  assert.throws(()=>replacePolicy(replacePolicy(policy('\n'))));
  assert.throws(()=>replacePolicy(Buffer.concat([policy('\n'),policy('\n')])));
  assert.throws(()=>replacePolicy(Buffer.concat([policy('\n'),Buffer.from([0xff])])));
});
for(const format of ['sha1','sha256'])test(format+' real objects give one-parent, one-policy-diff private D and preserve primary B',async t=>{
  const f=await fixture(t,{format}),before=await snapshotPrimary(f.source,f.commit),result=await f.derive(),p=result.provenance;
  assert.equal(p.objectFormat,format);assert.equal(p.disabledCommit.length,format==='sha1'?40:64);
  assert.equal(p.baseCommit,f.commit);assert.equal(p.compatibilityResult,'NOT_EXECUTED');assert.equal(p.sourceFiles.length,3);
  assert.equal((await git(result.checkout,['diff','--name-only',f.commit,'HEAD'])).trim(),POLICY_PATH);
  assert.equal((await git(result.checkout,['rev-list','--parents','-n','1','HEAD'])).trim(),p.disabledCommit+' '+f.commit);
  assert.deepEqual(await snapshotPrimary(f.source,f.commit),before);await result.verify();
  await writeFile(join(result.checkout,'package.json'),'{"version":"fake"}\n');
  await assert.rejects(result.verify,/tracked source changed/);await assertPrimaryUnchanged(f.source,before);
});
test('CRLF materialization follows effective Git config without modifying B',async t=>{
  const f=await fixture(t,{eol:'\r\n',autocrlf:'true'}),result=await f.derive();
  assert.equal(result.provenance.lineEndings['core.autocrlf'],'true');
  assert.ok((await readFile(join(result.checkout,POLICY_PATH),'utf8')).includes('\r\n'));
  await result.verify();
});
test('primary native edits and new refs are detected independently',async t=>{
  const f=await fixture(t),result=await f.derive();
  await writeFile(join(f.source,'node_modules/sentinel.node'),'changed ABI bytes');
  await assert.rejects(result.verify,/Original B source, refs or physical native modules changed/);
  await writeFile(join(f.source,'node_modules/sentinel.node'),'not executable; native byte sentinel');
  await git(f.source,['tag','unexpected-ref',f.commit]);
  await assert.rejects(result.verify,/Original B source, refs or physical native modules changed/);
});
test('dirty original B is rejected before private derivation',async t=>{
  const f=await fixture(t);await writeFile(join(f.source,'package.json'),'changed');
  await assert.rejects(f.derive,/B tracked source must be clean/);
});
test('private object remotes, alternates and hardlinks are rejected',async t=>{
  const f=await fixture(t),result=await f.derive(),root=result.checkout;
  await git(root,['remote','add','unexpected',f.source]);await assert.rejects(()=>assertIndependentObjects(root),/no remote/);
  await git(root,['remote','remove','unexpected']);
  const alternates=join(root,'.git/objects/info/alternates');await writeFile(alternates,join(f.source,'.git/objects'));
  await assert.rejects(()=>assertIndependentObjects(root),/alternates/);await rm(alternates);
  const sentinel=join(root,'.git/objects/shared');await link(join(f.source,'node_modules/sentinel.node'),sentinel);
  await assert.rejects(()=>assertIndependentObjects(root),/hardlinks/);
});
test('child build environment removes credentials and source/runtime injection',()=>{
  const env=cleanEnvironment({PATH:'safe',GITHUB_TOKEN:'secret',XRAY_ENGINE_GITHUB_TOKEN:'secret',ACTIONS_RUNTIME_TOKEN:'secret',GIT_DIR:'other',
    GIT_CONFIG_COUNT:'1',NODE_OPTIONS:'--require other',ELECTRON_RUN_AS_NODE:'1',MULTIZEN_XRAY_PREPARED_DIRECTORY:'other',YARN_ENABLE_SCRIPTS:'true',NPM_CONFIG_USERCONFIG:'other'});
  assert.equal(env.PATH,'safe');for(const key of ['GITHUB_TOKEN','XRAY_ENGINE_GITHUB_TOKEN','ACTIONS_RUNTIME_TOKEN','GIT_DIR','GIT_CONFIG_COUNT',
    'NODE_OPTIONS','ELECTRON_RUN_AS_NODE','MULTIZEN_XRAY_PREPARED_DIRECTORY','YARN_ENABLE_SCRIPTS','NPM_CONFIG_USERCONFIG'])assert.equal(env[key],undefined);
});
function contractFixture() {
  const source={kind:'M6_DECLARED_DISABLED_SOURCE',status:'PASS_DECLARED_DISABLED_SOURCE',target:TARGET,baseCommit:'b',disabledCommit:'d',soleParent:'b',
    baseTree:'bt',disabledTree:'dt',policy:{path:POLICY_PATH,disabledPlatforms:[TARGET],beforeSha256:'before',afterSha256:'after'}};
  const basePackage={manifestSchemaVersion:2,manifestSourceCommit:'b',version:'0.4.6',productName:'MultiZen',coreSha256:'core',runtimeVersion:'26.11.9',entryProtocol:'socks5',hostProtocolVersion:1,mainSha256:'b-main'};
  const configuration={status:'PASS_PACKAGED_UPDATER_CONFIGURATION',sha256:'a'.repeat(64),bytes:100,automaticUpdateExecuted:false,
    configuration:{provider:'github',owner:'ice-juice',repo:'MultiZen_i18n',updaterCacheDirName:'@multizendesktop-updater'}};
  return {source,basePackage,updater:{B:configuration,D:structuredClone(configuration)},disabledPackage:{...basePackage,manifestSourceCommit:'d',mainSha256:'d-main',hostSha256:'independently-compiled',packagedSqliteSha256:'sqlite'},
    identity:{appId:'com.multizen.desktop',productName:'MultiZen',version:'0.4.6',configUnchanged:true,hostSourceBlobUnchanged:true,coreManifestBlobUnchanged:true},
    entry:{status:'PASS_PACKAGE_ENTRY',target:TARGET,publish:'never',nativeRebuild:'native-rebuild.json',workspaceNativeGuard:'workspace-native-guard.json',isolatedApp:'stage/app',workspaceNativeFilesCompared:0},
    packaging:{status:'VERIFIED_PACKAGE_RESOURCES',platformKey:TARGET,sourceCommit:'d',runtime:{sourceCommit:'d'}},
    native:{status:'PASS_ISOLATED_ELECTRON_REBUILD',target:TARGET,electronVersion:'33.4.11',expectedAbi:'130',buildPath:'stage/app',projectRootPath:'stage/app',
      nativeFiles:[{file:'node_modules/better-sqlite3/build/Release/better_sqlite3.node',sha256:'sqlite'}]},
    guard:{status:'PASS_NATIVE_WORKSPACE_GUARD',changed:[],beforeCount:0,afterCount:0},originalB:{status:'PASS_ORIGINAL_B_UNCHANGED'},privateSourceVerified:true};
}
test('D preparation never claims runtime acceptance and permits normal independent host compilation',()=>{
  const result=validatePreparation(contractFixture());assert.equal(result.compatibilityResult,'NOT_EXECUTED');assert.equal(result.runtimeResult,'NOT_EXECUTED');
  assert.equal(result.status,'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION');assert.equal(result.hostBinaryEqualityRequired,false);
});
test('D cannot impersonate pristine B or use damaged assets, fake versions, unguarded native changes or publishing',()=>{
  const changes=[v=>v.disabledPackage.manifestSourceCommit='b',v=>v.packaging.sourceCommit='b',v=>v.disabledPackage.coreSha256='damaged',
    v=>v.disabledPackage.version='999.0.0',v=>v.identity.appId='different',v=>v.guard.changed.push('native'),v=>v.entry.publish='always',
    v=>v.native.nativeFiles=[],v=>v.privateSourceVerified=false,v=>v.source.policy.disabledPlatforms=['darwin-arm64'],
    v=>v.native.nativeFiles[0].sha256='replaced',v=>v.native.projectRootPath='outside',v=>v.guard.afterCount=1,
    v=>delete v.updater,v=>v.updater.D.sha256='b'.repeat(64)];
  for(const change of changes){const value=contractFixture();change(value);assert.throws(()=>validatePreparation(value));}
});
