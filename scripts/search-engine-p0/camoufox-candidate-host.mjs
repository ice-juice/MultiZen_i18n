import { app } from 'electron';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import {connectMarionette} from './marionette.mjs';
import net from 'node:net';
const root=process.cwd(),data=resolve(process.env.CAMOUFOX_SEARCH_PROBE_DATA),engine=resolve(process.env.CAMOUFOX_SEARCH_PROBE_ENGINE);
app.setPath('userData',join(data,'electron'));app.setPath('sessionData',join(data,'electron-session'));
const require=createRequire(join(root,'apps/desktop/package.json'));
const {firefox}=require('playwright-core');
const names={google:'Google',bing:'Bing',duckduckgo:'DuckDuckGo'};
const report={checks:[],errors:[],launch:'production configuration, no Marionette'};
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const owned=new Set();
const production=process.env.CAMOUFOX_SEARCH_PRODUCTION_MODULE?require(process.env.CAMOUFOX_SEARCH_PRODUCTION_MODULE):undefined;
assert.ok(production,'Run with the production module wrapper');
async function nativeControl(profile){
 const m=await connectMarionette(2828);
 try{assert.equal((await m.exec('return Services.dirsvc.get("ProfD",Ci.nsIFile).path;')).toLowerCase(),profile.toLowerCase());return m;}
 catch(error){m.close();throw error;}
}
async function assertNativePortFree(){const s=net.createServer();await new Promise((ok,no)=>{s.once('error',no);s.listen(2828,'127.0.0.1',ok);});await new Promise(r=>s.close(r));}
app.whenReady().then(async()=>{try{
  process.env.CAMOUFOX_INSTALL_DIR=engine;
  const {launchOptions}=await import(pathToFileURL(require.resolve('camoufox-js')).href);
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>['PATH','SystemRoot','WINDIR','SystemDrive','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','PROGRAMFILES','PATHEXT','LANG'].some(n=>n.toLowerCase()===k.toLowerCase())));
  async function start(id,provider,flags={}){
    const profile=join(data,id),nonce=randomUUID();await mkdir(profile,{recursive:true});
    const opts=await launchOptions({headless:false,exclude_addons:['UBO'],env,window:[1280,800]});
    let prepared;
    if(production){
      prepared=await production.prepareCamoufoxSearch({searchProviderManaged:provider!==undefined,searchProvider:provider},profile,opts.executablePath,{candidatesDirectory:resolve('scripts/search-engine-p0/.runtime/production-candidates')});
      if(prepared.executablePath)opts.executablePath=prepared.executablePath;
      opts.firefoxUserPrefs={...opts.firefoxUserPrefs,...prepared.firefoxUserPrefs};opts.env={...opts.env,...prepared.browserEnv};
    }else opts.firefoxUserPrefs={...opts.firefoxUserPrefs,'multizen.search.provider':provider??'','multizen.search.nonce':nonce};
    if(process.env.CAMOUFOX_SEARCH_DIAGNOSE==='1'||process.env.CAMOUFOX_SEARCH_E2E==='1'){await assertNativePortFree();opts.env.MOZ_MARIONETTE='1';opts.args.push('--marionette','--remote-allow-system-access');}
    if(flags.offline)opts.proxy={server:'http://127.0.0.1:1'};
    const context=await firefox.launchPersistentContext(profile,opts);owned.add(context);
    if(process.env.CAMOUFOX_SEARCH_DIAGNOSE==='1'){
      const m=await nativeControl(profile);console.log('DIAG',JSON.stringify(await m.exec(`const {SearchService:s}=ChromeUtils.importESModule('moz-src:///toolkit/components/search/SearchService.sys.mjs');return {ready:s.isInitialized,success:s.hasSuccessfullyInitialized,provider:Services.prefs.getStringPref('multizen.search.provider','missing'),nonce:Services.prefs.getStringPref('multizen.search.nonce','missing')};`)));m.close();
    }
    if(prepared){
      const status=await prepared.finish();console.log('NATIVE',JSON.stringify(status));
      return {context,profile,status:{...status,actualUrl:status.actualSearchUrl,initialized:['applied','unmanaged'].includes(status.state)}};
    }
    let status;
    for(let i=0;i<100;i++){try{const j=JSON.parse(await readFile(join(profile,'multizen-search-status.json'),'utf8'));if(j.nonce===nonce){status=j;break;}}catch{}await pause(100);}
    if(!status)throw Error('no native status after initialization');
    return {context,status};
  }
  if(process.env.CAMOUFOX_SEARCH_CANCEL_RACE==='1'){
    report.launch='Native diagnostic control only for manual-default mutation; cancellation restart has no remote control flags';
    process.env.CAMOUFOX_SEARCH_E2E='1';
    const {context:first,profile:raceProfile}=await start('cancel-race','google');
    const m=await nativeControl(raceProfile);
    const changed=await m.asyncExec(`const done=arguments[arguments.length-1];(async()=>{const {SearchService:s}=ChromeUtils.importESModule('moz-src:///toolkit/components/search/SearchService.sys.mjs');await s.setDefault(s.getEngineByName('Bing'),s.CHANGE_REASON.USER);return {name:(await s.getDefault()).name,uri:(await s.getDefault()).getSubmission('probe').uri.spec};})().then(done,e=>done({error:String(e)}));`);
    assert.equal(changed.name,'Bing');m.close();await first.close();owned.delete(first);
    delete process.env.CAMOUFOX_SEARCH_E2E;
    const {context:second,status}=await start('cancel-race',undefined);assert.equal(status.actualName,'Bing');assert.equal(status.state,'unmanaged');
    report.checks.push({case:'Google-managed-native-change-Bing-cancel-restart',changed,status});await second.close();owned.delete(second);
    const {context:offline,status:offlineStatus}=await start('offline','duckduckgo',{offline:true});assert.equal(offlineStatus.state,'applied');
    report.checks.push({case:'offline-native-initialization',status:offlineStatus});await offline.close();owned.delete(offline);
    report.result='PASS';return;
  }
  if(process.env.CAMOUFOX_SEARCH_E2E==='1'){
    report.launch='Marionette enabled only for native toolbar acceptance; production configuration separately tested';
    for(const provider of Object.keys(names)){
      const {context,status,profile}=await start('native-toolbar',provider);
      const m=await nativeControl(profile);
      const field=await m.call('WebDriver:FindElement',{using:'css selector',value:'#urlbar-input'});
      console.log('URLBAR',JSON.stringify(field));
      const id=field.value?.['element-6066-11e4-a52e-4f735466cecf']??field['element-6066-11e4-a52e-4f735466cecf'];assert.ok(id);
      const query='multizen 中文 空格 & + search validation';
      const requests=[],requestFailures=[];
      context.on('request',r=>{if(r.isNavigationRequest())requests.push(r.url());});
      context.on('requestfailed',r=>{if(r.isNavigationRequest())requestFailures.push({url:r.url(),failure:r.failure()});});
      await m.call('WebDriver:ElementClick',{id});await m.call('WebDriver:ElementClear',{id});
      await m.call('WebDriver:ElementSendKeys',{id,text:query});
      const typed=await m.exec('return window.gURLBar.value;');assert.equal(typed,query);
      await m.call('WebDriver:ElementSendKeys',{id,text:'\uE007'}).catch(e=>console.log('ENTER',e.message));
      await pause(15000);
      const actual=await m.exec('return {uri:window.gBrowser.selectedBrowser.currentURI.spec,value:window.gURLBar.value};');
      const page=context.pages()[0];const pageTitle=await page.title().catch(()=>null);
      report.checks.push({case:'native-toolbar',provider,query,status,actual,requests,requestFailures,pageTitle});console.log('NATIVE TOOLBAR',JSON.stringify({actual,requests,requestFailures,pageTitle}));
      m.close();await context.close();owned.delete(context);
    }
    report.result='OBSERVED';return;
  }
  for(const p of Object.keys(names)){
    for(let round=0;round<2;round++){
      const {context,status}=await start('shared-profile',p);assert.equal(status.actualName,names[p]);assert.equal(status.initialized,true);
      report.checks.push({provider:p,round,status});console.log('PASS',p,round,status.actualUrl);await context.close();owned.delete(context);
    }
  }
  const {context:retained,status:retainedStatus}=await start('shared-profile',undefined);assert.equal(retainedStatus.actualName,'DuckDuckGo');
  const {context:other,status:otherStatus}=await start('independent-profile','bing');assert.equal(otherStatus.actualName,'Bing');
  report.checks.push({case:'cancel-management-keeps-current',status:retainedStatus},{case:'parallel-independent',first:retainedStatus,second:otherStatus});
  await other.close();owned.delete(other);assert.equal(retained.pages()[0].isClosed(),false);await retained.close();owned.delete(retained);
  if(production){
    const profile=join(data,'shared-profile'),candidatesDirectory=resolve('scripts/search-engine-p0/.runtime/production-candidates');
    const fixed=await production.prepareCamoufoxSearch({},profile,join(data,'source-removed','camoufox.exe'),{candidatesDirectory});
    assert.ok(fixed.executablePath);report.checks.push({case:'adopted-candidate-with-original-absent',passed:true});
    const candidate=dirname(fixed.executablePath),dependency=join(candidate,'dependentlibs.list'),before=await readFile(dependency);
    try{
      await rm(dependency);
      await assert.rejects(()=>production.prepareCamoufoxSearch({},profile,join(data,'source-removed','camoufox.exe'),{candidatesDirectory}),/SEARCH_ADOPTED_CANDIDATE_UNAVAILABLE/);
      report.checks.push({case:'missing-noncore-dependency-rejected',passed:true});
    }finally{await writeFile(dependency,before);}
    const extra=join(candidate,'multizen-unexpected-test-file');
    try{
      await writeFile(extra,'probe');
      await assert.rejects(()=>production.prepareCamoufoxSearch({},profile,join(data,'source-removed','camoufox.exe'),{candidatesDirectory}),/SEARCH_ADOPTED_CANDIDATE_UNAVAILABLE/);
      report.checks.push({case:'extra-candidate-file-rejected',passed:true});
    }finally{await rm(extra,{force:true});}
    await production.prepareCamoufoxSearch({},profile,join(data,'source-removed','camoufox.exe'),{candidatesDirectory});
    report.checks.push({case:'candidate-restored-and-reverified',passed:true});
  }
  report.result='PASS';
}catch(e){report.errors.push(e.stack??String(e));report.result='FAIL';console.error(e);}finally{
  for(const context of owned)await context.close().catch(()=>{});
  await writeFile(join(data,'report.json'),JSON.stringify(report,null,2));app.exit(report.errors.length?1:0);
}});
