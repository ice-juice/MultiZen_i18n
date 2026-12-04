import test from 'node:test';
import assert from 'node:assert/strict';
import {requireBaselineCommit,requireHostedBuild,validateExportEntry} from './prepare-windows-baseline.mjs';
import {BASELINE_LOCAL,BASELINE_REMOTE} from './inputs.mjs';
import {fixedHostedPathModel,assertPathBudget,buildPathBudget} from './baseline-support.mjs';

const hosted={GITHUB_ACTIONS:'true',RUNNER_OS:'Windows',RUNNER_ARCH:'X64',RUNNER_ENVIRONMENT:'github-hosted',
  PROCESSOR_ARCHITECTURE:'AMD64',GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'1',GITHUB_SHA:'1'.repeat(64)};
test('genuine baseline references are pinned, and current HEAD or a fabricated version reference are refused',()=>{
  requireBaselineCommit(BASELINE_LOCAL);requireBaselineCommit(BASELINE_REMOTE);
  for(const value of ['HEAD','v0.4.6','f'.repeat(40),'f'.repeat(64)])assert.throws(()=>requireBaselineCommit(value));
});
test('building the old application cannot run accidentally on this workstation or the wrong native target',()=>{
  requireHostedBuild(hosted,'win32','x64','x86_64');requireHostedBuild(hosted,'win32','x64','AMD64');
  for(const patch of [{GITHUB_ACTIONS:undefined},{RUNNER_ENVIRONMENT:'self-hosted'},{RUNNER_ARCH:'ARM64'},
    {PROCESSOR_ARCHITECTURE:'ARM64'},{PROCESSOR_ARCHITEW6432:'AMD64'},{GITHUB_RUN_ID:''},{GITHUB_RUN_ATTEMPT:'0'},{GITHUB_SHA:'HEAD'}])
    assert.throws(()=>requireHostedBuild({...hosted,...patch},'win32','x64','x86_64'));
  for(const [platform,arch,machine] of [['linux','x64','x86_64'],['win32','arm64','ARM64'],['win32','x64','ARM64'],['win32','ia32','AMD64']])
    assert.throws(()=>requireHostedBuild(hosted,platform,arch,machine));
});

test('short private export keeps the actual old UUID staging and native payload below the Windows path budget',()=>{
  const model=fixedHostedPathModel();
  assert.ok(model.old.maxima.unpacked.characters>260);assert.ok(model.old.maxima.stagingCopy.characters>260);
  assertPathBudget(model.short);assert.throws(()=>assertPathBudget(model.old));
  assert.equal(model.priorShortUnfiltered.maximum,255);assert.equal(model.priorShortPayload.maximum,241);
  assert.equal(model.short.maxima.unpacked.characters,240);
  assert.ok(model.short.maxima.unpacked.path.endsWith('diagnostics-channel.js'));
  assert.equal(model.short.maxima.stagingCopy.characters,218,'Map files must still count in the raw robocopy stage');
  assert.equal(model.short.excludedUnpackedFiles,2);assert.equal(model.short.unfilteredUnpackedMaximum,254);
  assert.throws(()=>assertPathBudget(buildPathBudget('D:\\'+('long'.repeat(50)),['better-sqlite3/build/Release/better_sqlite3.node'])));
  for(const name of ['../outside','C:/outside','safe/file:stream'])assert.throws(()=>buildPathBudget('D:\\private',[name]));
});
test('source export rejects symlinks, traversal and Windows alternate-data paths before extraction',()=>{
  validateExportEntry('100644','apps/desktop/src/main/index.ts');
  for(const path of ['../outside','/absolute','C:/outside','apps\\outside','apps/data:secret','a/../outside'])assert.throws(()=>validateExportEntry('100644',path));
  assert.throws(()=>validateExportEntry('120000','safe-name'));
});
