import assert from "node:assert/strict";
import {app,safeStorage} from "electron";
import {createServer} from "node:http";
import {readFile,writeFile,mkdir} from "node:fs/promises";
import {join} from "node:path";
import {createHash} from "node:crypto";
import electronUpdater from "electron-updater";
import {ProfileManager} from "@multizen/profile-manager";
import {parseVlessUri} from "@multizen/types";
import {VlessRuntimeService} from "../../src/main/xray/VlessRuntimeService";
import {setAppXrayRuntime,applyAppProxy,appFetch,closeAppNetwork,withUpdaterNetwork,appNetworkSession,testAppProxy} from "../../src/main/AppNetwork";
import {ChromiumBootstrap} from "../../src/main/ChromiumBootstrap";
import {CamoufoxBootstrap} from "../../src/main/CamoufoxBootstrap";
import {proxyFixture} from "../../tests/fixtures/networkServers";
import {xrayAppPeer} from "./xray-app-peers.mjs";
const data=process.env.MULTIZEN_NETWORK_STORE_TEST_DATA!;app.setPath("userData",data);app.setPath("sessionData",data);
const clean:Array<{close():Promise<void>}>=[];let runtime:VlessRuntimeService;let profiles:ProfileManager;
async function main(){
 await app.whenReady();const root=process.cwd(),payload=Buffer.alloc(65536,"xray-download-fixture"),sha256=createHash("sha256").update(payload).digest("hex");
 const key=await readFile(join(root,"tests/fixtures/network-test-key.pem")),cert=await readFile(join(root,"tests/fixtures/network-test-cert.pem"));
 const releases:Array<()=>void>=[];const peers:any[]=[];const hits:string[]=[];
 for(const label of ["ONE","TWO"]){
  const server=createServer((req,res)=>{hits.push(label+req.url);if(req.url==="/slow"){res.writeHead(200,{"content-type":"application/octet-stream","x-content-type-options":"nosniff"});res.flushHeaders();res.write(label);releases.push(()=>res.end("_DONE"));}
   else if(req.url==="/failure"){res.writeHead(503,{"content-type":"text/plain"});res.end("fixture failed download");}
   else if(req.url==="/redirect"){res.writeHead(302,{location:"http://cdn.invalid/archive"});res.end();}
   else if(req.url==="/archive"){const start=Number(/^bytes=(\d+)-$/.exec(req.headers.range??"")?.[1]??0);res.writeHead(start?206:200,{"content-length":payload.length-start,...(start?{"content-range":`bytes ${start}-${payload.length-1}/${payload.length}`}:{})});res.end(payload.subarray(start));}
   else if(req.url?.includes("latest.yml"))res.end(`version: ${app.getVersion()}\nfiles:\n  - url: fixture.exe\n    sha512: fixture\n    size: 1\n`);else res.end(label);
  });await new Promise<void>(yes=>server.listen(0,"127.0.0.1",yes));const port=(server.address() as {port:number}).port;
  clean.push({close:async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}});
  const front=await proxyFixture("http",{route:t=>{return ["updates.invalid","cdn.invalid"].includes(t.host)?{host:"127.0.0.1",port}:null;}});clean.push(front);
  peers.push(await xrayAppPeer({root,frontPort:front.port,key,cert,managed:clean}));
 }
 profiles=new ProfileManager({dbPath:join(data,"profiles.db"),profilesRoot:join(data,"profiles"),proxySecrets:{encrypt:s=>safeStorage.encryptString(s),decrypt:b=>safeStorage.decryptString(b)}});
 runtime=new VlessRuntimeService(profiles,join(root,"resources/xray"),()=>{});setAppXrayRuntime(runtime);
 const instances=peers.map((p,i)=>profiles.xrayInstances.create("Shared "+i,profiles.proxies.vless.create(parseVlessUri(p.uri)).id));
 await Promise.all(instances.map(i=>runtime.enable(i.id)));console.log("ready instances");
 const bind=(id:string)=>applyAppProxy({appProxyMode:"xray",appProxyUrl:"",appXrayInstanceId:id});
 await bind(instances[0]!.id);console.log("bound first");
 console.log("starting slow fetch");const response=await appFetch("http://updates.invalid/slow",{signal:AbortSignal.timeout(10000)});console.log("received headers");const pending=response.text();
 assert.equal(runtime.states()[0]!.consumers.length,1);await assert.rejects(()=>runtime.disable(instances[0]!.id),/XRAY_IN_USE/);
 await bind(instances[1]!.id);assert.equal(await (await appFetch("http://updates.invalid/current")).text(),"TWO");
 console.log("second route checked");releases[0]!();assert.equal(await pending,"ONE_DONE");assert.equal(runtime.states()[0]!.consumers.length,0);
 console.log("first body done");const bootstrap=new ChromiumBootstrap({cacheDir:join(data,"engine")}) as any;const archive=join(data,"payload.partial");
 assert.equal(await bootstrap.download({version:"fixture",url:"http://updates.invalid/redirect",sha256},archive),sha256);
 await writeFile(archive,payload.subarray(0,4096));assert.equal(await bootstrap.downloadAttempt({version:"fixture",url:"http://cdn.invalid/archive",sha256},archive,true),sha256);assert.deepEqual(await readFile(archive),payload);
 const updater=electronUpdater.autoUpdater;updater.autoDownload=false;updater.autoInstallOnAppQuit=false;updater.forceDevUpdateConfig=true;updater.on("error",()=>{});updater.setFeedURL({provider:"generic",url:"http://updates.invalid/app"});
 const cancel=new AbortController();const abandoned=await appFetch("http://updates.invalid/slow",{signal:cancel.signal});assert.equal(runtime.states()[1]!.consumers.length,1);cancel.abort();await new Promise(r=>setTimeout(r,30));assert.equal(runtime.states()[1]!.consumers.length,0);await abandoned.body?.cancel().catch(()=>{});releases[1]!();
 const result=await withUpdaterNetwork(()=>updater.checkForUpdates());assert.equal(result?.updateInfo.version,app.getVersion());assert.ok(hits.some(s=>s.startsWith("TWO")&&s.includes("latest.yml")));
 appNetworkSession().webRequest.onBeforeRequest({urls:["https://api.github.com/repos/multizenteam/multizen-browser/releases/latest"]},(_d,cb)=>cb({redirectURL:"http://updates.invalid/probe"}));await testAppProxy();appNetworkSession().webRequest.onBeforeRequest(null);
 appNetworkSession().webRequest.onBeforeRequest({urls:["https://github.com/daijro/camoufox/releases/download/*"]},(_d,cb)=>cb({redirectURL:"http://updates.invalid/failure"}));
 await assert.rejects(()=>new CamoufoxBootstrap().ensure(),/HTTP 503/);assert.equal(hits.filter(h=>h==="TWO/failure").length,3);assert.equal(runtime.states()[1]!.consumers.length,0);appNetworkSession().webRequest.onBeforeRequest(null);
 const invalidOutput=join(data,"directory-not-file");await mkdir(invalidOutput);await assert.rejects(()=>bootstrap.downloadAttempt({version:"fixture",url:"http://updates.invalid/slow",sha256},invalidOutput,false));await new Promise(r=>setTimeout(r,30));assert.equal(runtime.states()[1]!.consumers.length,0);
 await runtime.disable(instances[1]!.id);await assert.rejects(()=>appFetch("http://updates.invalid/dead"),/XRAY_NOT_READY/);
 console.log(JSON.stringify({result:"PASS",checks:["real Electron streamed response holds original instance lease until body completion while new requests use another instance","active application task prevents stop; completion releases usage but keeps instance enabled","real Chromium downloader follows redirects, preserves SHA256 and byte ranges through VLESS","real electron-updater version check and fixed GitHub probe use VLESS","failed Camoufox HTTP downloads release every response-body lease","stopped selected instance fails closed"]}));
}
main().then(async()=>{await closeAppNetwork();await runtime.closeAll();profiles.close();for(const c of clean.reverse())await c.close();app.exit(0);}).catch(async e=>{console.error(e);await closeAppNetwork().catch(()=>{});await runtime?.closeAll();profiles?.close();for(const c of clean.reverse())await c.close();app.exit(1);});
