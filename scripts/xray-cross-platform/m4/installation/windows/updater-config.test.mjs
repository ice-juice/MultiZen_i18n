import test from 'node:test';
import assert from 'node:assert/strict';
import {validateConfiguration,expectedUpdaterCacheName,inspectConfiguration} from './updater-config.mjs';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,readFile,lstat,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname,basename} from 'node:path';
const valid=()=>({provider:'github',owner:'ice-juice',repo:'MultiZen_i18n',updaterCacheDirName:'@multizendesktop-updater',releaseType:'release'});
test('public provider configuration is distinct from publication or automatic-update acceptance',()=>{assert.deepEqual(validateConfiguration(valid()),valid());});
test('the actual locked builder preserves the scoped package at-sign in its cache name',()=>{
  const require=createRequire(new URL('../../../../../apps/desktop/package.json',import.meta.url));
  assert.equal(require('app-builder-lib/package.json').version,'25.1.8');
  const actual=require('app-builder-lib/out/util/filename').sanitizeFileName(require('./package.json').name).toLowerCase()+'-updater';
  assert.equal(actual,'@multizendesktop-updater');assert.equal(expectedUpdaterCacheName(),actual);
  assert.equal(validateConfiguration({...valid(),updaterCacheDirName:actual}).updaterCacheDirName,actual);
});
test('wrong source, generic feed, embedded credentials and invented signing trust are rejected',()=>{
  for(const edit of [v=>v.provider='generic',v=>v.owner='other',v=>v.repo='other',v=>v.token='secret',v=>v.headers={Authorization:'secret'},v=>v.updaterCacheDirName='../outside',v=>v.publisherName=['unverified'],v=>v.channel='beta']){
    const value=valid();edit(value);assert.throws(()=>validateConfiguration(value));
  }
});
test('locked PublishManager writes original NSIS metadata with publish never, but dir or null publisher cannot generate it',async()=>{
  const require=createRequire(new URL('../../../../../apps/desktop/package.json',import.meta.url));
  const {PublishManager}=require('app-builder-lib/out/publish/PublishManager'),{Platform}=require('app-builder-lib/out/core'),{AppInfo}=require('app-builder-lib/out/appInfo');
  const {CancellationToken}=require('builder-util-runtime');
  const base=require('js-yaml').load(await readFile(new URL('../../../../../apps/desktop/electron-builder.yml',import.meta.url),'utf8'));
  const temporaryRoot=await realpath(tmpdir()),directory=await mkdtemp(join(temporaryRoot,'multizen-updater-afterpack-'));
  try {
    for(const [name,targets,publish]of [['normal',['nsis'],base.publish],['directory',['dir'],base.publish],['disabled-provider',['nsis'],null]]) {
      const output=join(directory,name);await mkdir(join(output,'resources'),{recursive:true});
      const config={...base,publish},metadata=require('./package.json'),appInfo=new AppInfo({metadata,config});let afterPack,artifactCreated;
      const info={metadata,config,appInfo,cancellationToken:new CancellationToken(),addAfterPackHandler:handler=>{afterPack=handler;},artifactCreated:handler=>{artifactCreated=handler;}};
      const manager=new PublishManager(info,{publish:'never'}),packager={info,config,appInfo,platform:Platform.WINDOWS,
        platformSpecificBuildOptions:base.win,expandMacro:value=>value,getResourcesDir:path=>join(path,'resources'),isForceCodeSigningVerification:false};
      await afterPack({packager,appOutDir:output,electronPlatformName:'win32',arch:1,targets:targets.map(name=>({name}))});
      assert.equal(manager.isPublish,false);assert.equal(manager.nameToPublisher.size,0);
      artifactCreated({publishConfig:base.publish,packager,file:join(output,'fixture.exe')});assert.equal(manager.nameToPublisher.size,0);
      const file=join(output,'resources/app-update.yml');
      if(name==='normal'){const result=await inspectConfiguration(file);assert.equal(result.status,'PASS_PACKAGED_UPDATER_CONFIGURATION');assert.equal(result.configuration.updaterCacheDirName,appInfo.updaterCacheDirName);}
      else await assert.rejects(lstat(file),{code:'ENOENT'});
    }
  }finally{assert.equal(await realpath(directory),directory);assert.equal(dirname(directory),temporaryRoot);assert.ok(basename(directory).startsWith('multizen-updater-afterpack-'));await rm(directory,{recursive:true,force:true});}
});
