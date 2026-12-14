/** Real six-file hashing and production report-to-gate handoff; no native app or Keychain. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm,realpath} from 'node:fs/promises';
import {join,dirname,relative,sep,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {captureRoundtripCandidatePackage} from './run-macos-roundtrip.mjs';
import {writeSyntheticProof} from './keychain-business-test-fixture.mjs';
import {readProofBundle,validateBusinessEvidence,inputHashes,BUSINESS_GATE_STATUS} from './keychain-business-gate.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../../../../..'),hash=b=>createHash('sha256').update(b).digest('hex');
async function filesFixture(work){
  const release=join(root,'apps/desktop/release');await mkdir(release,{recursive:true});
  const directory=await realpath(await mkdtemp(join(release,'m6-candidate-binding-')));
  assert.equal(dirname(directory),await realpath(release),'TEST_DIRECTORY_MUST_REMAIN_IN_RELEASE_WORKSPACE');
  try{
    const contents=join(directory,'Fixture.app/Contents'),resources=join(contents,'Resources'),runtime=join(resources,'xray');
    const paths={executableSha256:join(contents,'MacOS/MultiZen'),appAsarSha256:join(resources,'app.asar'),
      runtimeManifestSha256:join(runtime,'manifest.runtime.json'),coreSha256:join(runtime,'xray'),hostSha256:join(runtime,'xray-host'),
      packagedSqliteSha256:join(resources,'app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node')};
    const subject={};for(const [field,path]of Object.entries(paths)){await mkdir(dirname(path),{recursive:true});const bytes=Buffer.from('bounded file bytes '+field);await writeFile(path,bytes);subject[field]=hash(bytes);}
    const portable=p=>relative(root,p).split(sep).join('/'),candidate={...subject,executable:portable(paths.executableSha256),resourceDirectory:portable(runtime)};
    const productEvidence={...subject,platformKey:'darwin-arm64',runtimeVersion:'26.11.9',entryProtocol:'http',hostProtocolVersion:2};
    delete productEvidence.packagedSqliteSha256; // inspectProduct's real report has five package hashes.
    const options={candidate,expectedInputs:{...subject},productEvidence,metadata:{metadata:{version:'0.4.7'},mainSha256:hash('B main')},bundleInventorySha256:hash('B inventory')};
    return await work({directory,paths,subject,options});
  }finally{await rm(directory,{recursive:true,force:true});}
}

test('measured SQLite bytes survive the real candidate producer and complete business gate handoff',()=>filesFixture(async f=>{
  const originals=Object.fromEntries(await Promise.all(Object.entries(f.paths).map(async([name,path])=>[name,await readFile(path)])));
  const emitted=await captureRoundtripCandidatePackage(f.options);
  for(const [field,expected]of Object.entries(f.subject))assert.equal(emitted[field],expected,'producer omitted '+field);
  const report=await writeSyntheticProof(join(f.directory,'proof'),{platformKey:'darwin-arm64',subject:f.subject,mutate:(name,value)=>{
    if(name==='roundtrip/runtime.json'){
      value.inputs.candidate.package=emitted;
      for(const stage of value.stages)if(stage.name.startsWith('B-'))stage.package=emitted;
    }
  }});
  const reread=await readProofBundle(report.directory,report.proof);
  assert.equal(validateBusinessEvidence(report.proof,reread,inputHashes(report.proof),report.sources).status,BUSINESS_GATE_STATUS);
  for(const [name,path]of Object.entries(f.paths))assert.deepEqual(await readFile(path),originals[name]);
  assert.equal(Object.hasOwn(f.options.productEvidence,'packagedSqliteSha256'),false);
}));

test('missing or changed SQLite evidence fails before a candidate report can be emitted',()=>filesFixture(async f=>{
  const missingCandidate={...f.options.candidate};delete missingCandidate.packagedSqliteSha256;
  await assert.rejects(captureRoundtripCandidatePackage({...f.options,candidate:missingCandidate}));
  const missingBinding={...f.subject};delete missingBinding.packagedSqliteSha256;
  await assert.rejects(captureRoundtripCandidatePackage({...f.options,expectedInputs:missingBinding}));
  await writeFile(f.paths.packagedSqliteSha256,'changed native module');
  await assert.rejects(captureRoundtripCandidatePackage(f.options));
  const relabelled={...f.options.candidate,packagedSqliteSha256:hash('changed native module')};
  await assert.rejects(captureRoundtripCandidatePackage({...f.options,candidate:relabelled}));
}));

test('independent product inspection must match every measured package field',()=>filesFixture(async f=>{
  for(const field of Object.keys(f.subject))await assert.rejects(captureRoundtripCandidatePackage({...f.options,
    productEvidence:{...f.options.productEvidence,[field]:'f'.repeat(64)}}));
}));
