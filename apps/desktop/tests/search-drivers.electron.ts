import { app } from "electron";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as tcpServer } from "node:net";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright-core";
import { defaultFingerprint } from "../../../packages/profile-manager/src/fingerprint";
import { profileSearchStatus, type BrowserEngine, type Profile, type SearchProviderId } from "@multizen/types";
import { ChromiumBrowserDriver, browserDataDirForEngine } from "../src/main/ChromiumBrowserDriver";
import { FirefoxBrowserDriver } from "../src/main/FirefoxBrowserDriver";
import { camoufoxConfigForProfile } from "../src/main/firefoxFingerprint";
import { EngineRouter } from "../src/main/engineRouter";
import { resolveAdoptedCamoufoxSearchCandidate } from "../src/main/search/camoufoxSearch";

const config=JSON.parse(readFileSync(process.env.MULTIZEN_SEARCH_DRIVER_CONFIG!,"utf8"));
app.setPath("userData",join(config.data,"electron"));app.setPath("sessionData",join(config.data,"session"));
const report:any={startedAt:new Date().toISOString(),checks:[],failures:[],observations:{},boundary:"Actual driver launch/configuration/session behavior. Does not claim native address-bar or external results-page acceptance."};
const check=(name:string,detail:unknown=true)=>{report.checks.push({name,detail});console.log(`PASS ${name}`);};
const profiles=new Map<string,Profile>();
const manager:any={get:(id:string)=>profiles.get(id),markOpened:()=>{}};
const bootstrap:any={get:()=>({ensure:async()=>({kind:"ready"}),resolveBinaryPath:()=>config.cloakBinary})};
let cd:ChromiumBrowserDriver,ff:FirefoxBrowserDriver,router:EngineRouter;
const fixture=createServer((req,res)=>{res.setHeader("Content-Type","text/html; charset=utf-8");res.end('<!doctype html><meta charset="utf-8"><title>Search driver fixture</title><label>Draft<input id="draft"></label><p>Local fixture</p>');});
async function make(engine:BrowserEngine,provider:SearchProviderId|undefined){
  const id=randomUUID(),dataDir=join(config.data,"profiles",id);await mkdir(dataDir,{recursive:true});
  const now=new Date().toISOString();const p:Profile={id,name:`Search integration ${engine}`,engine,tags:[],fingerprint:defaultFingerprint(id),dataDir,startUrl:"about:blank",createdAt:now,updatedAt:now,searchProvider:provider,searchProviderManaged:provider!==undefined};profiles.set(id,p);return p;
}
app.whenReady().then(async()=>{
  await new Promise<void>(r=>fixture.listen(0,"127.0.0.1",r));
  const base=`http://127.0.0.1:${(fixture.address() as any).port}/`;
  cd=new ChromiumBrowserDriver({profileManager:manager,engineRegistry:bootstrap,getDefaultEngine:()=>"cloakbrowser",extensionStoreRoot:join(config.data,"extensions")});
  const port=tcpServer();await new Promise<void>(r=>port.listen(0,"127.0.0.1",r));(cd as any).nextPort=(port.address() as any).port;await new Promise<void>(r=>port.close(()=>r()));
  router=new EngineRouter({profileManager:manager,engineRegistry:bootstrap,getDefaultEngine:()=>"cloakbrowser",chromiumDriver:cd});
  ff=new FirefoxBrowserDriver({profileManager:manager,browserDataDir:p=>browserDataDirForEngine(p.dataDir,"camoufox"),buildFingerprintConfig:camoufoxConfigForProfile,searchCandidatesDirectory:config.candidatesDirectory,
    onSearchStateChanged:(id,result)=>console.log(`STATE camoufox ${id}: ${JSON.stringify(result)}`)});
  for(const [engine,driver] of [["cloakbrowser",router],["camoufox",ff]] as const){
    if(config.only&&config.only!==engine)continue;
    const p=await make(engine,"google");
    try{
      for(const provider of ["google","bing","duckduckgo"] as const){
        console.log(`STAGE launch ${engine} ${provider}`);
        profiles.set(p.id,{...profiles.get(p.id)!,searchProvider:provider});
        const launch=await driver.launch(p.id);
        const result=driver.getSearchState(p.id);assert.equal(result?.state,"applied",JSON.stringify(result));assert.equal(result?.actualProvider,provider);
        assert.ok(driver.isRunning(p.id));check(`${engine}: actual driver applies ${provider}`,result);
        if(engine==="cloakbrowser"){
          const attached=await chromium.connectOverCDP(launch.cdpEndpoint,{noDefaults:true} as any);
          try{assert.ok(attached.contexts()[0].pages().every(pg=>!pg.url().startsWith("chrome://settings")));}finally{await attached.close();}
        }
        await driver.close(p.id);
      }
      await driver.launch(p.id);await driver.navigate(p.id,base);
      await driver.evaluateJs(p.id,"localStorage.setItem('search-persist','kept');document.cookie='searchSession=kept; SameSite=Lax';document.cookie='searchPersistent=kept; Max-Age=3600; SameSite=Lax';document.querySelector('#draft').value='preserve';true");
      const before=driver.getSearchState(p.id);
      profiles.set(p.id,{...profiles.get(p.id)!,searchProvider:"google"});
      assert.deepEqual(driver.getSearchState(p.id),before);
      assert.equal(profileSearchStatus(profiles.get(p.id)!,true,driver.getSearchState(p.id)).appliesOnNextLaunch,true);
      const liveState:any=await driver.evaluateJs(p.id,"JSON.stringify({cookie:document.cookie,draft:document.querySelector('#draft').value})");
      const liveValues=JSON.parse(liveState?.result?.value??liveState?.value??liveState);
      assert.match(liveValues.cookie,/searchSession=kept/);assert.equal(liveValues.draft,"preserve");
      check(`${engine}: saving a different provider preserves live session cookie and draft`);
      await driver.close(p.id);await driver.launch(p.id);
      assert.equal(driver.getSearchState(p.id)?.actualProvider,"google");
      await driver.navigate(p.id,base);
      const state:any=await driver.evaluateJs(p.id,"JSON.stringify({storage:localStorage.getItem('search-persist'),cookie:document.cookie})");
      const values=JSON.parse(state?.result?.value??state?.value??state);
      assert.equal(values.storage,"kept");assert.match(values.cookie,/searchPersistent=kept/);
      check(`${engine}: reconfiguration preserves local storage and persistent cookie`);
      await driver.close(p.id);
      profiles.set(p.id,{...profiles.get(p.id)!,searchProvider:undefined,searchProviderManaged:false});
      await driver.launch(p.id);assert.equal(driver.getSearchState(p.id)?.state,"unmanaged");
      check(`${engine}: cancelling management starts without reapplying requested provider`,driver.getSearchState(p.id));
      await driver.close(p.id);
      if(engine==="camoufox"&&config.candidatesDirectory){
        let ensureCalls=0;
        const fixedBootstrap:any={get:()=>({
          ensure:async()=>{ensureCalls++;throw new Error("ORIGINAL_BOOTSTRAP_UNAVAILABLE");},
          resolveBinaryPath:()=>{throw new Error("ORIGINAL_BINARY_UNAVAILABLE");},
          getSearchCandidateRoot:()=>config.candidatesDirectory,
          resolveAdoptedSearchCandidate:(directory:string)=>resolveAdoptedCamoufoxSearchCandidate(directory,config.candidatesDirectory,{allowMissing:true}),
        })};
        const fixedRouter=new EngineRouter({profileManager:manager,engineRegistry:fixedBootstrap,getDefaultEngine:()=>"camoufox",chromiumDriver:cd});
        try {
          await fixedRouter.launch(p.id);assert.equal(ensureCalls,0);assert.equal(fixedRouter.getSearchState(p.id)?.state,"unmanaged");
          assert.equal(fixedRouter.getSearchState(p.id)?.actualProvider,"google");
          check("camoufox: production router reuses adopted candidate without upstream bootstrap",fixedRouter.getSearchState(p.id));
        }finally{await fixedRouter.closeAll();}
      }
      const old=await make(engine,undefined);profiles.set(old.id,{...old,searchProvider:"legacy-reserved"});
      await driver.launch(old.id);assert.equal(driver.getSearchState(old.id)?.state,"unmanaged");await driver.close(old.id);
      if(engine==="camoufox"){
        const entries=await import("node:fs/promises").then(fs=>fs.readdir(browserDataDirForEngine(old.dataDir,"camoufox")));
        assert.ok(!entries.some(name=>name.includes("multizen-search")));
      }
      check(`${engine}: never-managed legacy profile remains unmanaged`);
    }catch(e:any){report.failures.push({engine,error:String(e?.stack??e)});console.error(`FAIL ${engine}: ${String(e?.stack??e)}`);}
    finally{await driver.closeAll().catch((e:any)=>report.failures.push({engine,cleanup:String(e)}));}
  }
}).catch(e=>report.failures.push({error:String(e?.stack??e)})).finally(async()=>{
  await Promise.allSettled([cd?.closeAll(),ff?.closeAll()]);
  await new Promise<void>(r=>fixture.close(()=>r()));
  report.finishedAt=new Date().toISOString();report.result=report.failures.length?"FAIL":"PASS";
  await writeFile(join(config.data,"report.json"),JSON.stringify(report,null,2));app.exit(report.failures.length?1:0);
});
