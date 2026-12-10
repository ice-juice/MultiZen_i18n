import assert from "node:assert/strict";
import {createHash,randomUUID,randomBytes,scryptSync,createCipheriv,createDecipheriv,generateKeyPairSync} from "node:crypto";
import {existsSync} from "node:fs";
import {cp,mkdir,readFile,writeFile,readdir,rm,lstat,utimes} from "node:fs/promises";
import {join,dirname,resolve} from "node:path";
import {ProfileManager,exportProfile,importProfile,fingerprintSource,type ImportedProfile} from "@multizen/profile-manager";
import type {ExtensionArtifactV2,ExtensionConfig,ExtensionJob,Profile} from "@multizen/types";
import {ExtensionsService} from "../../apps/desktop/src/main/extensions/ExtensionsService";
import {computeExtensionId} from "../../apps/desktop/src/main/extensions/crxPipeline";
import {sweepOrphans} from "../../apps/desktop/src/main/extensions/extensionStore";

const out=process.env.MULTIZEN_EXTENSION_ARCHIVE_REPORT!;
const fixtures=JSON.parse(await readFile(join(out,"fixtures.json"),"utf8"));
const report:any={startedAt:new Date().toISOString(),checks:[],failures:[],runtime:{electron:process.versions.electron,node:process.versions.node,abi:process.versions.modules},
 selectedCheckPattern:process.env.MULTIZEN_EXTENSION_ARCHIVE_CHECK,
 scope:"Actual ProfileManager + ExtensionsService + v6 archive parser and normal program validator, no browser or UI. Signed package hashes are pinned by acceptance-fixtures; native signature execution is a separate test."};
const save=()=>writeFile(join(out,"report.json"),JSON.stringify(report,null,2));
const hash=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
const pairs:Array<{pm:ProfileManager;service:ExtensionsService}>=[];
async function environment(name:string){const root=join(out,name);await mkdir(root,{recursive:true});const pm=new ProfileManager({dbPath:join(root,"profiles.sqlite"),profilesRoot:join(root,"profiles")}),storeRoot=join(root,"store");
 const service=new ExtensionsService({profileManager:pm,extensionStoreRoot:storeRoot,engineVersion:()=>"146.0.7680.177",getEngineVersion:engine=>engine==="camoufox"?"152.0.4":"146.0.7680.177"});await service.initialize();pairs.push({pm,service});return {root,pm,service,storeRoot};}
