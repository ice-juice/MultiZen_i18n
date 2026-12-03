import assert from 'node:assert/strict';
import {requireMatchingConfigurations} from '../../../m4/installation/windows/updater-config.mjs';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {inspectProduct} from '../../../m4/product/support.mjs';
import {packagedMetadata} from '../inputs.mjs';
import {MAC_TARGETS,POLICY_PATH} from './source-variant.mjs';
import {desktopRoot,command,hashFile,inventory,inventoryHash} from './mac-support.mjs';

export async function signature(bundle,assets) {
  const checks=[];
  for(const [role,path]of [['bundle',bundle],['core',assets.corePath],['host',assets.hostPath]]) {
    await command('/usr/bin/codesign',['--verify',...(role==='bundle'?['--deep']:[]),'--strict',path],{timeout:90000});
    const details=await command('/usr/bin/codesign',['--display','--verbose=4',path]),text=details.stdout+details.stderr;
    assert.match(text,/^Signature=adhoc\r?$/m);if(role==='bundle')assert.match(text,/^Identifier=com\.multizen\.desktop\r?$/m);
    checks.push({role,verified:true,adHoc:true});
  }
  return {status:'PASS_MAC_ADHOC_SIGNATURE',checks,developerIdTrusted:false,notarizationTested:false};
}
export async function inspectCurrentMac(input,stage,{sourceDesktop}={}) {
  const product=await inspectProduct(input,stage);assert.ok(MAC_TARGETS.includes(product.evidence.platformKey));
  const require=createRequire(join(desktopRoot,'package.json')),builder=createRequire(require.resolve('app-builder-lib/package.json'));
  const info=builder('plist').parse(await readFile(join(product.bundle,'Contents/Info.plist'),'utf8'));
  const metadata=packagedMetadata(join(product.resources,'app.asar'));
  assert.equal(info.CFBundleIdentifier,'com.multizen.desktop');assert.equal(info.CFBundleExecutable,'MultiZen');
  assert.equal(metadata.metadata.productName,'MultiZen');assert.equal(info.CFBundleShortVersionString,metadata.metadata.version);
  if(sourceDesktop)assert.equal(metadata.mainSha256,await hashFile(join(sourceDesktop,'out/main/index.js')),'Private D packaged main differs');
  const manifest=JSON.parse(await readFile(join(product.resources,'xray/manifest.runtime.json'),'utf8'));
  assert.equal(manifest.schemaVersion,2);assert.equal(manifest.signing.mode,'ad-hoc');assert.equal(manifest.platformKey,product.evidence.platformKey);
  const sqlite=join(product.resources,'app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node');
  const files=await inventory(product.bundle,process.arch),signed=await signature(product.bundle,product.runtime.assets);
  assert.ok(files.find(row=>row.path==='Contents/MacOS/MultiZen')?.architectures.includes(process.arch));
  assert.ok(files.find(row=>row.path==='Contents/Resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node')?.architectures.includes(process.arch));
  return {...product,sqlite,files,signature:signed,evidence:{...product.evidence,version:metadata.metadata.version,productName:metadata.metadata.productName,
    appId:info.CFBundleIdentifier,applicationName:info.CFBundleName,displayName:info.CFBundleDisplayName??null,bundleVersion:info.CFBundleVersion,
    minimumSystemVersion:info.LSMinimumSystemVersion??null,infoPlistSha256:await hashFile(join(product.bundle,'Contents/Info.plist')),
    mainSha256:metadata.mainSha256,packagedSqliteSha256:await hashFile(sqlite),manifestSchemaVersion:2,manifestSourceCommit:manifest.sourceCommit,
    sourceManifestSha256:manifest.sourceManifestSha256,upstreamCoreSha256:manifest.core.upstreamSha256,signingMode:manifest.signing.mode,
    bundleInventorySha256:inventoryHash(files),nativeMachOFiles:files.filter(row=>row.architectures?.length).length}};
}
export function validateMacPreparation({source,basePackage,disabledPackage,entry,packaging,native,guard,embeddedRuntime,signed,originalB,updater}) {
  requireMatchingConfigurations(updater);
  assert.equal(source.kind,'M6_DECLARED_MAC_DISABLED_SOURCE');assert.equal(source.status,'PASS_DECLARED_MAC_DISABLED_SOURCE');assert.ok(MAC_TARGETS.includes(source.target));
  assert.equal(source.soleParent,source.baseCommit);assert.notEqual(source.disabledCommit,source.baseCommit);assert.notEqual(source.disabledTree,source.baseTree);
  assert.equal(source.policy.path,POLICY_PATH);assert.deepEqual(source.policy.disabledPlatforms,[source.target]);assert.notEqual(source.policy.beforeSha256,source.policy.afterSha256);
  assert.equal(originalB.status,'PASS_ORIGINAL_B_UNCHANGED');
  assert.equal(basePackage.manifestSourceCommit,source.baseCommit);assert.equal(disabledPackage.manifestSourceCommit,source.disabledCommit);
  for(const value of [basePackage,disabledPackage]) {
    assert.equal(value.manifestSchemaVersion,2);assert.equal(value.platformKey,source.target);assert.equal(value.signingMode,'ad-hoc');
    assert.equal(value.appId,'com.multizen.desktop');assert.equal(value.productName,'MultiZen');assert.ok(value.nativeMachOFiles>0);
  }
  for(const field of ['version','applicationName','displayName','bundleVersion','minimumSystemVersion','runtimeVersion','entryProtocol','hostProtocolVersion','sourceManifestSha256','upstreamCoreSha256'])
    assert.equal(disabledPackage[field],basePackage[field],'Mac D changed '+field);
  assert.notEqual(disabledPackage.mainSha256,basePackage.mainSha256);assert.notEqual(disabledPackage.appAsarSha256,basePackage.appAsarSha256);
  assert.equal(entry.status,'PASS_PACKAGE_ENTRY');assert.equal(entry.target,source.target);assert.equal(entry.publish,'never');
  assert.equal(entry.nativeRebuild,'native-rebuild.json');assert.equal(entry.workspaceNativeGuard,'workspace-native-guard.json');
  assert.equal(native.status,'PASS_ISOLATED_ELECTRON_REBUILD');assert.equal(native.target,source.target);assert.equal(native.electronVersion,'33.4.11');assert.equal(String(native.expectedAbi),'130');
  assert.equal(native.buildPath,entry.isolatedApp);assert.equal(native.projectRootPath,entry.isolatedApp);
  assert.ok(native.nativeFiles.some(row=>row.file==='node_modules/better-sqlite3/build/Release/better_sqlite3.node'));
  assert.equal(guard.status,'PASS_NATIVE_WORKSPACE_GUARD');assert.deepEqual(guard.changed,[]);assert.equal(guard.beforeCount,guard.afterCount);assert.equal(guard.beforeCount,entry.workspaceNativeFilesCompared);
  assert.equal(packaging.status,'VERIFIED_PACKAGE_RESOURCES');assert.equal(packaging.platformKey,source.target);assert.equal(packaging.sourceCommit,source.disabledCommit);
  assert.equal(packaging.signingMode,'ad-hoc');assert.equal(packaging.runtime.sourceCommit,source.disabledCommit);
  assert.equal(embeddedRuntime.electron,'33.4.11');assert.equal(embeddedRuntime.abi,'130');assert.equal(embeddedRuntime.platform,'darwin');
  assert.equal(embeddedRuntime.arch,source.target.slice(7));assert.equal(embeddedRuntime.sqliteNativeLoaded,true);
  assert.equal(signed.status,'PASS_MAC_ADHOC_SIGNATURE');assert.deepEqual(signed.checks.map(row=>row.role),['bundle','core','host']);
  assert.ok(signed.checks.every(row=>row.verified&&row.adHoc));assert.equal(signed.developerIdTrusted,false);assert.equal(signed.notarizationTested,false);
  return {status:'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION',runtimeResult:'NOT_EXECUTED',compatibilityResult:'NOT_EXECUTED',
    nativeAbiVerified:true,cryptoAvailabilityTested:false,developerIdTrusted:false,notarizationTested:false,installerSemverUpgradeTested:false,
    nativeAddonScope:'Rebuild receipt plus final signed Mach-O inventory and actual Electron ABI load; no pre-sign/post-sign binary equality assumption'};
}
