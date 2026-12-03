import electron from 'electron';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import net from 'node:net';
import assert from 'node:assert/strict';
import { connectMarionette } from './marionette.mjs';
const {app}=electron;
const config=JSON.parse(await readFile(process.env.SEARCH_P0_CONFIG,'utf8'));
const {root,data,cloakBinary,camoufoxRoot}=config;
app.setPath('userData',join(data,'electron'));app.setPath('sessionData',join(data,'electron-session'));
const require=createRequire(join(root,'apps/desktop/package.json'));
const {chromium,firefox}=require('playwright-core');
const providers=[
  {id:'google',name:'Google',keyword:'multizen-p0-google',url:'https://www.google.com/search?q=%s'},
  {id:'bing',name:'Bing',keyword:'multizen-p0-bing',url:'https://www.bing.com/search?q=%s'},
  {id:'duckduckgo',name:'DuckDuckGo',keyword:'multizen-p0-duckduckgo',url:'https://duckduckgo.com/?q=%s'},
];
const report={startedAt:new Date().toISOString(),sourceCommit:execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),platform:process.platform,arch:process.arch,runtime:{electron:process.versions.electron,node:process.versions.node,playwright:require('playwright-core/package.json').version},result:'RUNNING',engines:[],harnessErrors:[],boundaries:[
  'P0 isolated engine probe, not production application integration or installer acceptance.',
  'Only task-owned profiles; installed engine files are read-only and hashed before/after.',
  'Native search service readback is distinct from successful address-bar search or external site reachability.',
  'Blocked setup prevents downstream acceptance; unexecuted address-bar/restart/isolation criteria are never marked passed.',
]};
const redact=s=>s.split(camoufoxRoot).join('<camoufox-install>').split(dirname(cloakBinary)).join('<cloak-install>').split(data).join('<test-data>').split(root).join('<project>');
const save=async()=>writeFile(join(data,'report.json'),redact(JSON.stringify(report,null,2))+'\n');
const hash=async p=>{const h=createHash('sha256');for await(const c of createReadStream(p))h.update(c);return h.digest('hex');};
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>['PATH','SystemRoot','WINDIR','SystemDrive','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','PROGRAMFILES','PATHEXT','LANG'].some(a=>a.toLowerCase()===k.toLowerCase())));
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const owned=new Set();
report.scriptHashes=Object.fromEntries(await Promise.all(['run.mjs','host.mjs','marionette.mjs'].map(async f=>[f,await hash(join(root,'scripts/search-engine-p0',f))])));