type Environment=Awaited<ReturnType<typeof environment>>;
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done});return {promise,resolve};}
async function check(name:string,fn:()=>Promise<unknown>){if(process.env.MULTIZEN_EXTENSION_ARCHIVE_CHECK&&!new RegExp(process.env.MULTIZEN_EXTENSION_ARCHIVE_CHECK).test(name))return;console.log("START "+name);try{const evidence=await fn();report.checks.push({name,result:"PASS",evidence});console.log("PASS "+name);}catch(error){const failure={name,result:"FAIL",error:String((error as Error).stack??error)};report.failures.push(failure);report.checks.push(failure);console.error(failure);}await save();}
async function completed(env:Environment,job:ExtensionJob){await env.service.drain();const result=env.service.jobStatus(job.jobId)!;assert.equal(result.state,"completed",JSON.stringify(result));return result;}
async function bind(env:Environment,p:Profile,artifacts:ExtensionArtifactV2[],map?:(b:ExtensionConfig)=>ExtensionConfig){const draft=await env.service.prepareBindings(artifacts.map(a=>a.artifactId));try{return env.pm.replaceExtensions(p.id,env.pm.getExtensionRevision(p.id),map?draft.extensions.map(map):draft.extensions);}finally{env.service.releaseDraft(draft.leaseId);}}
async function archive(env:Environment,p:Profile,path:string){const ids=[...new Set((p.extensions??[]).flatMap(b=>b.artifactId?[b.artifactId]:[]))];const release=env.service.retainArtifacts(ids,"archive-test:"+randomUUID(),"job");try{await exportProfile(p,"test-pass",path,{extensionArtifacts:ids.map(id=>({artifact:env.service.getArtifact(id)!,dir:dirname(env.service.artifactPath(id))}))});}finally{release();}}
async function restore(env:Environment,path:string,pause?:()=>Promise<void>){return env.service.withStoreCommit(async()=>{const p=await importProfile(path,"test-pass",join(env.root,"profiles"),{idTaken:id=>!!env.pm.get(id),extensionStoreRoot:env.storeRoot,validateExtensionArtifact:(a,dir)=>env.service.validateArtifactDirectory(a,dir)});await pause?.();return env.pm.insertImportedNetwork(p,p.proxyArchive??[],p.xrayArchive,{extensionArtifacts:p.extensionArtifacts});});}
function rewriteArchive(bytes:Buffer,mutate:(manifest:any)=>void){const salt=bytes.subarray(6,22),iv=bytes.subarray(22,34),decipher=createDecipheriv("aes-256-gcm",scryptSync("test-pass",salt,32),iv);decipher.setAuthTag(bytes.subarray(-16));const plain=Buffer.concat([decipher.update(bytes.subarray(34,-16)),decipher.final()]);const length=plain.readUInt32BE(0),manifest=JSON.parse(plain.subarray(4,4+length).toString());mutate(manifest);const json=Buffer.from(JSON.stringify(manifest)),prefix=Buffer.alloc(4);prefix.writeUInt32BE(json.length);const nextSalt=randomBytes(16),nextIv=randomBytes(12),cipher=createCipheriv("aes-256-gcm",scryptSync("test-pass",nextSalt,32),nextIv);const payload=Buffer.concat([cipher.update(Buffer.concat([prefix,json,plain.subarray(4+length)])),cipher.final()]);return Buffer.concat([bytes.subarray(0,6),nextSalt,nextIv,payload,cipher.getAuthTag()]);}

