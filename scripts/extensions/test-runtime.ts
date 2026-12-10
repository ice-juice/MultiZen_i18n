import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve, join } from "node:path";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { chromium, firefox, type BrowserContext } from "playwright-core";
import { ProfileManager } from "@multizen/profile-manager";
import { ExtensionsService } from "../../apps/desktop/src/main/extensions/ExtensionsService";
import { ExtensionRuntime, withFirefoxObserverEnvironment, type PreparedExtensionLaunch } from "../../apps/desktop/src/main/extensions/ExtensionRuntime";
import type { Profile, ExtensionArtifactV2 } from "@multizen/types";
import { launchOptions } from "camoufox-js";

const out=process.env.MULTIZEN_EXTENSION_RUNTIME_REPORT!,source=process.env.MULTIZEN_EXTENSION_P0_ROOT??"E:/juiceProgram/指纹浏览器";
const chrome=process.env.MULTIZEN_EXTENSION_CHROME??join(source,"scripts/search-engine-p0/.runtime/ui-20261203T000053138Z-b09bd3a5/user-data/chromium/cloakbrowser/146.0.7680.177.5/chrome.exe");
const fox=process.env.MULTIZEN_EXTENSION_FIREFOX??join(source,"apps/desktop/release/network-acceptance/engines/camoufox/camoufox.exe");
const fixtures:{chromiumDirectory:string;xpiPath:string;mv3XpiPath?:string}=JSON.parse(process.env.MULTIZEN_EXTENSION_RUNTIME_FIXTURES!);
const req=createRequire(resolve("apps/desktop/package.json")),AdmZip=req("adm-zip");
const report:any={startedAt:new Date().toISOString(),checks:[],engines:{chrome,fox},scope:"Real engine tests of production extension service and runtime adapter, isolated profiles, synthetic state."};
const save=()=>writeFile(join(out,"report.json"),JSON.stringify(report,null,2));
const contexts=new Set<BrowserContext>(),launches=new Set<PreparedExtensionLaunch>(),running=new Set<string>();
const pm=new ProfileManager({dbPath:join(out,"profiles.sqlite"),profilesRoot:join(out,"p")});
const storeRoot=join(out,"store");
const service=new ExtensionsService({profileManager:pm,extensionStoreRoot:storeRoot,engineVersion:()=>"146.0.7680.177",getEngineVersion:engine=>engine==="camoufox"?"152.0.4":"146.0.7680.177",isRunning:id=>running.has(id)});
const runtime=new ExtensionRuntime({profileManager:pm,library:service,storeRoot,getDefaultEngine:()=>"cloakbrowser",verificationTimeoutMs:12000});
const env=Object.fromEntries(Object.entries(process.env).filter(([k,v])=>v!==undefined&&["path","systemroot","windir","systemdrive","userprofile","appdata","localappdata","temp","tmp","programfiles","pathext","lang"].includes(k.toLowerCase()))) as Record<string,string>;
const web=createServer((q,s)=>{s.writeHead(200,{"content-type":"text/html"});s.end('<html><body><p>Local runtime acceptance</p></body></html>')});await new Promise<void>(r=>web.listen(0,"127.0.0.1",r));const url=`http://127.0.0.1:${(web.address() as any).port}/`;
async function close(c:BrowserContext,p:PreparedExtensionLaunch){await c.close();contexts.delete(c);await p.close();launches.delete(p);running.delete(p.profileId);}
async function check(name:string,fn:()=>Promise<unknown>){if(process.env.MULTIZEN_EXTENSION_RUNTIME_FILTER&&!name.includes(process.env.MULTIZEN_EXTENSION_RUNTIME_FILTER))return;console.log(JSON.stringify({stage:"start",name}));const row:any={name};report.checks.push(row);try{row.evidence=await fn();row.result="PASS";}catch(e){row.result="FAIL";row.error=String((e as Error).stack??e);}finally{for(const c of contexts)await c.close().catch(()=>{});contexts.clear();for(const p of launches)await p.close();launches.clear();running.clear();}await save();console.log(JSON.stringify({stage:"check",name,result:row.result,error:row.error}));}
async function attach(profile:Profile,artifact:ExtensionArtifactV2){const draft=await service.prepareBindings([artifact.artifactId]);pm.replaceExtensions(profile.id,pm.getExtensionRevision(profile.id),draft.extensions);service.releaseDraft(draft.leaseId);return pm.get(profile.id)!;}
async function start(profileId:string){const profile=pm.get(profileId)!,engine=profile.engine??"cloakbrowser",dir=join(profile.dataDir,"engines",engine);await mkdir(dir,{recursive:true});const prepared=await runtime.prepare(profile,engine,dir);launches.add(prepared);let c:BrowserContext;
 if(engine==="cloakbrowser")c=await chromium.launchPersistentContext(dir,{executablePath:chrome,headless:true,env,viewport:null,args:["--no-first-run","--disable-background-networking","--disable-component-update","--load-extension="+prepared.chromiumDirectories.join(",")],ignoreDefaultArgs:["--disable-extensions","--enable-automation"],timeout:30000});
 else {const options=await launchOptions({executable_path:fox,ff_version:152,i_know_what_im_doing:true,headless:true,env,exclude_addons:["UBO"],os:"windows"});c=await firefox.launchPersistentContext(dir,{...options,env:withFirefoxObserverEnvironment(options.env??{},prepared.observerDirectory),firefoxUserPrefs:{...options.firefoxUserPrefs,...prepared.firefoxPreferences},timeout:30000});}
 contexts.add(c);running.add(profileId);let observer:any,session:any;
 if(prepared.chromiumObserverUrl){session=await c.browser()!.newBrowserCDPSession();observer=await session.send("Target.createTarget",{url:prepared.chromiumObserverUrl,hidden:true,background:true});}
 const status=await prepared.finish(c.browser()?.version());if(observer)await session.send("Target.closeTarget",{targetId:observer.targetId});console.log(JSON.stringify({stage:"runtime-status",profileId,engine,status}));
 return {c,prepared,status};}
