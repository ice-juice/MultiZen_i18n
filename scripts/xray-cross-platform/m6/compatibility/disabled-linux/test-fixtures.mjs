/** Synthetic metadata fixtures; never native evidence. */
export function fixture(target='linux-arm64') {
  const updater={status:'PASS_PACKAGED_UPDATER_CONFIGURATION',sha256:'a'.repeat(64),bytes:120,automaticUpdateExecuted:false,
    configuration:{provider:'github',owner:'ice-juice',repo:'MultiZen_i18n',updaterCacheDirName:'@multizendesktop-updater'}};
  const source={kind:'M6_DECLARED_LINUX_DISABLED_SOURCE',status:'PASS_DECLARED_LINUX_DISABLED_SOURCE',target,baseCommit:'b'.repeat(64),disabledCommit:'d'.repeat(64),
    soleParent:'b'.repeat(64),baseTree:'before',disabledTree:'after',policy:{path:'apps/desktop/src/main/xray/XrayReleasePolicy.ts',disabledPlatforms:[target],beforeSha256:'before',afterSha256:'after'}};
  const disabledPackage={platformKey:target,version:'0.4.7',appId:'com.multizen.desktop',productName:'MultiZen',manifestSchemaVersion:2,manifestSourceCommit:source.disabledCommit,
    signingMode:'none',executableSha256:'e'.repeat(64),helperSha256:'f'.repeat(64),helperMetadata:{uid:0,gid:0,mode:0o4755},
    packagedSqliteSha256:'9'.repeat(64),updaterConfigSha256:updater.sha256,updaterConfiguration:updater,mainSha256:'1'.repeat(64),appAsarSha256:'2'.repeat(64),
    sourceManifestSha256:'3'.repeat(64),upstreamCoreSha256:'4'.repeat(64),coreSha256:'4'.repeat(64),runtimeVersion:'26.11.9',entryProtocol:'http',hostProtocolVersion:2,
    runtimeManifestSha256:'5'.repeat(64),hostSha256:'6'.repeat(64),bundleInventorySha256:'7'.repeat(64)};
  return {source,disabledPackage,prepared:{status:'PASS_M5_PREPARED_RUNTIME',sourceCommit:source.baseCommit,platformKey:target,
      privateInputs:{electronSha256:disabledPackage.executableSha256,helper:{sha256:disabledPackage.helperSha256}}},
    entry:{status:'PASS_PACKAGE_ENTRY',target,publish:'never',nativeRebuild:'native-rebuild.json',workspaceNativeGuard:'workspace-native-guard.json',isolatedApp:'stage/app',workspaceNativeFilesCompared:2},
    packaging:{status:'VERIFIED_PACKAGE_RESOURCES',platformKey:target,sourceCommit:source.disabledCommit,signingMode:'none',runtime:{sourceCommit:source.disabledCommit}},
    native:{status:'PASS_ISOLATED_ELECTRON_REBUILD',target,electronVersion:'33.4.11',expectedAbi:'130',buildPath:'stage/app',projectRootPath:'stage/app',
      nativeFiles:[{file:'node_modules/better-sqlite3/build/Release/better_sqlite3.node',sha256:disabledPackage.packagedSqliteSha256}]},
    guard:{status:'PASS_NATIVE_WORKSPACE_GUARD',changed:[],beforeCount:2,afterCount:2},embeddedRuntime:{electron:'33.4.11',abi:'130',platform:'linux',arch:target.slice(6),sqliteNativeLoaded:true},
    originalB:{status:'PASS_ORIGINAL_B_UNCHANGED'},privateSourceVerified:true};
}
