import assert from 'node:assert/strict';
import {POLICY_PATH,TARGET} from './source-variant.mjs';
import {requireMatchingConfigurations} from '../../../m4/installation/windows/updater-config.mjs';

export function validatePreparation({source,basePackage,disabledPackage,identity,entry,packaging,native,guard,originalB,privateSourceVerified,updater}) {
  requireMatchingConfigurations(updater);
  assert.equal(source.kind,'M6_DECLARED_DISABLED_SOURCE');assert.equal(source.status,'PASS_DECLARED_DISABLED_SOURCE');
  assert.equal(source.target,TARGET);assert.equal(source.soleParent,source.baseCommit);assert.notEqual(source.disabledCommit,source.baseCommit);
  assert.notEqual(source.baseTree,source.disabledTree);assert.equal(source.policy.path,POLICY_PATH);assert.deepEqual(source.policy.disabledPlatforms,[TARGET]);
  assert.notEqual(source.policy.beforeSha256,source.policy.afterSha256);assert.equal(privateSourceVerified,true);
  assert.equal(originalB.status,'PASS_ORIGINAL_B_UNCHANGED');
  assert.equal(basePackage.manifestSchemaVersion,2);assert.equal(disabledPackage.manifestSchemaVersion,2);
  assert.equal(basePackage.manifestSourceCommit,source.baseCommit);assert.equal(disabledPackage.manifestSourceCommit,source.disabledCommit,'D manifest must identify D');
  assert.equal(disabledPackage.version,basePackage.version);assert.equal(disabledPackage.productName,basePackage.productName);
  assert.equal(disabledPackage.coreSha256,basePackage.coreSha256);assert.equal(disabledPackage.runtimeVersion,basePackage.runtimeVersion);
  assert.equal(disabledPackage.entryProtocol,basePackage.entryProtocol);assert.equal(disabledPackage.hostProtocolVersion,basePackage.hostProtocolVersion);
  assert.notEqual(disabledPackage.mainSha256,basePackage.mainSha256,'D must contain a newly built disabled-policy main');
  assert.equal(identity.appId,'com.multizen.desktop');assert.equal(identity.productName,'MultiZen');assert.equal(identity.version,basePackage.version);
  assert.equal(identity.configUnchanged,true);assert.equal(identity.hostSourceBlobUnchanged,true);assert.equal(identity.coreManifestBlobUnchanged,true);
  assert.equal(entry.status,'PASS_PACKAGE_ENTRY');assert.equal(entry.target,TARGET);assert.equal(entry.publish,'never');
  assert.equal(entry.nativeRebuild,'native-rebuild.json');assert.equal(entry.workspaceNativeGuard,'workspace-native-guard.json');
  assert.equal(packaging.status,'VERIFIED_PACKAGE_RESOURCES');assert.equal(packaging.platformKey,TARGET);assert.equal(packaging.sourceCommit,source.disabledCommit);
  assert.equal(packaging.runtime.sourceCommit,source.disabledCommit);
  assert.equal(native.status,'PASS_ISOLATED_ELECTRON_REBUILD');assert.equal(native.target,TARGET);assert.equal(native.electronVersion,'33.4.11');assert.equal(String(native.expectedAbi),'130');
  assert.equal(native.buildPath,entry.isolatedApp);assert.equal(native.projectRootPath,entry.isolatedApp);
  const sqlite=native.nativeFiles.find(row=>row.file==='node_modules/better-sqlite3/build/Release/better_sqlite3.node');
  assert.ok(sqlite,'Normal native SQLite resource is required');assert.equal(sqlite.sha256,disabledPackage.packagedSqliteSha256);
  assert.equal(guard.status,'PASS_NATIVE_WORKSPACE_GUARD');assert.deepEqual(guard.changed,[]);
  assert.equal(guard.beforeCount,guard.afterCount);assert.equal(guard.beforeCount,entry.workspaceNativeFilesCompared);
  return {status:'PASS_DECLARED_DISABLED_PACKAGE_PREPARATION',compatibilityResult:'NOT_EXECUTED',runtimeResult:'NOT_EXECUTED',
    disabledPlatforms:[TARGET],hostBinaryEqualityRequired:false,
    scope:'Exact B parent with one policy-file diff; complete D package through the unchanged unified entry. No runtime or B/D/B acceptance.'};
}