async function marker(c:BrowserContext,token?:string){const p=await c.newPage();await p.goto(url+(token?"?set="+token:""));await p.locator(".extension-p0").first().waitFor({timeout:10000});const result=JSON.parse((await p.locator(".extension-p0").first().textContent())!);await p.close();assert.equal(result.error,undefined,JSON.stringify(result));return result;}
try{
 await service.initialize();
 const [artifact]=await service.importFile(fixtures.chromiumDirectory,{family:"chromium"});
 await check("chromium-native-inventory-isolation-disabled-and-reenable",async()=>{
  const a=await attach(pm.create({name:"Runtime A",engine:"cloakbrowser",startUrl:"about:blank"}),artifact!),b=await attach(pm.create({name:"Runtime B",engine:"cloakbrowser",startUrl:"about:blank"}),artifact!);
  let {c,prepared,status}=await start(a.id);assert.equal(status.state,"loaded");assert.equal((await marker(c,"state-A")).token,"state-A");
  service.setEnabled(a.id,a.extensions![0]!.id,false);assert.equal(runtime.status(a.id).state,"pending-restart");await close(c,prepared);
  ({c,prepared,status}=await start(a.id));assert.equal(status.items[0]!.state,"disabled");let page=await c.newPage();await page.goto(url);assert.equal(await page.locator(".extension-p0").count(),0);await close(c,prepared);
  service.setEnabled(a.id,a.extensions![0]!.id,true);({c,prepared,status}=await start(a.id));assert.equal(status.state,"loaded");assert.equal((await marker(c)).token,"state-A");await close(c,prepared);
  ({c,prepared,status}=await start(b.id));const empty=await marker(c);assert.equal(empty.token,null);assert.equal(empty.indexedDB,null);await close(c,prepared);return {status,empty};
 });
 await check("firefox-signed-inventory-restart-disable-restore",async()=>{
  const [signed]=await service.importFile(fixtures.xpiPath,{family:"firefox"});const a=await attach(pm.create({name:"Firefox runtime",engine:"camoufox",startUrl:"about:blank"}),signed!);const statuses=[];
  for(let i=0;i<2;i++){const {c,prepared,status}=await start(a.id);statuses.push(status);assert.equal(status.items[0]!.state,"loaded");await close(c,prepared);}
  service.setEnabled(a.id,a.extensions![0]!.id,false);let {c,prepared,status}=await start(a.id);assert.equal(status.items[0]!.state,"disabled");await close(c,prepared);
  service.setEnabled(a.id,a.extensions![0]!.id,true);({c,prepared,status}=await start(a.id));assert.equal(status.items[0]!.state,"loaded");await close(c,prepared);
  assert.equal(service.getArtifact(signed!.artifactId)!.signature,"verified");return {statuses,restored:status,signature:service.getArtifact(signed!.artifactId)!.signature};
 });
 await check("firefox-tampered-package-never-reports-loaded",async()=>{
  const zip=new AdmZip(fixtures.xpiPath);zip.updateFile("manifest.json",Buffer.from(zip.readAsText("manifest.json")+"\n "));const path=join(out,"tampered.xpi");await writeFile(path,zip.toBuffer());const [artifact]=await service.importFile(path,{family:"firefox"});const profile=await attach(pm.create({name:"Invalid signature",engine:"camoufox",startUrl:"about:blank"}),artifact!);const {c,prepared,status}=await start(profile.id);assert.notEqual(status.items[0]!.state,"loaded");await close(c,prepared);return status;
 });
 await check("firefox-signed-mv3-formal-install-restart",async()=>{
  const [signed]=await service.importFile(fixtures.mv3XpiPath!,{family:"firefox"});assert.equal(signed!.manifestVersion,3);
  const profile=await attach(pm.create({name:"Signed MV3",engine:"camoufox",startUrl:"about:blank"}),signed!);const statuses=[];
  for(let index=0;index<2;index++){const {c,prepared,status}=await start(profile.id);statuses.push(status);assert.equal(status.items[0]!.state,"loaded");await close(c,prepared);}
  assert.equal(service.getArtifact(signed!.artifactId)!.signature,"verified");return {statuses,artifact:service.getArtifact(signed!.artifactId)};
 });
}catch(e){report.fatalError=String((e as Error).stack??e);}
finally{for(const c of contexts)await c.close().catch(()=>{});for(const p of launches)await p.close();await service.drain();pm.close();await new Promise<void>(r=>web.close(()=>r()));report.result=report.fatalError||report.checks.some((r:any)=>r.result==="FAIL")?"FAIL":"PASS";report.finishedAt=new Date().toISOString();await save();if(report.result!=="PASS")process.exitCode=1;}
