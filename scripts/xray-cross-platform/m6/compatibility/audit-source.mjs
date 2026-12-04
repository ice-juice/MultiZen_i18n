/** Read-only T14 source/artifact audit. No application, installer or userData access. */
import {readFile,writeFile,mkdir,stat} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify,parseArgs} from 'node:util';
import {dirname,resolve,join,relative,isAbsolute,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
const here=dirname(fileURLToPath(import.meta.url)),root=resolve(here,'../../../..'),execute=promisify(execFile);
const {values}=parseArgs({strict:true,options:{'baseline-workspace':{type:'string'},baseline:{type:'string',default:'47a84bde5b8dc83344e857e4aae5f9ca5b555e57'}}});
const git=async args=>(await execute('git',args,{cwd:root,timeout:20000,maxBuffer:1024*1024})).stdout.trim();
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
async function hashFile(path){const digest=createHash('sha256');for await(const chunk of createReadStream(path))digest.update(chunk);return digest.digest('hex');}
const baseline=await git(['rev-parse','--verify',values.baseline+'^{commit}']);
const report={schemaVersion:1,status:'SOURCE_AND_ARTIFACT_AUDIT_ONLY',observedAt:new Date().toISOString(),
  sourceBaseline:baseline,localHead:await git(['rev-parse','HEAD']),remoteMainObservation:await git(['ls-remote','origin','refs/heads/main']),
  boundaries:['No application or installer executed','Only repository source and explicit build artifacts read; no real userData accessed',
    'Matching storage source does not itself prove native upgrade, rollback, OS encryption or installer version handling'],files:[]};
for(const path of ['packages/profile-manager/src/ProfileManager.ts','packages/profile-manager/src/ProxyCatalogStore.ts','packages/profile-manager/src/VlessCatalog.ts',
  'packages/profile-manager/src/XrayInstanceStore.ts','packages/settings-store/src/index.ts','packages/types/src/network.ts','apps/desktop/src/main/proxySecrets.ts']) {
  const prior=await git(['show',baseline+':'+path]),current=await readFile(join(root,path),'utf8');
  const normalize=value=>value.replaceAll('\r\n','\n').trimEnd();
  report.files.push({path,baselineBlob:await git(['rev-parse',baseline+':'+path]),currentFileSha256:hash(Buffer.from(current)),
    baselineNormalizedTextSha256:hash(normalize(prior)),currentNormalizedTextSha256:hash(normalize(current)),sameNormalizedText:normalize(prior)===normalize(current)});
}
const build=JSON.parse(await readFile(join(root,'scripts/automation-implementation/release-0.4.6/build-verification.json'),'utf8'));
const installer=JSON.parse(await readFile(join(root,'scripts/automation-implementation/release-0.4.6/installer-verification.json'),'utf8'));
report.historicalBuild={runtimeSourceCommit:build.runtimeSourceCommit,version:build.version,electronVersion:build.electronVersion,
  scopedRuntimeSourceDiff:await git(['diff','--name-only',build.runtimeSourceCommit,baseline,'--','apps/desktop/src','packages','apps/desktop/package.json','yarn.lock','apps/desktop/resources/xray']),
  comparisonScope:['apps/desktop/src','packages','apps/desktop/package.json','yarn.lock','apps/desktop/resources/xray'],
  historicalVerificationScope:installer.boundaries,packagedMainSha256FromVerifiedReceipt:installer.payload.mainSourceSha256};
report.artifacts=[];
if(values['baseline-workspace']) {
  const baseRoot=resolve(values['baseline-workspace']);
  const entries=[
    {path:join(build.deliveredDirectory,build.assets[0].file),sha256:build.assets[0].sha256,kind:'delivered-installer'},
    {path:join(installer.stage,'output/win-unpacked/MultiZen.exe'),sha256:installer.payload.executableSha256,kind:'historical-unpacked-executable'},
    {path:join(installer.stage,'output/win-unpacked/resources/app.asar'),sha256:installer.payload.asarSha256,kind:'historical-unpacked-asar'},
    {path:join(installer.stage,'output/win-unpacked/resources/xray/xray.exe'),sha256:installer.xray.executableSha256,kind:'historical-core'},
    {path:join(installer.stage,'output/win-unpacked/resources/xray/XrayHost.exe'),sha256:installer.xray.hostSha256,kind:'historical-host'},
  ];
  for(const entry of entries) {
    const path=resolve(baseRoot,entry.path),rel=relative(baseRoot,path);
    if(isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep))throw Error('Artifact path escapes explicitly named baseline workspace');
    const actual=await hashFile(path);report.artifacts.push({kind:entry.kind,path:entry.path.split(sep).join('/'),bytes:(await stat(path)).size,
      expectedSha256:entry.sha256,actualSha256:actual,matches:actual===entry.sha256});
  }
}
report.currentVersion=JSON.parse(await readFile(join(root,'apps/desktop/package.json'),'utf8')).version;
report.currentReleasePolicy={path:'apps/desktop/src/main/xray/XrayReleasePolicy.ts',sha256:await hashFile(join(root,'apps/desktop/src/main/xray/XrayReleasePolicy.ts')),
  explicitDisabledListEmpty:/XRAY_DISABLED_PLATFORMS[^=]*= Object\.freeze\(\[\]\)/.test(await readFile(join(root,'apps/desktop/src/main/xray/XrayReleasePolicy.ts'),'utf8'))};
await mkdir(here,{recursive:true});await writeFile(join(here,'source-audit.json'),JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({status:report.status,sourceBaseline:report.sourceBaseline,remoteMainObservation:report.remoteMainObservation,
  unchangedPersistenceFiles:report.files.filter(value=>value.sameNormalizedText).length,checkedPersistenceFiles:report.files.length,
  artifacts:report.artifacts.map(value=>({kind:value.kind,matches:value.matches})),scopedRuntimeSourceDiff:report.historicalBuild.scopedRuntimeSourceDiff,
  version:report.currentVersion,disabledListEmpty:report.currentReleasePolicy.explicitDisabledListEmpty}));
if(report.artifacts.some(value=>!value.matches))process.exitCode=1;
