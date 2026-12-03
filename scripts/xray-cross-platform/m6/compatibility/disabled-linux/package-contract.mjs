/** Genuine current-source Linux D, independent of the not-yet-built B package. */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join,dirname} from 'node:path';
import {inspectProduct,desktopRoot} from '../../../m4/product/support.mjs';
import {packagedMetadata} from '../inputs.mjs';
import {linuxInventory,assertHelperMetadataOnly} from '../linux/package.mjs';
import {hashFile,inventoryHash} from '../posix/mac-package.mjs';
import {LINUX_TARGETS,POLICY_PATH} from './source-variant.mjs';
import {inspectConfiguration,requireMatchingConfigurations,validateConfiguration} from '../../../m4/installation/windows/updater-config.mjs';

export {linuxInventory,assertHelperMetadataOnly};
export async function inspectCurrentLinux(executable,stage,{sourceDesktop}={}) {
  const product=await inspectProduct(executable,stage),target=product.evidence.platformKey;
  assert.ok(LINUX_TARGETS.includes(target));const directory=dirname(product.executable);
  const metadata=packagedMetadata(join(product.resources,'app.asar'));
  assert.equal(metadata.metadata.productName,'MultiZen');assert.equal(metadata.metadata.name,'@multizen/desktop');
  const require=createRequire(join(sourceDesktop??desktopRoot,'package.json'));
  const config=require('js-yaml').load(await readFile(join(sourceDesktop??desktopRoot,'electron-builder.yml'),'utf8'));
  assert.equal(config.appId,'com.multizen.desktop');
  if(sourceDesktop)assert.equal(metadata.mainSha256,await hashFile(join(sourceDesktop,'out/main/index.js')),'D packaged main must be built from D');
  const manifest=JSON.parse(await readFile(join(product.resources,'xray/manifest.runtime.json'),'utf8'));
  assert.equal(manifest.schemaVersion,2);assert.equal(manifest.signing.mode,'none');assert.equal(manifest.platformKey,target);
  const sqlite=join(product.resources,'app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node');
  const files=await linuxInventory(directory,target),helper=files.find(row=>row.path==='chrome-sandbox');
  const updater=await inspectConfiguration(join(product.resources,'app-update.yml'));
  assert.equal(files.find(row=>row.path==='@multizendesktop')?.architecture,target);assert.equal(helper?.architecture,target);
  return {...product,bundle:directory,sqlite,files,updater,evidence:{...product.evidence,version:metadata.metadata.version,productName:metadata.metadata.productName,
    updaterConfigSha256:updater.sha256,updaterConfiguration:updater,
    appId:config.appId,mainSha256:metadata.mainSha256,packagedSqliteSha256:await hashFile(sqlite),manifestSchemaVersion:2,
    manifestSourceCommit:manifest.sourceCommit,sourceManifestSha256:manifest.sourceManifestSha256,upstreamCoreSha256:manifest.core.upstreamSha256,
    signingMode:'none',helperSha256:helper.sha256,helperMetadata:helper,bundleInventorySha256:inventoryHash(files),
    nativeElfFiles:files.filter(row=>row.architecture).map(({path,sha256,architecture})=>({path,sha256,architecture}))}};
}