try{
 await check("same-name same-version mixed legacy migration preserves identity, keyless paths and visible missing sources",async()=>{
   const e=await environment("legacy-mixed"),p=e.pm.create({name:"Mixed legacy program identities",engine:"cloakbrowser"});
   const key=()=>generateKeyPairSync("rsa",{modulusLength:2048,publicKeyEncoding:{type:"spki",format:"der"},privateKeyEncoding:{type:"pkcs8",format:"pem"}}).publicKey.toString("base64");
   const keys=[key(),key()],ids=keys.map(key=>computeExtensionId({key})),name="Identical display name",version="7.1.0";
   const shared=join(e.storeRoot,ids[0]!,version),local=join(p.dataDir,"extensions","keyed"),keyless=join(p.dataDir,"extensions","keyless");
   for(const [path,publicKey] of [[shared,keys[0]],[local,keys[1]],[keyless,undefined]] as const){await mkdir(path,{recursive:true});await writeFile(join(path,"manifest.json"),JSON.stringify({manifest_version:3,name,version,...(publicKey?{key:publicKey}:{})}));await writeFile(join(path,"entry.js"),"// identical bytes except manifest public key\n");}
   const legacy=(id:string,scope:"shared"|"profile",dir:string,enabled=true):ExtensionConfig=>({id,name,version,enabled,scope,dir,source:"folder"});
   // Put the keyless item first, so a name/version-only migration would steal another program's key.
   const original=[legacy("legacy-keyless","profile","extensions/keyless"),legacy(ids[0]!,"shared",""),legacy(ids[1]!,"profile","extensions/keyed",false),legacy("missing-source","profile","extensions/missing")];
   e.pm.update(p.id,{extensions:original});const keylessBefore=await readFile(join(keyless,"manifest.json"));
   const first=new ExtensionsService({profileManager:e.pm,extensionStoreRoot:e.storeRoot,engineVersion:()=>"146"});await first.initialize();
   const migrated=e.pm.get(p.id)!,refs=migrated.extensions!;
   assert.equal(refs.length,4);assert.equal(refs[0]!.artifactId,undefined);assert.equal(refs[0]!.dir,"extensions/keyless");assert.deepEqual(await readFile(join(keyless,"manifest.json")),keylessBefore);
   assert.equal(refs[1]!.browserExtensionId,ids[0]);assert.equal(refs[2]!.browserExtensionId,ids[1]);assert.notEqual(refs[1]!.artifactId,refs[2]!.artifactId);assert.equal(refs[2]!.enabled,false);
   for(const ref of refs.slice(1,3)){assert.ok(ref.artifactId);await first.verifyArtifact(ref.artifactId!);assert.equal(first.getArtifact(ref.artifactId!)!.name,name);assert.equal(first.getArtifact(ref.artifactId!)!.version,version);}
   assert.equal(refs[3]!.artifactId,undefined);assert.equal(refs[3]!.dir,"extensions/missing");
   const scan=await first.scanInstalled(p.id);assert.equal(scan.items.length,4);assert.ok(scan.items.some(item=>item.reasonCode==="EXT_ARTIFACT_MISSING"&&!item.extractable));assert.ok(scan.items.some(item=>item.reasonCode==="EXT_ID_UNPRESERVABLE"&&item.identityMode==="path-dependent"));
   const second=new ExtensionsService({profileManager:e.pm,extensionStoreRoot:e.storeRoot,engineVersion:()=>"146"});await second.initialize();
   assert.deepEqual(e.pm.get(p.id)!.extensions,refs);assert.equal(e.pm.get(p.id)!.extensionsRevision,migrated.extensionsRevision);assert.equal(e.pm.extensionLibrary.list().length,2);
   const runtimeSentinel=join(e.storeRoot,".runtime","owned","marker"),stageSentinel=join(e.storeRoot,".v2-staging-"+randomUUID(),"marker");
   for(const path of [runtimeSentinel,stageSentinel]){await mkdir(dirname(path),{recursive:true});await writeFile(path,"V2 namespace");await utimes(dirname(path),new Date(0),new Date(0));}
   const swept=await sweepOrphans(e.storeRoot,e.pm.allExtensionRefs().map(({ext})=>ext));
   assert.equal(await readFile(runtimeSentinel,"utf8"),"V2 namespace");assert.equal(await readFile(stageSentinel,"utf8"),"V2 namespace");
   for(const ref of refs.slice(1,3))await second.verifyArtifact(ref.artifactId!);
   assert.deepEqual(await readFile(join(keyless,"manifest.json")),keylessBefore);await first.drain();await second.drain();
   return {sameName:name,sameVersion:version,preservedIds:ids,keylessUnmoved:true,missingVisible:true,repeatIdempotent:true,legacyCollectorKeptV2:true,legacyOrphansRemoved:swept.removed};
 });
 const source=await environment("source"),target=await environment("target");
 const [chrome]=await source.service.importFolder(fixtures.chromiumDirectory,{family:"chromium"});
 const [firefox]=await source.service.importFile(fixtures.xpiPath,{family:"firefox"});
 const [firefoxMv3]=await source.service.importFile(fixtures.mv3XpiPath,{family:"firefox"});
 assert.ok(chrome&&firefox&&firefoxMv3);const originalXpiHash=hash(await readFile(fixtures.xpiPath));const mv3Hash=hash(await readFile(fixtures.mv3XpiPath));
 const variantDirectory=join(out,"variant");await cp(fixtures.chromiumDirectory,variantDirectory,{recursive:true});await writeFile(join(variantDirectory,"content.js"),(await readFile(join(variantDirectory,"content.js"),"utf8"))+"\n// distinct same-version acceptance variant\n");const [variant]=await source.service.importFolder(variantDirectory,{family:"chromium"});assert.ok(variant);
 await check("actual import pipeline identifies same-ID same-version program variants and signed MV2/MV3 programs",async()=>{assert.equal(chrome.browserExtensionId,variant.browserExtensionId);assert.equal(chrome.version,variant.version);assert.notEqual(chrome.artifactId,variant.artifactId);assert.equal(firefox.manifestVersion,2);assert.equal(firefoxMv3.manifestVersion,3);assert.equal(firefox.signature,"unverified");assert.equal(firefoxMv3.signature,"unverified");return {chromium:[chrome.artifactId,variant.artifactId],firefox:{id:firefox.browserExtensionId,hash:originalXpiHash},firefoxMv3:{id:firefoxMv3.browserExtensionId,hash:mv3Hash}};});
 await check("mixed mzext across fresh stores retains every exact program and original signed XPI bytes",async()=>{const bundle=join(out,"mixed.mzext");await completed(source,source.service.exportItems({operationId:randomUUID(),artifactIds:[chrome.artifactId,variant.artifactId,firefox.artifactId,firefoxMv3.artifactId],format:"mzext"},bundle));const imported=await target.service.importFile(bundle);assert.deepEqual(new Set(imported.map(a=>a.artifactId)),new Set([chrome,variant,firefox,firefoxMv3].map(a=>a.artifactId)));assert.equal(hash(await readFile(target.service.artifactPath(firefox.artifactId))),originalXpiHash);assert.equal(hash(await readFile(target.service.artifactPath(firefoxMv3.artifactId))),mv3Hash);return {count:imported.length,bundleBytes:(await lstat(bundle)).size};});
 const mixed=source.pm.create({name:"Mixed program archive",engine:"cloakbrowser"});await bind(source,mixed,[chrome]);const disabledChrome={...source.pm.get(mixed.id)!.extensions![0]!,enabled:false};source.pm.replaceExtensions(mixed.id,1,[disabledChrome]);source.pm.update(mixed.id,{engine:"camoufox"});const ffDraft=await source.service.prepareBindings([firefox.artifactId,firefoxMv3.artifactId]);source.pm.replaceExtensions(mixed.id,2,[disabledChrome,...ffDraft.extensions]);source.service.releaseDraft(ffDraft.leaseId);await writeFile(join(mixed.dataDir,"synthetic-profile-state.txt"),"state belongs to full environment archive only");
 const beforeSnapshot=source.pm.get(mixed.id)!;
 const storedSnapshot={schemaVersion:1 as const,identityRevision:beforeSnapshot.fingerprint.identity!.revision,adapterVersion:"archive-integration-fixture-v1",kernelIdentity:"synthetic-camoufox",engineVersion:"152.0.4",sourceFingerprint:fingerprintSource(beforeSnapshot.fingerprint),config:{"audio:seed":101,"canvas:seed":202,"fonts:spacing_seed":303},firefoxUserPrefs:{"webgl.enable-webgl2":true}};
 const archivedProfile=source.pm.saveEngineFingerprintSnapshot(mixed.id,"camoufox",storedSnapshot,beforeSnapshot.fingerprint.identity!.revision);
 const v6=join(out,"mixed-v6.mzar");await archive(source,archivedProfile,v6);
 await check("v6 preserves saved identity, seed, snapshot and mixed programs across an actual profile ID collision",async()=>{
   const e=await environment("identity-roundtrip"),first=await restore(e,v6),second=await restore(e,v6);
   assert.equal(first.id,archivedProfile.id);assert.notEqual(second.id,first.id);
   for(const p of [first,second]){
     assert.deepEqual(p.fingerprint,archivedProfile.fingerprint);
     assert.deepEqual(p.extensions,archivedProfile.extensions);
     assert.equal(p.extensionsRevision,0);
     assert.deepEqual(p.fingerprint.identity!.snapshots!.camoufox!.config,storedSnapshot.config);
     for(const ref of p.extensions!)await e.service.verifyArtifact(ref.artifactId!);
   }
   const freshIdentity=e.pm.createIdentityCopy(second.id,"New identity with inherited mixed bindings");
   assert.notEqual(freshIdentity.fingerprint.seed,second.fingerprint.seed);
   assert.equal(freshIdentity.fingerprint.identity!.snapshots,undefined);
   assert.deepEqual(freshIdentity.extensions,second.extensions);
   assert.equal(existsSync(join(freshIdentity.dataDir,"synthetic-profile-state.txt")),false);
   assert.throws(()=>e.pm.create({name:"Ordinary create stays strict",engine:"camoufox",extensions:second.extensions}),/EXT_FAMILY_MISMATCH/);
   const originalIdentity=structuredClone(second.fingerprint),originalBindings=structuredClone(second.extensions!);
   const disabled=e.pm.replaceExtensions(second.id,0,second.extensions!.map(b=>({...b,enabled:false})));
   assert.deepEqual(disabled.fingerprint,originalIdentity);assert.equal(disabled.extensionsRevision,1);
   const privacy=disabled.fingerprint.privacy?.webrtc==="disabled"?"real":"disabled";
   const edited=e.pm.update(second.id,{fingerprint:{privacy:{schemaVersion:1,webrtc:privacy}}},{expectedFingerprintRevision:originalIdentity.identity!.revision});
   assert.equal(edited.extensionsRevision,1);assert.deepEqual(edited.extensions,disabled.extensions);
   assert.equal(edited.fingerprint.identity!.revision,originalIdentity.identity!.revision+1);
   const stable=structuredClone(e.pm.get(second.id)),history=e.pm.listFingerprintRevisions(second.id);
   assert.throws(()=>e.pm.update(second.id,{extensions:originalBindings,expectedExtensionsRevision:1},{expectedFingerprintRevision:originalIdentity.identity!.revision}),/FINGERPRINT_IDENTITY_CONFLICT/);
   assert.throws(()=>e.pm.update(second.id,{extensions:originalBindings,expectedExtensionsRevision:0,fingerprint:{privacy:{schemaVersion:1,webrtc:privacy==="disabled"?"real":"disabled"}}},{expectedFingerprintRevision:edited.fingerprint.identity!.revision}),/EXT_CONFIG_CONFLICT/);
   assert.deepEqual(e.pm.get(second.id),stable);assert.deepEqual(e.pm.listFingerprintRevisions(second.id),history);
   const rollback=e.pm.restoreFingerprintRevision(second.id,originalIdentity.identity!.revision,edited.fingerprint.identity!.revision);
   assert.equal(rollback.extensionsRevision,1);assert.deepEqual(rollback.extensions,disabled.extensions);
   assert.equal(rollback.fingerprint.seed,originalIdentity.seed);
   assert.equal(rollback.fingerprint.identity!.cloakbrowserSeed,originalIdentity.identity!.cloakbrowserSeed);
   assert.deepEqual(rollback.fingerprint.identity!.snapshots!.camoufox!.config,storedSnapshot.config);
   const release=e.pm.reserveProfileData(second.id);
   try{assert.throws(()=>e.pm.replaceExtensions(second.id,1,originalBindings),/FINGERPRINT_PROFILE_BUSY/);assert.throws(()=>e.pm.restoreFingerprintRevision(second.id,1),/FINGERPRINT_PROFILE_BUSY/);}finally{release();}
   return {originalId:first.id,collisionId:second.id,snapshot:"synthetic persisted snapshot including three native seed values",bindings:second.extensions!.length,independentRevisions:true,staleUpdatesAtomic:true,sharedReservation:true};
 });
 await check("v6 rejects authenticated missing identity, missing seed and inconsistent saved snapshot before publication",async()=>{
   const cases:Array<[string,(m:any)=>void]>=[
     ["missing-identity",m=>{delete m.profile.fingerprint.identity;}],
     ["missing-seed",m=>{delete m.profile.fingerprint.seed;}],
     ["snapshot-conflict",m=>{m.profile.fingerprint.identity.snapshots.camoufox.sourceFingerprint.seed="unrelated-seed";}],
   ];
   for(const [name,mutate] of cases){const path=join(out,name+".mzar");await writeFile(path,rewriteArchive(await readFile(v6),mutate));const e=await environment(name);await assert.rejects(restore(e,path),/FINGERPRINT_IDENTITY_INVALID/);assert.equal(e.pm.list().length,0);assert.equal(e.pm.extensionLibrary.list().length,0);assert.equal((await readdir(join(e.root,"profiles"))).length,0);}
   return {rejected:cases.map(([name])=>name),databaseReferences:0,publishedProfileDirectories:0};
 });
 await check("v6 mixed archive imports through the production semantic validator and atomic database registration",async()=>{const fresh=await environment("v6-fresh"),restored=await restore(fresh,v6);assert.equal((await readFile(v6)).readUInt16BE(4),6);assert.equal(restored.extensions!.length,3);assert.equal(restored.engine,"camoufox");for(const ref of restored.extensions!)await fresh.service.verifyArtifact(ref.artifactId!);assert.equal(hash(await readFile(fresh.service.artifactPath(firefox.artifactId))),originalXpiHash);assert.equal(hash(await readFile(fresh.service.artifactPath(firefoxMv3.artifactId))),mv3Hash);assert.equal(fresh.pm.extensionLibrary.get(firefox.artifactId)!.signature,"unverified");assert.equal(await readFile(join(restored.dataDir,"synthetic-profile-state.txt"),"utf8"),"state belongs to full environment archive only");return {restoredId:restored.id,bindings:restored.extensions!.map(b=>({family:b.family,artifactId:b.artifactId,enabled:b.enabled}))};});
 await check("v6 imports same-ID same-version alternatives without overwriting previous program bytes",async()=>{const originalProfile=source.pm.create({name:"Original variant",engine:"cloakbrowser"}),newProfile=source.pm.create({name:"Second variant",engine:"cloakbrowser"});await bind(source,originalProfile,[chrome]);await bind(source,newProfile,[variant]);const firstArchive=join(out,"original.mzar"),nextArchive=join(out,"variant.mzar");await archive(source,source.pm.get(originalProfile.id)!,firstArchive);await archive(source,source.pm.get(newProfile.id)!,nextArchive);const fresh=await environment("variants");const a=await restore(fresh,firstArchive),b=await restore(fresh,nextArchive);assert.equal(a.extensions![0]!.browserExtensionId,b.extensions![0]!.browserExtensionId);assert.notEqual(a.extensions![0]!.artifactId,b.extensions![0]!.artifactId);await fresh.service.verifyArtifact(chrome.artifactId);await fresh.service.verifyArtifact(variant.artifactId);return {first:a.extensions![0]!.artifactId,second:b.extensions![0]!.artifactId};});
 await check("source deletion and complete PM/service reopening preserve pinned library programs",async()=>{const e=await environment("durable-library"),[a]=await e.service.importFolder(fixtures.chromiumDirectory,{family:"chromium"});assert.ok(a);const p=e.pm.create({name:"Disposable source",engine:"cloakbrowser"});await bind(e,p,[a]);e.pm.delete(p.id);await e.service.drain();e.pm.close();pairs.splice(pairs.findIndex(pair=>pair.pm===e.pm),1);const reopened=await environment("durable-library");await reopened.service.collectGarbage(0);assert.equal(reopened.service.getArtifact(a.artifactId)!.pinnedInLibrary,true);const exported=join(out,"after-reopen.zip");await completed(reopened,reopened.service.exportItems({operationId:randomUUID(),artifactIds:[a.artifactId],format:"zip"},exported));return {artifactId:a.artifactId,outputBytes:(await lstat(exported)).size};});
 await check("archive restore of old unreferenced artifacts excludes GC until profile reference commits",async()=>{const e=await environment("gc-window");for(const file of [fixtures.chromiumDirectory,fixtures.xpiPath,fixtures.mv3XpiPath])await e.service.importFile(file,{family:file===fixtures.chromiumDirectory?"chromium":"firefox"});for(const a of [chrome,firefox,firefoxMv3]){e.service.unpinLibraryEntry(a.artifactId);await utimes(join(e.storeRoot,"v2",a.artifactId),new Date(0),new Date(0));}const reached=deferred(),gate=deferred(),gcEnqueued=deferred();let gcFinished=false,observeEnqueue=false;const service=e.service as any,originalCommit=service.commitStore.bind(service);service.commitStore=(operation:()=>Promise<unknown>)=>{if(observeEnqueue)gcEnqueued.resolve();return originalCommit(operation);};
   const restoration=restore(e,v6,async()=>{reached.resolve();await gate.promise;});await reached.promise;observeEnqueue=true;const collecting=e.service.collectGarbage(0).then(value=>{gcFinished=true;return value;});await gcEnqueued.promise;assert.equal(gcFinished,false);for(const a of [chrome,firefox,firefoxMv3])assert.ok(existsSync(e.service.artifactPath(a.artifactId)));gate.resolve();const imported=await restoration;const removed=await collecting;service.commitStore=originalCommit;assert.equal(removed,0);for(const ref of imported.extensions!)await e.service.verifyArtifact(ref.artifactId!);return {gcObservedQueued:true,gcFinishedBeforeCommit:false,removed,profileId:imported.id};});
 await check("authenticated forged v6 metadata is rejected by the real service parser before profile publication",async()=>{const bytes=rewriteArchive(await readFile(v6),m=>{const a=m.extensionArtifacts.find((x:any)=>x.artifact.family==="chromium");a.artifact.name="Forged program name";m.profile.extensions.find((x:any)=>x.artifactId===a.artifact.artifactId).name="Forged program name";});const forged=join(out,"forged-metadata.mzar");await writeFile(forged,bytes);const e=await environment("forged");await assert.rejects(restore(e,forged),/EXT_ARTIFACT_INVALID/);assert.equal(e.pm.list().length,0);assert.equal((await readdir(join(e.root,"profiles"))).length,0);return {profileCount:0,finalProfileDirectories:0};});
 await check("database insertion failure leaves no metadata reference; parent cleanup can safely remove only the new directory",async()=>{const e=await environment("db-failure");let restored:ImportedProfile|undefined;const original=e.pm.insertImportedNetwork.bind(e.pm);e.pm.insertImportedNetwork=()=>{throw Error("injected profile registration failure")};try{await assert.rejects(e.service.withStoreCommit(async()=>{restored=await importProfile(v6,"test-pass",join(e.root,"profiles"),{extensionStoreRoot:e.storeRoot,validateExtensionArtifact:(a,dir)=>e.service.validateArtifactDirectory(a,dir)});e.pm.insertImportedNetwork(restored,restored.proxyArchive??[],restored.xrayArchive,{extensionArtifacts:restored.extensionArtifacts});}),/injected profile registration failure/);}finally{e.pm.insertImportedNetwork=original;}assert.ok(restored);assert.equal(e.pm.get(restored.id),null);assert.equal(e.pm.extensionLibrary.list().length,0);const directory=resolve(restored.dataDir),parent=resolve(e.root,"profiles");assert.equal(dirname(directory),parent);assert.equal(directory,resolve(parent,restored.id));assert.equal((await lstat(directory)).isSymbolicLink(),false);await rm(directory,{recursive:true});assert.equal((await readdir(parent)).length,0);const removed=await e.service.collectGarbage(0);return {newProfileCleaned:true,orphanArtifactsCollected:removed,boundary:"Exercises the real restore/DB failure and the same validated cleanup preconditions; Electron IPC handler dispatch itself is not exercised."};});
}catch(error){report.fatalError=String((error as Error).stack??error);console.error(error);}
finally{for(const pair of pairs){await pair.service.drain().catch(()=>{});try{pair.pm.close()}catch{}}report.finishedAt=new Date().toISOString();report.result=report.fatalError||report.failures.length?"FAIL":"PASS";await save();console.log(JSON.stringify({result:report.result,checks:report.checks.length,failures:report.failures.length,report:join(out,"report.json")}));if(report.result!=="PASS")process.exitCode=1;}
