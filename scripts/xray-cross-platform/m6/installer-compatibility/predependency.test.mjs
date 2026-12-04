/** A real isolated Git source tree, without npm packages or native execution. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {mkdtemp,realpath,mkdir,readFile,writeFile,copyFile,rm,lstat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve,relative,isAbsolute,sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const here=dirname(fileURLToPath(import.meta.url)),root=resolve(here,'../../../..'),execute=promisify(execFile);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const clean=()=>Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_|TOKEN|SECRET|PASSWORD|^NODE_OPTIONS$|^NODE_PATH$|^GITHUB_|^PRODUCT_|^RUNNER_/i.test(key)));

for(const autocrlf of ['false','true'])test('predependency source freeze and failure collection without npm, private global core.autocrlf='+autocrlf,{timeout:180000},async t=>{
  const temporaryRoot=await realpath(tmpdir()),fixture=await realpath(await mkdtemp(join(temporaryRoot,'m6-predeps-')));
  t.after(async()=>{const suffix=relative(temporaryRoot,fixture);assert.ok(suffix&&!isAbsolute(suffix)&&suffix!=='..'&&!suffix.startsWith('..'+sep));await rm(fixture,{recursive:true,force:true});});
  const paths=['.github/workflows/xray-compatibility.yml','package.json','yarn.lock','.yarnrc.yml','apps/desktop/package.json',
    'apps/desktop/src','apps/desktop/scripts/xray','apps/desktop/scripts/fixtures/xray-app-peers.mjs',
    ...['networkServers.ts','network-test-key.pem','network-test-cert.pem','network-geo-cert.pem'].map(name=>'apps/desktop/tests/fixtures/'+name),
    'scripts/xray-cross-platform/m4/product/support.mjs',
    ...['run-windows.py','updater-config.mjs','crash-diagnostics.py','crash-events.ps1'].map(name=>'scripts/xray-cross-platform/m4/installation/windows/'+name),
    'scripts/xray-cross-platform/m6/compatibility','scripts/xray-cross-platform/m6/installer-compatibility'];
  const listed=(await execute('git',['ls-files','-z','--',...paths],{cwd:root,env:clean(),maxBuffer:4*1024*1024})).stdout.split('\0').filter(Boolean);
  // Include this just-created regression before its first source commit as well.
  const names=[...new Set([...listed,relative(root,fileURLToPath(import.meta.url)).split(sep).join('/')])].sort();
  assert.ok(names.length>100);assert.ok(names.every(name=>!name.split('/').includes('node_modules')&&!name.split('/').includes('.runtime')));
  for(const name of names){assert.ok(!name.startsWith('/')&&!name.split('/').includes('..'));const target=join(fixture,name);await mkdir(dirname(target),{recursive:true});await copyFile(join(root,name),target);
    if(/\.(?:mjs|py|json|yml|yaml|ts|tsx|c|h|txt|pem|md|css|svg)$/.test(name)) {
      const raw=await readFile(target),text=raw.toString('utf8');if(Buffer.from(text).equals(raw))await writeFile(target,text.replaceAll('\r\n','\n'));
    }
  }
  for(let folder=fixture;;folder=dirname(folder)){await assert.rejects(lstat(join(folder,'node_modules')),{code:'ENOENT'});if(dirname(folder)===folder)break;}
  // Only subprocesses use this task-owned Git profile. Real user/system Git
  // configuration is never edited; the regression covers a global EOL setting.
  const gitProfile=join(fixture,'test-git-profile');await mkdir(gitProfile);
  await writeFile(join(gitProfile,'.gitconfig'),'[core]\n\tautocrlf = '+autocrlf+'\n');
  const environment={...clean(),HOME:gitProfile,USERPROFILE:gitProfile,XDG_CONFIG_HOME:join(gitProfile,'.config'),
    GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0',M6_FIXTURE_AUTOCRLF:autocrlf};
  const git=async args=>(await execute('git',args,{cwd:fixture,env:environment,maxBuffer:4*1024*1024,timeout:30000})).stdout.trim();
  await git(['init','-q']);await git(['config','core.hooksPath',join(fixture,'.git/disabled-hooks')]);
  assert.equal(await git(['config','--get','core.autocrlf']),autocrlf);
  for(let offset=0;offset<names.length;offset+=48)await git(['add','--force','--',...names.slice(offset,offset+48)]);
  await git(['-c','user.name=M6 dependency boundary test','-c','user.email=m6@example.invalid','-c','commit.gpgsign=false','commit','-q','-m','isolated source fixture']);
  // Materialize the checkout representation after the index has LF bytes/stat
  // information, so an unchanged-index shortcut cannot conceal the old bug.
  if(autocrlf==='true')for(const name of names)if(/\.(?:mjs|py|json|yml|yaml|ts|tsx|c|h|txt|pem|md|css|svg)$/.test(name)) {
    const target=join(fixture,name),raw=await readFile(target),text=raw.toString('utf8');
    if(Buffer.from(text).equals(raw))await writeFile(target,text.replaceAll('\r\n','\n').replaceAll('\n','\r\n'));
  }
  // This one byte-pinned helper has a committed eol=lf attribute. Exercise
  // the actual checkout rule instead of our generic CRLF materialization.
  await git(['checkout-index','--force','--','scripts/xray-cross-platform/m6/compatibility/posix/ciphertext-snapshot.py']);
  const commit=await git(['rev-parse','HEAD']),ctx={sourceCommit:commit,runId:'123',runAttempt:'1'};
  const m4=join(fixture,'scripts/xray-cross-platform/evidence/m4/product-ci/win32-x64/environment.json');
  const source='scripts/xray-cross-platform/m6/compatibility/disabled/source-variant.mjs';
  const frozen={...ctx,sourceSha256:{[source]:sha(await readFile(join(fixture,source)))}};
  await mkdir(dirname(m4),{recursive:true});await writeFile(m4,JSON.stringify(frozen));
  const compat=join(fixture,'scripts/xray-cross-platform/m6/compatibility'),original=join(compat,'evidence/windows-roundtrip/environment.json');
  await mkdir(dirname(original),{recursive:true});
  const originalBytes=Buffer.from(JSON.stringify({...ctx,context:ctx,platformKey:'win32-x64',status:'PASS_NATIVE_IDENTITY',job:'product',sourceSha256:frozen.sourceSha256},null,2).replaceAll('\n','\r\n')+'\r\n');
  await writeFile(original,originalBytes);
  const disabled=join(compat,'disabled/evidence/windows');await mkdir(disabled,{recursive:true});
  const failure={...ctx,status:'FAIL',compatibilityResult:'NOT_EXECUTED',environmentSha256:sha(originalBytes),error:'dependency installation never began'};
  await writeFile(join(disabled,'gate.json'),JSON.stringify(failure));
  const driver=String.raw`
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile,writeFile,unlink} from 'node:fs/promises';
import {join} from 'node:path';
const req=createRequire(new URL('./apps/desktop/package.json',import.meta.url));
assert.throws(()=>req.resolve('yauzl'),{code:'MODULE_NOT_FOUND'});
const entry=await import('./scripts/xray-cross-platform/m6/installer-compatibility/ci.mjs');
const support=await import('./scripts/xray-cross-platform/m6/installer-compatibility/support.mjs');
const {CIPHERTEXT_HELPER_SHA256}=await import('./scripts/xray-cross-platform/m6/compatibility/disabled/runtime-contract.mjs');
const collector=await import('./scripts/xray-cross-platform/m6/compatibility/disabled/ci.mjs');
assert.equal(typeof entry.main,'function');assert.equal(typeof entry.collect,'function');
const before=await support.sources();assert.ok(Object.keys(before).length>100);
assert.ok(before['scripts/xray-cross-platform/m6/compatibility/disabled/source-variant.mjs']);
assert.ok(before['scripts/xray-cross-platform/m6/installer-compatibility/predependency.test.mjs']);
const helper=await support.ciphertextHelper(),helperBytes=await readFile(helper);
assert.equal(before['scripts/xray-cross-platform/m6/compatibility/posix/ciphertext-snapshot.py'],CIPHERTEXT_HELPER_SHA256);
assert.equal(await support.hashFile(helper),CIPHERTEXT_HELPER_SHA256);
await writeFile(helper,Buffer.concat([helperBytes,Buffer.from('# changed byte\n')]));
await assert.rejects(support.ciphertextHelper(),/CIPHERTEXT_HELPER_SOURCE_CHANGED/);
await writeFile(helper,Buffer.from(helperBytes.toString('utf8').replaceAll('\n','\r\n')));
await assert.rejects(support.ciphertextHelper(),/CIPHERTEXT_HELPER_SOURCE_CHANGED/);
await writeFile(helper,helperBytes);assert.equal(await support.ciphertextHelper(),helper);
const target=join(support.projectRoot,'scripts/xray-cross-platform/m6/compatibility/disabled/source-variant.mjs'),bytes=await readFile(target);
if(process.env.M6_FIXTURE_AUTOCRLF==='true') {
  const legacy=await promisify(execFile)('git',['diff','--name-only','--exit-code','HEAD','--','scripts/xray-cross-platform/m6/compatibility/disabled/source-variant.mjs'],
    {cwd:support.projectRoot,env:support.cleanEnvironment(),timeout:30000}).then(()=>assert.fail('The old sanitized environment must reproduce the CRLF false positive'),error=>error);
  assert.equal(legacy.code,1);assert.match(legacy.stdout,/source-variant[.]mjs/);
}
await writeFile(target,Buffer.concat([bytes,Buffer.from('\n// changed tracked source\n')]));
await assert.rejects(support.sources(),error=>error.message.startsWith('SOURCE_GIT_CHECK_FAILED ')&&error.diagnostic.operation==='clean-worktree'&&
  error.diagnostic.changedPaths.includes('scripts/xray-cross-platform/m6/compatibility/disabled/source-variant.mjs')&&error.message.length<1500);
const diagnostics=JSON.parse(await readFile(join(support.evidence,'commands.json'))),failure=diagnostics.at(-1);
assert.equal(failure.status,'FAIL');assert.equal(failure.lineEndings['core.autocrlf'],process.env.M6_FIXTURE_AUTOCRLF);
assert.ok(failure.stderr.length<=2048&&failure.checkedPaths.length<=48);assert.ok(!JSON.stringify(failure).includes('// changed tracked source'));
await writeFile(target,bytes);
const untracked=join(support.here,'untracked-freeze-source.mjs');await writeFile(untracked,'export const changed=true;\n');
await assert.rejects(support.sources());await unlink(untracked);
const m4=join(support.projectRoot,'scripts/xray-cross-platform/evidence/m4/product-ci/win32-x64/environment.json'),saved=await readFile(m4);
const bad=JSON.parse(saved);bad.sourceSha256[Object.keys(bad.sourceSha256)[0]]='0'.repeat(64);await writeFile(m4,JSON.stringify(bad));
await assert.rejects(support.sources(),/Original M4 source changed/);await writeFile(m4,saved);
assert.deepEqual(await support.sources(),before);
const ctx={sourceCommit:process.env.GITHUB_SHA,runId:process.env.GITHUB_RUN_ID,runAttempt:process.env.GITHUB_RUN_ATTEMPT};
const original=join(support.projectRoot,'scripts/xray-cross-platform/m6/compatibility/evidence/windows-roundtrip/environment.json'),raw=await readFile(original);
await collector.collect(ctx);
assert.deepEqual(await readFile(join(collector.uploadRoot,'environment.json')),raw);
const gate=JSON.parse(await readFile(join(collector.uploadRoot,'gate.json')));assert.equal(gate.status,'FAIL');assert.equal(gate.compatibilityResult,'NOT_EXECUTED');
const index=JSON.parse(await readFile(join(collector.uploadRoot,'artifact-index.json')));assert.deepEqual(index.files.map(row=>row.file),['environment.json','gate.json']);
await assert.rejects(collector.copyFrozenEnvironment({context:ctx,source:original+'.missing',destination:join(collector.uploadRoot,'missing.json')}),{code:'ENOENT'});
console.log(JSON.stringify({status:'PASS_NO_DEPENDENCIES',frozenFiles:Object.keys(before).length,sourceDriftRejected:true,untrackedSourceRejected:true,originalM4HashMismatchRejected:true,failureArtifactCollected:true}));
`;
  const driverPath=join(fixture,'predependency-driver.mjs');await writeFile(driverPath,driver);
  const env={...environment,GITHUB_SHA:commit,GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'1'};
  const result=await execute(process.execPath,[driverPath],{cwd:fixture,env,maxBuffer:1024*1024,timeout:120000});
  const report=JSON.parse(result.stdout.trim());assert.equal(report.status,'PASS_NO_DEPENDENCIES');assert.equal(report.failureArtifactCollected,true);
  // Real CLI imports must reach their existing local-machine refusal. Never
  // counterfeit hosted installation authorization or launch a native product.
  for(const [path,mode]of [['installer-compatibility/ci.mjs','record'],['installer-compatibility/ci.mjs','collect'],['compatibility/disabled/ci.mjs','collect']]) {
    const rejected=await execute(process.execPath,[join(fixture,'scripts/xray-cross-platform/m6',path),mode],{cwd:fixture,env,maxBuffer:65536,timeout:15000}).then(()=>assert.fail('Local hosted-only CLI must refuse'),error=>error);
    assert.ok(rejected.code===1||rejected.code===2);assert.doesNotMatch(rejected.stderr??'',/ERR_MODULE_NOT_FOUND|Cannot find package|yauzl/);
    assert.match(rejected.stderr??'',/FAIL/);
  }
});