export function validatePreparation({source,disabledPackage,prepared,entry,packaging,native,guard,embeddedRuntime,originalB,privateSourceVerified}) {
  assert.equal(source.kind,'M6_DECLARED_LINUX_DISABLED_SOURCE');assert.equal(source.status,'PASS_DECLARED_LINUX_DISABLED_SOURCE');
  assert.ok(LINUX_TARGETS.includes(source.target));assert.equal(source.soleParent,source.baseCommit);
  assert.notEqual(source.disabledCommit,source.baseCommit);assert.notEqual(source.disabledTree,source.baseTree);
  assert.equal(source.policy.path,POLICY_PATH);assert.deepEqual(source.policy.disabledPlatforms,[source.target]);
  assert.notEqual(source.policy.beforeSha256,source.policy.afterSha256);assert.equal(privateSourceVerified,true);
  assert.equal(originalB.status,'PASS_ORIGINAL_B_UNCHANGED');assert.equal(prepared.status,'PASS_M5_PREPARED_RUNTIME');
  assert.equal(prepared.sourceCommit,source.baseCommit);assert.equal(prepared.platformKey,source.target);
  assert.equal(disabledPackage.manifestSchemaVersion,2);assert.equal(disabledPackage.manifestSourceCommit,source.disabledCommit);
  assert.equal(disabledPackage.platformKey,source.target);assert.equal(disabledPackage.signingMode,'none');
  assert.equal(disabledPackage.appId,'com.multizen.desktop');assert.equal(disabledPackage.productName,'MultiZen');
  assert.equal(disabledPackage.updaterConfiguration.status,'PASS_PACKAGED_UPDATER_CONFIGURATION');
  assert.equal(disabledPackage.updaterConfiguration.sha256,disabledPackage.updaterConfigSha256);assert.equal(disabledPackage.updaterConfiguration.automaticUpdateExecuted,false);
  validateConfiguration(disabledPackage.updaterConfiguration.configuration);
  assert.equal(disabledPackage.executableSha256,prepared.privateInputs.electronSha256);
  assert.equal(disabledPackage.helperSha256,prepared.privateInputs.helper.sha256);
  assert.equal(disabledPackage.helperMetadata.uid,0);assert.equal(disabledPackage.helperMetadata.gid,0);assert.equal(disabledPackage.helperMetadata.mode,0o4755);
  assert.equal(entry.status,'PASS_PACKAGE_ENTRY');assert.equal(entry.target,source.target);assert.equal(entry.publish,'never');
  assert.equal(entry.nativeRebuild,'native-rebuild.json');assert.equal(entry.workspaceNativeGuard,'workspace-native-guard.json');
  assert.equal(packaging.status,'VERIFIED_PACKAGE_RESOURCES');assert.equal(packaging.platformKey,source.target);
  assert.equal(packaging.sourceCommit,source.disabledCommit);assert.equal(packaging.runtime.sourceCommit,source.disabledCommit);assert.equal(packaging.signingMode,'none');
  assert.equal(native.status,'PASS_ISOLATED_ELECTRON_REBUILD');assert.equal(native.target,source.target);assert.equal(native.electronVersion,'33.4.11');assert.equal(String(native.expectedAbi),'130');
  assert.equal(native.buildPath,entry.isolatedApp);assert.equal(native.projectRootPath,entry.isolatedApp);
  assert.equal(native.nativeFiles.find(row=>row.file==='node_modules/better-sqlite3/build/Release/better_sqlite3.node')?.sha256,disabledPackage.packagedSqliteSha256);
  assert.equal(guard.status,'PASS_NATIVE_WORKSPACE_GUARD');assert.deepEqual(guard.changed,[]);assert.equal(guard.beforeCount,guard.afterCount);assert.equal(guard.beforeCount,entry.workspaceNativeFilesCompared);
  assert.equal(embeddedRuntime.electron,'33.4.11');assert.equal(embeddedRuntime.abi,'130');assert.equal(embeddedRuntime.platform,'linux');
  assert.equal(embeddedRuntime.arch,source.target.slice(6));assert.equal(embeddedRuntime.sqliteNativeLoaded,true);
  return {status:'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION',candidateBPackage:'NOT_REQUIRED_BEFORE_M5_SESSION',runtimeResult:'NOT_EXECUTED',
    compatibilityResult:'NOT_EXECUTED',nativeAbiVerified:true,guiApplicationLaunched:false,sessionBound:false,cryptoAvailabilityTested:false,
    scope:'Independent D through unchanged unified entry before B package exists; B/D package equivalence and runtime admission remain separate'};
}

export function compareAdmittedPackages(b,d,source) {
  requireMatchingConfigurations({B:b.updaterConfiguration,D:d.updaterConfiguration});
  assert.equal(b.manifestSourceCommit,source.baseCommit);assert.equal(d.manifestSourceCommit,source.disabledCommit);
  for(const key of ['platformKey','version','productName','appId','updaterConfigSha256','executableSha256','helperSha256','manifestSchemaVersion','sourceManifestSha256',
    'upstreamCoreSha256','coreSha256','runtimeVersion','entryProtocol','hostProtocolVersion','signingMode'])assert.equal(d[key],b[key],'D changed '+key);
  assert.notEqual(b.mainSha256,d.mainSha256);assert.notEqual(b.appAsarSha256,d.appAsarSha256);
  return {status:'PASS_CURRENT_B_AND_ORIGINAL_D_PACKAGE_BINDING',hostBinaryEqualityRequired:false,nativeAcceptance:false};
}
