import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createSocket } from 'node:dgram';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { request } from 'node:https';
import { fontProbe, rtcProbe, dataChannelProbe } from './probes.mjs';

const root=process.cwd(), require=createRequire(join(root,'apps/desktop/package.json'));
const arg=(key,fallback)=>{const i=process.argv.indexOf(key);return i>=0?process.argv[i+1]:fallback};
const engine=arg('--engine','chromium'), executable=resolve(arg('--executable'));
const out=resolve(arg('--out','.xiaojiu/font-webrtc-preflight'));
const modeNames=arg('--modes',engine==='chromium'?'baseline,masked-open,native-real,disable-flag':'baseline,custom-fonts,masked-open,masked-proxy-only,native-real').split(',');
const proxyUrl=arg('--proxy','socks5://127.0.0.1:10808');
const withPing=process.argv.includes('--ping0');
const mainWorld=process.argv.includes('--main-world');
const rtcOnly=process.argv.includes('--rtc-only');
await mkdir(out,{recursive:true});
const {chromium,firefox}=require('playwright-core');
const {SocksProxyAgent}=require('socks-proxy-agent');
await require('esbuild').build({entryPoints:[join(root,'apps/desktop/src/main/socks5Bridge.ts')],outfile:join(out,'bridge.cjs'),bundle:true,platform:'node',format:'cjs',logLevel:'silent',alias:{'@multizen/types':join(root,'packages/types/src/index.ts')}});
const {startRouteBridge}=require(join(out,'bridge.cjs'));
const upstream=new URL(proxyUrl);
const bridge=await startRouteBridge([{type:'socks5',host:upstream.hostname,port:Number(upstream.port)}]);
function getJson(url,proxy){return new Promise((ok,no)=>{const agent=proxy?new SocksProxyAgent(proxy):undefined;const r=request(url,{agent,timeout:12000,headers:{accept:'application/json','user-agent':'MultiZen-font-webrtc-preflight'}},s=>{let body='';s.on('data',b=>body+=b);s.on('end',()=>{agent?.destroy();try{if(s.statusCode!==200)throw Error('HTTP '+s.statusCode);ok(JSON.parse(body))}catch(e){no(e)}})});r.on('timeout',()=>r.destroy(Error('timeout')));r.on('error',e=>{agent?.destroy();no(e)});r.end()})}
const geoResults=[];
for(const url of ['https://ipwho.is/','https://ipapi.co/json/','https://get.geojs.io/v1/ip/geo.json']){try{const g=await getJson(url,bridge.url);geoResults.push({url,result:g});if(g.ip){break}}catch(e){geoResults.push({url,error:String(e)})}}
const geo=geoResults.find(r=>r.result?.ip)?.result;
if(!geo?.ip){await writeFile(join(out,engine+'-geo-failed.json'),JSON.stringify(geoResults,null,2));await bridge.close();throw Error('Proxy egress probe failed')}
const egress=geo.ip, timezone=typeof geo.timezone==='object'?geo.timezone?.id:geo.timezone;
console.log(JSON.stringify({stage:'proxy-ready',engine,ip:egress,country:geo.country_code,timezone}));
const pngs=[];
// Script tags run the probe as ordinary page JavaScript. This avoids Firefox
// privileged Xray wrappers (unrelated to the project's Xray proxy) around RTCStatsReport iterators.
let probeNumber=0;
async function probe(page,fn,args){
 if(!mainWorld)return page.evaluate(fn,args);
 const id='multizen-probe-'+(++probeNumber);
 await page.addScriptTag({content:`(async()=>{let value;try{value=await (${fn.toString()})(${JSON.stringify(args)??'undefined'});}catch(e){value={probeError:String(e)}}const pre=document.createElement('pre');pre.id=${JSON.stringify(id)};pre.textContent=JSON.stringify(value);pre.hidden=true;document.body.append(pre)})();`});
 await page.locator('#'+id).waitFor({state:'attached',timeout:30000});
 const result=JSON.parse(await page.locator('#'+id).textContent());await page.locator('#'+id).evaluate(e=>e.remove());return result;
}
const web=createServer((q,s)=>{s.writeHead(200,{'content-type':'text/html;charset=utf-8'});s.end('<!doctype html><meta charset="utf-8"><title>MultiZen isolated preflight</title><body><p>Font and WebRTC controlled probe</p><p style="font:24px sans-serif">中文网页显示测试 / English 123</p>'+(q.url==='/'?'<iframe src="/frame"></iframe>':'')+'</body>')});
await new Promise(r=>web.listen(0,'127.0.0.1',r));
const localUrl=`http://127.0.0.1:${web.address().port}/`;
const udp=createSocket('udp4'),packets=[];
udp.on('message',(msg,remote)=>{if(msg.length<20||msg.readUInt32BE(4)!==0x2112a442)return;packets.push({at:new Date().toISOString(),remoteAddress:remote.address,remotePort:remote.port,bytes:msg.length});const response=Buffer.alloc(32);response.writeUInt16BE(0x0101,0);response.writeUInt16BE(12,2);response.writeUInt32BE(0x2112a442,4);msg.copy(response,8,8,20);response.writeUInt16BE(0x0020,20);response.writeUInt16BE(8,22);response[25]=1;response.writeUInt16BE(remote.port^0x2112,26);const address=[198,51,100,42],cookie=[0x21,0x12,0xa4,0x42];address.forEach((v,i)=>response[28+i]=v^cookie[i]);udp.send(response,remote.port,remote.address)});
const stunHost=arg('--stun-host','127.0.0.1');
await new Promise(r=>udp.bind(0,stunHost==='127.0.0.1'?'127.0.0.1':'0.0.0.0',r));
const localStun=`stun:${stunHost}:${udp.address().port}`;
const fonts=(await import(pathToFileURL(require.resolve('camoufox-js').replace(/index\.js$/,'mappings/fonts.config.js')).href)).default.win;
const controlledFonts=['Arial','Arial Black','Calibri','Cambria','Consolas','Courier New','Georgia','Segoe UI','Tahoma','Times New Roman','Trebuchet MS','Verdana'];
const report={startedAt:new Date().toISOString(),engine,mainWorld,executable,executableSha256:createHash('sha256').update(await readFile(executable)).digest('hex'),proxy:proxyUrl,geoResults,controlledStun:localStun,localStunResponse:'198.51.100.42 (controlled documentation address)',sourceHashes:{},modes:[]};
for(const file of ['apps/desktop/src/main/ChromiumBrowserDriver.ts','apps/desktop/src/main/FirefoxBrowserDriver.ts','apps/desktop/src/main/firefoxFingerprint.ts','apps/desktop/src/main/socks5Bridge.ts','scripts/font-webrtc-preflight/probes.mjs','scripts/font-webrtc-preflight/run.mjs'])report.sourceHashes[file]=createHash('sha256').update(await readFile(join(root,file))).digest('hex');
const save=()=>writeFile(join(out,engine+'-report.json'),JSON.stringify(report,null,2)+'\n');
let context;
try {
 for(const mode of modeNames){
  const item={mode,startedAt:new Date().toISOString()};report.modes.push(item);await save();console.log(JSON.stringify({stage:'launch',engine,mode}));
  try{
   const profileDir=join(out,'profiles',engine+'-'+mode+'-'+Date.now());await mkdir(profileDir,{recursive:true});
   if(engine==='chromium'){
    const args=['--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-component-update','--disable-quic',`--proxy-server=${bridge.url}`,'--proxy-bypass-list=127.0.0.1;localhost','--lang=en-US','--accept-lang=en-US,en',`--fingerprint=471105`,'--fingerprint-platform=windows',`--fingerprint-timezone=${timezone||'America/New_York'}`,'--fingerprint-screen-width=1920','--fingerprint-screen-height=1080'];
    if(['baseline','masked-open','disable-flag'].includes(mode))args.push(`--fingerprint-webrtc-ip=${egress}`);
    if(['baseline','disable-flag'].includes(mode))args.push('--force-webrtc-ip-handling-policy=disable_non_proxied_udp','--enforce-webrtc-ip-permission-check');
    if(mode==='disable-flag')args.push('--disable-webrtc');
    if(mode==='font-directory')args.push('--fingerprint-fonts-dir='+resolve(arg('--fonts-dir')));
    if(mode==='no-fingerprint-control'){for(let i=args.length-1;i>=0;i--)if(args[i].startsWith('--fingerprint'))args.splice(i,1)}
    item.args=args;
    context=await chromium.launchPersistentContext(profileDir,{executablePath:executable,headless:false,args,ignoreDefaultArgs:['--enable-automation'],viewport:null,timeout:45000});
   }else{
    // Read the installed launcher mapping; equivalent raw config keeps this probe independent of unrelated native SQLite ABI.
    const config={'navigator.userAgent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:152.0) Gecko/20100101 Firefox/152.0','navigator.platform':'Win32','navigator.oscpu':'Windows NT 10.0; Win64; x64','navigator.language':'en-US','navigator.languages':['en-US','en'],'headers.Accept-Language':'en-US,en;q=0.9','locale:language':'en','locale:region':'US',timezone:timezone||'America/New_York',fonts:mode==='custom-fonts'?controlledFonts:fonts,'fonts:spacing_seed':471105};
    if(mode.startsWith('masked'))Object.assign(config,mode==='masked-minimal'?{'webrtc:ipv4':egress}:{'webrtc:ipv4':egress,'webrtc:localipv4':'192.168.50.10','webrtc:ipv6':'','webrtc:localipv6':''});
    const prefs={'network.proxy.socks_remote_dns':true,'network.proxy.no_proxies_on':'127.0.0.1,localhost','network.proxy.allow_hijacking_localhost':false,'network.trr.mode':5,'network.http.http3.enable':false,'media.peerconnection.enabled':!['baseline','custom-fonts'].includes(mode),'browser.shell.checkDefaultBrowser':false,'browser.sessionstore.resume_from_crash':false};
    if(mode==='custom-fonts')prefs['gfx.bundled-fonts.activate']=0;
    if(mode==='masked-proxy-only')Object.assign(prefs,{'media.peerconnection.ice.proxy_only':true,'media.peerconnection.ice.no_host':true});
    if(mode==='real-unrestricted')Object.assign(prefs,{'media.peerconnection.ice.proxy_only_if_behind_proxy':false,'media.peerconnection.ice.proxy_only_if_pbmode':false,'media.peerconnection.ice.proxy_only':false});
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>['path','systemroot','windir','systemdrive','userprofile','appdata','localappdata','temp','tmp','programfiles','pathext','lang'].includes(k.toLowerCase())));
    const str=JSON.stringify(config);for(let i=0;i<str.length;i+=2047)env[`CAMOU_CONFIG_${Math.floor(i/2047)+1}`]=str.slice(i,i+2047);
    item.camouConfig=config;item.firefoxUserPrefs=prefs;
    context=await firefox.launchPersistentContext(profileDir,{executablePath:executable,headless:false,proxy:{server:bridge.url,bypass:'127.0.0.1,localhost'},env,firefoxUserPrefs:prefs,viewport:null,timeout:45000});
   }
   const page=context.pages()[0]??await context.newPage();page.setDefaultTimeout(15000);
   await page.goto(localUrl,{waitUntil:'load',timeout:20000});
   if(!rtcOnly){item.fonts=await probe(page,fontProbe);const frame=page.frames().find(f=>f!==page.mainFrame());if(frame)item.iframeFonts=await probe(frame,fontProbe);await page.screenshot({path:join(out,engine+'-'+mode+'-render.png')});}
   const before=packets.length;item.rtcControlled=await probe(page,rtcProbe,{iceServers:[{urls:localStun}],timeout:5000});item.controlledStunPackets=packets.slice(before);
   item.rtcPublic=await probe(page,rtcProbe,{iceServers:[{urls:['stun:stun.l.google.com:19302','stun:stun.cloudflare.com:3478']}],timeout:9500});
   item.dataChannel=await probe(page,dataChannelProbe);
   console.log(JSON.stringify({stage:'local-probes-done',engine,mode,fonts:item.fonts?.entries.filter(e=>e.present).map(e=>e.name),rtcAvailable:item.rtcPublic.available,candidateAddresses:[...new Set(item.rtcPublic.candidates.map(c=>c.address))],stats:item.rtcPublic.stats,controlledPacketCount:item.controlledStunPackets.length,dataChannel:item.dataChannel}));
   if(withPing){
    item.ping0={scripts:[],errors:[]};
    page.on('pageerror',e=>item.ping0.errors.push(String(e)));
    const scriptSaves=[];
    page.on('response',r=>{if(r.request().resourceType()==='script'&&new URL(r.url()).hostname.endsWith('ping0.cc')){const index=item.ping0.scripts.length;const name=engine+'-'+mode+'-ping-script-'+index+'.js';item.ping0.scripts.push({url:r.url(),file:name});scriptSaves.push(r.body().then(b=>writeFile(join(out,name),b)).catch(e=>item.ping0.errors.push(String(e))))}});
    try{await page.goto('https://ping0.cc/env',{waitUntil:'domcontentloaded',timeout:45000});await page.waitForTimeout(18000);item.ping0.text=await page.locator('body').innerText();item.ping0.html=engine+'-'+mode+'-ping.html';await writeFile(join(out,item.ping0.html),await page.content());await page.screenshot({path:join(out,engine+'-'+mode+'-ping.png'),fullPage:true,timeout:15000});await Promise.allSettled(scriptSaves);const packetStart=packets.length;item.ping0.rtcControlled=await probe(page,rtcProbe,{iceServers:[{urls:localStun}],timeout:5000});item.ping0.controlledStunPackets=packets.slice(packetStart);}catch(e){item.ping0.error=String(e)}
   }
  }catch(e){item.error=String(e);console.log(JSON.stringify({stage:'mode-failed',engine,mode,error:String(e)}))}
  finally{await context?.close().catch(()=>{});context=null;item.finishedAt=new Date().toISOString();await save();console.log(JSON.stringify({stage:'mode-complete',engine,mode}))}
 }
}finally{await context?.close().catch(()=>{});await bridge.close();udp.close();await new Promise(r=>web.close(r));report.finishedAt=new Date().toISOString();await save()}
console.log(JSON.stringify({stage:'complete',engine,report:join(out,engine+'-report.json')}));