async function openChrome(profile,extra=[],attempt=0) {
  await mkdir(profile,{recursive:true});
  const args=[`--user-data-dir=${profile}`,'--remote-debugging-port=0','--no-first-run','--no-default-browser-check','--lang=zh-CN','--disable-backgrounding-occluded-windows','--restore-last-session','--fingerprint=480163','--fingerprint-platform=windows','--fingerprint-timezone=America/Los_Angeles',...extra,'about:blank'];
  const child=spawn(cloakBinary,args,{env,windowsHide:true,stdio:['ignore','ignore','pipe']});
  let log='',browser;
  try {
    const endpoint=await new Promise((ok,no)=>{const timer=setTimeout(()=>no(Error('CloakBrowser DevTools timeout')),20000);child.stderr.on('data',b=>{log+=b;const m=log.match(/DevTools listening on (ws:\/\/[^\s]+)/);if(m){clearTimeout(timer);ok(m[1]);}});child.once('error',e=>{clearTimeout(timer);no(e);});child.once('exit',code=>{clearTimeout(timer);no(Error(`CloakBrowser exited ${code}`));});});
    browser=await chromium.connectOverCDP(endpoint,{timeout:10000});
  }catch(e){
    child.kill();await writeFile(join(profile,'p0-launch-failure.log'),redact(log));
    // A known PROFILE_IN_USE exit is safe to retry after the owned process exited.
    // Timeouts are not retried: their browser state is uncertain.
    if(e.message==='CloakBrowser exited 21'&&child.exitCode===21&&attempt===0){
      (report.startupRetries??=[]).push({profile:relative(data,profile),reason:'PROFILE_IN_USE',retry:1});
      await pause(1000);return openChrome(profile,extra,1);
    }
    throw Error(`${e.message}\n${redact(log.slice(-1500))}`);
  }
  const close=async()=>{
    if(browser.isConnected()){const s=await browser.newBrowserCDPSession();await s.send('Browser.close').catch(()=>{});}
    if(child.exitCode===null){await Promise.race([new Promise(r=>child.once('exit',r)),pause(5000)]);if(child.exitCode===null)child.kill();}
    await writeFile(join(profile,'p0-process.log'),redact(log));owned.delete(close);await pause(750);
  };owned.add(close);
  const context=browser.contexts()[0];
  const page=context.pages()[0]??await context.waitForEvent('page',{timeout:10000});page.setDefaultTimeout(5000);
  await page.goto('chrome://settings/searchEngines',{waitUntil:'domcontentloaded'});
  await page.locator('settings-search-engines-page').waitFor({state:'attached'});
  for(let i=0;i<50;i++){const list=await chromeApi(page,'read');if(allEngines(list).length)break;await pause(200);}
  return {browser,page,close};
}
async function chromeApi(page,action,provider) {
  return page.locator('settings-search-engines-page').evaluate(async(el,{action,provider})=>{
    let p=el.browserProxy_;
    for(let i=0;!p&&i<100;i++){await new Promise(r=>setTimeout(r,50));p=el.browserProxy_;}
    if(!p)throw Error('Search settings component did not initialize');
    if(action==='add'){
      p.searchEngineEditStarted(-1);
      const valid=await Promise.all([p.validateSearchEngineInput('searchEngine',provider.name),p.validateSearchEngineInput('keyword',provider.keyword),p.validateSearchEngineInput('queryUrl',provider.url)]);
      p.searchEngineEditCompleted(provider.name,provider.keyword,provider.url,'');
      await new Promise(r=>setTimeout(r,400));return {valid,list:await p.getSearchEnginesList()};
    }
    return p.getSearchEnginesList();
  },{action,provider});
}
const allEngines=list=>['defaults','actives','others'].flatMap(k=>list[k]??[]);
async function probeChrome() {
  const r={engine:'cloakbrowser',release:JSON.parse(await readFile(join(dirname(cloakBinary),'../current.json'),'utf8')).version,result:'RUNNING',attempts:[],restartReadback:null,acceptance:{addressBar:'BLOCKED_SETUP',persistence:'BLOCKED_SETUP',isolation:'BLOCKED_SETUP'}};
  report.engines.push(r);
  const files=['chrome.exe','chrome.dll','resources.pak'];r.hashes=Object.fromEntries(await Promise.all(files.map(async f=>[f,await hash(join(dirname(cloakBinary),f))])));
  const profile=join(data,'cloak-ui');let b=await openChrome(profile);r.browserVersion=b.browser.version();r.initial=await chromeApi(b.page,'read');
  for(const p of providers){
    const attempt={provider:p.id,method:'native-settings-ui'};
    await b.page.getByRole('button',{name:'点击即可打开“添加网站搜索引擎”对话框'}).click();
    const dialog=b.page.locator('settings-search-engine-edit-dialog');
    const inputs=dialog.locator('input');assert.ok(await inputs.count()>=3);
    await inputs.nth(0).fill(p.name);await inputs.nth(1).fill(p.keyword);await inputs.nth(2).fill(p.url);
    await dialog.getByRole('button',{name:/^(添加|Add)$/}).click();await pause(500);
    attempt.readback=await chromeApi(b.page,'read');attempt.registered=allEngines(attempt.readback).some(e=>e.name===p.name);
    r.attempts.push(attempt);console.log(`CHECK CloakBrowser UI ${p.id}: ${attempt.registered?'registered':'NOT registered'}`);
  }
  await b.page.screenshot({path:join(data,'cloak-settings-after-add.png')});
  await b.close();b=await openChrome(profile);r.restartReadback=await chromeApi(b.page,'read');
  r.defaultChanges=[];
  for(const p of providers){
    const before=await chromeApi(b.page,'read');const target=allEngines(before).find(e=>e.name===p.name);
    if(!target){r.defaultChanges.push({provider:p.id,error:'engine absent'});continue;}
    await b.page.locator('settings-search-engines-page').evaluate((el,index)=>el.browserProxy_.setDefaultSearchEngine(index,1,false),target.modelIndex);
    await pause(300);const after=await chromeApi(b.page,'read');
    const change={provider:p.id,actual:allEngines(after).find(e=>e.default),passed:allEngines(after).some(e=>e.default&&e.name===p.name)};
    await b.close();b=await openChrome(profile);change.afterRestart=allEngines(await chromeApi(b.page,'read')).find(e=>e.default);change.persisted=change.afterRestart?.name===p.name;r.defaultChanges.push(change);
  }
  r.defaultAfterRestart=allEngines(await chromeApi(b.page,'read')).find(e=>e.default);
  const second=await openChrome(join(data,'cloak-independent'));
  const addition=await chromeApi(second.page,'add',providers[1]);const entry=allEngines(addition.list).find(e=>e.keyword===providers[1].keyword);
  if(!entry)throw Error('Independent profile registration failed');
  await second.page.locator('settings-search-engines-page').evaluate((el,index)=>el.browserProxy_.setDefaultSearchEngine(index,1,false),entry.modelIndex);await pause(300);
  r.isolation={first:allEngines(await chromeApi(b.page,'read')).find(e=>e.default)?.name,second:allEngines(await chromeApi(second.page,'read')).find(e=>e.default)?.name};
  await second.close();r.isolation.firstAfterClosingSecond=allEngines(await chromeApi(b.page,'read')).find(e=>e.default)?.name;
  r.isolation.passed=r.isolation.first==='DuckDuckGo'&&r.isolation.second==='Bing'&&r.isolation.firstAfterClosingSecond==='DuckDuckGo';await b.close();
  for(const p of providers){
    const pp=join(data,`cloak-pref-${p.id}`);await mkdir(join(pp,'Default'),{recursive:true});
    const template={short_name:p.name,keyword:p.keyword,url:p.url.replace('%s','{searchTerms}'),suggestions_url:'',favicon_url:'',encoding:'UTF-8',is_active:true,safe_for_autoreplace:false};
    await writeFile(join(pp,'Default','Preferences'),JSON.stringify({default_search_provider:{enabled:true,name:p.name,keyword:p.keyword,search_url:template.url,encodings:'UTF-8'},default_search_provider_data:{template_url_data:template}}));
    const test=await openChrome(pp);const list=await chromeApi(test.page,'read');
    r.attempts.push({provider:p.id,method:'preference-seeding',readback:list,registered:allEngines(list).some(e=>e.name===p.name)});await test.close();
  }
  r.extension={status:'NOT_VALIDATED',reason:'Exploratory extension runs did not establish successful loading; one launch timed out. Native settings is the selected candidate. No claim that all extension overrides are unsupported.'};
  r.hashesUnchanged=(await Promise.all(files.map(async f=>(await hash(join(dirname(cloakBinary),f)))===r.hashes[f]))).every(Boolean);
  r.acceptance={addressBar:'NOT_EXECUTED_NATIVE_UI_TOOLS_UNAVAILABLE',persistence:r.defaultChanges.every(a=>a.persisted)?'PASS':'FAIL',isolation:r.isolation.passed?'PASS':'FAIL'};
  r.result=r.defaultChanges.every(a=>a.passed&&a.persisted)&&r.isolation.passed?'CONFIGURATION_PROVEN':'BLOCKED';
  await save();
}
async function assertPortFree(port){const s=net.createServer();await new Promise((ok,no)=>{s.once('error',no);s.listen(port,'127.0.0.1',ok);});await new Promise(r=>s.close(r));}
async function probeFirefox(){
  const r={engine:'camoufox',release:JSON.parse(await readFile(join(camoufoxRoot,'version.json'),'utf8')),result:'RUNNING',attempts:[],acceptance:{addressBar:'BLOCKED_SETUP',persistence:'BLOCKED_SETUP',isolation:'BLOCKED_SETUP'}};report.engines.push(r);
  const files=['camoufox.exe','xul.dll','omni.ja','browser/omni.ja','distribution/policies.json','camoufox.cfg'];r.hashes=Object.fromEntries(await Promise.all(files.map(async f=>[f,await hash(join(camoufoxRoot,f))])));
  r.distributionSearchPolicy=JSON.parse(await readFile(join(camoufoxRoot,'distribution/policies.json'),'utf8')).policies.SearchEngines;
  process.env.CAMOUFOX_INSTALL_DIR=camoufoxRoot;
  const {launchOptions}=await import(pathToFileURL(require.resolve('camoufox-js')).href);
  async function open(profile){
    // This binary selects 2828 despite a dynamic user preference. Never attach to another listener.
    await assertPortFree(2828);
    const opts=await launchOptions({headless:false,exclude_addons:['UBO'],env:{...env,MOZ_MARIONETTE:'1'},window:[1280,800]});
    const ctx=await firefox.launchPersistentContext(profile,{...opts,args:[...opts.args,'--marionette','--remote-allow-system-access'],timeout:30000});
    const close=async()=>{await ctx.close();owned.delete(close);};owned.add(close);
    try{
      const m=await connectMarionette(2828);
      const actual=await m.exec(`return Services.dirsvc.get('ProfD',Ci.nsIFile).path;`);
      assert.equal(actual.toLowerCase(),profile.toLowerCase(),'Only inspect the owned profile');
      return {ctx,m,close:async()=>{m.close();await close();}};
    }catch(e){await close();throw e;}
  }
  const inspect=async b=>b.m.asyncExec(`const done=arguments[arguments.length-1];(async()=>{const {SearchService:s}=ChromeUtils.importESModule('moz-src:///toolkit/components/search/SearchService.sys.mjs');const result={version:Services.appinfo.version,initialized:s.isInitialized,successfullyInitialized:s.hasSuccessfullyInitialized,policy:Services.policies.getActivePolicies().SearchEngines};try{await s.init();result.engines=(await s.getEngines()).map(e=>({name:e.name,id:e.id}));result.default=s.defaultEngine?.name;}catch(e){result.error=String(e);}return result;})().then(done,e=>done({error:String(e)}));`);
  const profile=join(data,'camoufox-native');let b=await open(profile);r.initial=await inspect(b);
  for(const p of providers){
    const attempt=await b.m.asyncExec(`const provider=arguments[0],done=arguments[arguments.length-1];(async()=>{const {SearchService:s}=ChromeUtils.importESModule('moz-src:///toolkit/components/search/SearchService.sys.mjs');const r={provider:provider.id,method:'native-search-service'};try{await s.init();const e=s.getEngineByName(provider.name);if(!e){r.error='No installed engine; initialization must succeed before registration';}else{await s.setDefault(e,s.CHANGE_REASON.USER);r.default=(await s.getDefault()).name;}}catch(e){r.error=String(e);}return r;})().then(done,e=>done({error:String(e)}));`,[p]);
    r.attempts.push(attempt);console.log(`CHECK Camoufox ${p.id}: ${attempt.error??attempt.default}`);
  }
  await b.close();b=await open(profile);r.restartReadback=await inspect(b);await b.close();
  b=await open(join(data,'camoufox-independent'));r.independentProfile=await inspect(b);await b.close();
  r.hashesUnchanged=(await Promise.all(files.map(async f=>(await hash(join(camoufoxRoot,f)))===r.hashes[f]))).every(Boolean);
  r.result=r.initial.error&&r.restartReadback.error&&r.independentProfile.error?'BLOCKED':'INCOMPLETE_REQUIRES_FOLLOWUP';await save();
}
app.whenReady().then(async()=>{try{
  for(const [name,probe] of [['cloakbrowser',probeChrome],['camoufox',probeFirefox]]){
    if(config.only&&config.only!==name)continue;
    try{await probe();}catch(e){report.harnessErrors.push({engine:name,error:redact(e.stack??String(e))});console.error(`HARNESS ERROR ${name}: ${e.message}`);}
    finally{for(const close of [...owned])await close().catch(e=>report.harnessErrors.push({cleanup:String(e)}));await save();}
  }
  report.result=report.harnessErrors.length?'HARNESS_ERROR':report.engines.every(e=>e.result==='PASS')?'PASS':'BLOCKED';report.finishedAt=new Date().toISOString();await save();
}finally{for(const close of [...owned])await close().catch(()=>{});app.exit(report.harnessErrors.length?1:0);}}).catch(e=>{console.error(e);app.exit(1);});
