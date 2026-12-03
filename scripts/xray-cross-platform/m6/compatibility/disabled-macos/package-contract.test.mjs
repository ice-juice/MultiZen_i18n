import test from 'node:test';
import assert from 'node:assert/strict';
import {validateMacPreparation} from './package-contract.mjs';
import {POLICY_PATH,MAC_TARGETS} from './source-variant.mjs';

function fixture(target) {
  const source={kind:'M6_DECLARED_MAC_DISABLED_SOURCE',status:'PASS_DECLARED_MAC_DISABLED_SOURCE',target,baseCommit:'b',disabledCommit:'d',soleParent:'b',baseTree:'bt',disabledTree:'dt',
    policy:{path:POLICY_PATH,disabledPlatforms:[target],beforeSha256:'before',afterSha256:'after'}};
  const basePackage={manifestSchemaVersion:2,platformKey:target,manifestSourceCommit:'b',signingMode:'ad-hoc',appId:'com.multizen.desktop',productName:'MultiZen',nativeMachOFiles:8,
    version:'0.4.6',applicationName:'MultiZen',displayName:'MultiZen',bundleVersion:'0.4.6',minimumSystemVersion:'13.0',runtimeVersion:'26.11.9',entryProtocol:'http',hostProtocolVersion:2,
    sourceManifestSha256:'pin',upstreamCoreSha256:'upstream-core',mainSha256:'b-main',appAsarSha256:'b-asar',packagedSqliteSha256:'b-signed-sqlite'};
  const configuration={status:'PASS_PACKAGED_UPDATER_CONFIGURATION',sha256:'a'.repeat(64),bytes:100,automaticUpdateExecuted:false,
    configuration:{provider:'github',owner:'ice-juice',repo:'MultiZen_i18n',updaterCacheDirName:'@multizendesktop-updater'}};
  return {source,basePackage,updater:{B:configuration,D:structuredClone(configuration)},disabledPackage:{...basePackage,manifestSourceCommit:'d',mainSha256:'d-main',appAsarSha256:'d-asar',packagedSqliteSha256:'d-signed-sqlite'},
    entry:{status:'PASS_PACKAGE_ENTRY',target,publish:'never',nativeRebuild:'native-rebuild.json',workspaceNativeGuard:'workspace-native-guard.json',isolatedApp:'stage/app',workspaceNativeFilesCompared:0},
    packaging:{status:'VERIFIED_PACKAGE_RESOURCES',platformKey:target,sourceCommit:'d',signingMode:'ad-hoc',runtime:{sourceCommit:'d'}},
    native:{status:'PASS_ISOLATED_ELECTRON_REBUILD',target,electronVersion:'33.4.11',expectedAbi:'130',buildPath:'stage/app',projectRootPath:'stage/app',nativeFiles:[
      {file:'node_modules/better-sqlite3/build/Release/better_sqlite3.node',sha256:'unsigned-rebuild-sqlite'}]},
    guard:{status:'PASS_NATIVE_WORKSPACE_GUARD',changed:[],beforeCount:0,afterCount:0},originalB:{status:'PASS_ORIGINAL_B_UNCHANGED'},
    embeddedRuntime:{electron:'33.4.11',abi:'130',platform:'darwin',arch:target.slice(7),sqliteNativeLoaded:true},
    signed:{status:'PASS_MAC_ADHOC_SIGNATURE',checks:['bundle','core','host'].map(role=>({role,verified:true,adHoc:true})),developerIdTrusted:false,notarizationTested:false}};
}
for(const target of MAC_TARGETS)test(target+' signed native preparation stays distinct from crypto/runtime acceptance',()=>{
  const result=validateMacPreparation(fixture(target));assert.equal(result.status,'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION');
  assert.equal(result.cryptoAvailabilityTested,false);assert.equal(result.compatibilityResult,'NOT_EXECUTED');assert.equal(result.runtimeResult,'NOT_EXECUTED');
});
test('Mac D cannot pass with wrong target/ABI, pristine-B manifest, changed core pin or signature/identity changes',()=>{
  const changes=[v=>v.source.policy.disabledPlatforms=['win32-x64'],v=>v.disabledPackage.manifestSourceCommit='b',v=>v.disabledPackage.upstreamCoreSha256='changed',
    v=>v.disabledPackage.minimumSystemVersion='15.0',v=>v.disabledPackage.applicationName='Other',v=>v.disabledPackage.version='999',v=>v.embeddedRuntime.abi='127',
    v=>v.embeddedRuntime.arch='x64',v=>v.embeddedRuntime.sqliteNativeLoaded=false,v=>v.signed.checks[1].adHoc=false,v=>v.signed.checks.pop(),
    v=>v.guard.changed.push('node'),v=>v.packaging.sourceCommit='b',v=>v.entry.publish='always',v=>delete v.updater,v=>v.updater.D.sha256='b'.repeat(64)];
  for(const [index,change]of changes.entries()){const value=fixture('darwin-arm64');change(value);assert.throws(()=>validateMacPreparation(value),'Mutation '+index+' must fail');}
});
