/** Owned loopback-only Xray peers. Never uses a public node or OS certificate store. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID, createHash } from 'node:crypto';
import { createServer, connect } from 'node:net';
import { createSecureServer } from 'node:http2';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const exe = resolve(root, 'resources/xray/xray.exe');
const manifest = JSON.parse(await readFile(resolve(root, 'resources/xray/manifest.json'), 'utf8'));
assert.equal(createHash('sha256').update(await readFile(exe)).digest('hex'), manifest.executableSha256);
const dir = resolve(root, 'release/xray-tests', randomUUID()); await mkdir(dir, { recursive: true });
const source = resolve(root, 'tests/fixtures/networkServers.ts');
await build({ entryPoints: [source], bundle: true, platform: 'node', format: 'esm', outfile: resolve(dir, 'peers.mjs'), define: { 'import.meta.url': JSON.stringify(pathToFileURL(source).href) } });
const { proxyFixture } = await import(pathToFileURL(resolve(dir, 'peers.mjs')).href);
await build({ entryPoints: [resolve(root, 'src/main/network/openTunnel.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: resolve(dir, 'tunnel.cjs') });
const { openTunnel } = await import(pathToFileURL(resolve(dir, 'tunnel.cjs')).href);
await build({entryPoints:[resolve(root,'src/main/xray/VlessRuntimeService.ts')],bundle:true,platform:'node',format:'cjs',outfile:resolve(dir,'runtime.cjs')});
const {VlessRuntimeService}=await import(pathToFileURL(resolve(dir,'runtime.cjs')).href);
const cleanup = []; const checks = []; const records = [];
const key = await readFile(resolve(root, 'tests/fixtures/network-test-key.pem'), 'utf8');
const cert = await readFile(resolve(root, 'tests/fixtures/network-test-cert.pem'), 'utf8');
const certificate = { certificate: cert.trim().split(/\r?\n/), key: key.trim().split(/\r?\n/) };
const keys = generateKeyPairSync('x25519');
const privateKey = keys.privateKey.export({ format: 'jwk' }).d;
const publicKey = keys.publicKey.export({ format: 'jwk' }).x;
const uuid = randomUUID();
let managedNode;
async function listen(server) {
  const sockets = new Set(); server.on('connection', s => { sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s)); });
  await new Promise((yes,no) => { server.once('error', no); server.listen(0,'127.0.0.1',yes); });
  cleanup.push(async () => { for(const s of sockets)s.destroy(); await new Promise(yes=>server.close(yes)); });
  return server.address().port;
}
async function port() { const s=createServer();await new Promise(yes=>s.listen(0,'127.0.0.1',yes));const p=s.address().port;await new Promise(yes=>s.close(yes));return p; }
async function start(config) {
  const p=spawn(exe,['run','-format=json','-c','stdin:'],{stdio:['pipe','pipe','pipe'],windowsHide:true,env:{SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP}});
  const record={pid:p.pid,exited:false,output:''}; records.push(record);
  p.stdout.on('data',b=>record.output=(record.output+b).slice(-8000));p.stderr.on('data',b=>record.output=(record.output+b).slice(-8000));
  const exited=new Promise(yes=>p.once('exit',()=>{record.exited=true;yes();}));
  cleanup.push(async()=>{if(!record.exited){p.kill();await exited;}});
  p.stdin.on('error',()=>{});p.stdin.end(JSON.stringify(config));
  const end=Date.now()+7000;const inlet=config.inbounds[0].port;
  while(Date.now()<end){if(record.exited)throw Error('Xray start failed: '+record.output.replaceAll(uuid,'[uuid]').replaceAll(privateKey,'[private]'));
    const ready=await new Promise(yes=>{const s=connect(inlet,'127.0.0.1');s.once('connect',()=>{s.destroy();yes(true);});s.once('error',()=>yes(false));});
    if(ready)return {port:inlet,process:p};await new Promise(yes=>setTimeout(yes,30));}
  throw Error('Xray startup timeout');
}
async function exchange(hops, target) {
  const s=await openTunnel(hops,target,{timeoutMs:5000});
  return new Promise((yes,no)=>{const timer=setTimeout(()=>{s.destroy();no(Error('echo timeout'));},5000);s.once('error',e=>{clearTimeout(timer);no(e);});s.once('data',b=>{clearTimeout(timer);s.destroy();yes(b.toString());});s.resume();s.write('xray-fixture');});
}
function stream(mode, server, port, flow='') {
  const network=mode==='ws'?'ws':'raw';
  if(mode==='reality')return {network,security:'reality',realitySettings:server?{target:`127.0.0.1:${port}`,serverNames:['localhost'],privateKey,shortIds:['abcd','']}:{serverName:'localhost',fingerprint:'chrome',password:publicKey,shortId:'abcd'}};
  return {network,security:'tls',tlsSettings:server?{certificates:[certificate],alpn:mode==='ws'?['http/1.1']:['h2','http/1.1']}:{serverName:'localhost',fingerprint:'chrome',alpn:mode==='ws'?['http/1.1']:['h2','http/1.1'],certificates:[{certificate:certificate.certificate,usage:'verify'}]},...(mode==='ws'?{wsSettings:{host:'localhost',path:'/vless'}}:{})};
}
try {
  const targetPort=await listen(createServer(s=>s.pipe(s)));
  const cover=createSecureServer({key,cert,minVersion:'TLSv1.3',allowHTTP1:true});
  cover.on('request',(_q,r)=>r.end('cover')); cover.on('error',()=>{});
  const coverPort=await listen(cover);
  for(const variant of ['tls','reality','ws','tls-vision','reality-vision']){
    const mode=variant.split('-')[0],flow=variant.endsWith('-vision')?'xtls-rprx-vision':'';
    const serverPort=await port();
    const server=await start({log:{loglevel:'debug',access:'none'},inbounds:[{listen:'127.0.0.1',port:serverPort,protocol:'vless',settings:{clients:[{id:uuid,flow}],decryption:'none'},streamSettings:stream(mode,true,coverPort)}],outbounds:[{protocol:'freedom',settings:{domainStrategy:'UseIP',finalRules:[{action:'allow',ip:['127.0.0.0/8']}]}}],dns:{servers:['localhost'],hosts:{'target.invalid':'127.0.0.1','exit.invalid':'127.0.0.1'}}});
    const clientPort=await port();
    const config={log:{loglevel:'debug',access:'none'},inbounds:[{listen:'127.0.0.1',port:clientPort,protocol:'socks',settings:{auth:'noauth',udp:false}}],outbounds:[{protocol:'vless',settings:{vnext:[{address:'127.0.0.1',port:server.port,users:[{id:uuid,encryption:'none',flow}]}]},streamSettings:stream(mode,false)}]};
    const client=await start(config);const a={type:'socks5',host:'127.0.0.1',port:client.port};
    if(variant==='reality')managedNode={id:'node',revision:1,type:'vless',name:'Fixture node',host:'127.0.0.1',port:server.port,uuid,vless:{version:1,transport:'tcp',security:'reality',serverName:'localhost',fingerprint:'chrome',alpn:[],flow:'',publicKey,shortId:'abcd'},createdAt:'',updatedAt:''};
    assert.equal(await exchange([a],{host:'target.invalid',port:targetPort}),'xray-fixture');
    checks.push(`${variant}: real VLESS handshake and remote hostname forwarding`);
    for(const bType of ['http','socks5'])for(const auth of [false,true]){
      const b=await proxyFixture(bType,{auth:auth?{username:'fixture',password:'fixture-pass'}:undefined,route:t=>t.host==='target.invalid'?{host:'127.0.0.1',port:targetPort}:null});cleanup.push(()=>b.close());
      assert.equal(await exchange([a,{type:bType,host:'exit.invalid',port:b.port,...(auth?{username:'fixture',password:'fixture-pass'}:{})}],{host:'target.invalid',port:targetPort}),'xray-fixture');
      assert.ok(b.attempts.some(t=>t.host==='target.invalid'));checks.push(`${mode} -> ${bType}, auth=${auth}`);
    }
    const invalid=structuredClone(config);invalid.inbounds[0].port=await port();invalid.outbounds[0].settings.vnext[0].users[0].id=randomUUID();
    const bad=await start(invalid);await assert.rejects(()=>exchange([{...a,port:bad.port}],{host:'127.0.0.1',port:targetPort}));checks.push(`${mode}: wrong UUID refused`);
    if(!flow){for(const change of mode==='reality'?['password','shortId','serverName']:['certificate','serverName']){
      const broken=structuredClone(config);broken.inbounds[0].port=await port();const security=broken.outbounds[0].streamSettings;
      if(mode==='reality')security.realitySettings[change]=change==='password'?generateKeyPairSync('x25519').publicKey.export({format:'jwk'}).x:change==='shortId'?'1234':'wrong.invalid';
      else if(change==='certificate')delete security.tlsSettings.certificates;else security.tlsSettings.serverName='wrong.invalid';
      const invalidPeer=await start(broken);await assert.rejects(()=>exchange([{...a,port:invalidPeer.port}],{host:'127.0.0.1',port:targetPort}));checks.push(`${mode}: invalid ${change} refused`);
    }}
    console.log('PASS '+mode+' handshake, chain matrix, invalid credential');
  }
  const definitions=new Map(['i1','i2','i3'].map(id=>[id,{id,name:id,proxyId:'node',revision:1,enabled:false}]));
  const profiles={proxies:{vless:{checkEncryption:()=>{},get:()=>managedNode,resolve:()=>structuredClone(managedNode)}},xrayInstances:{list:()=>[...definitions.values()],get:id=>definitions.get(id),setEnabled:(id,enabled)=>{definitions.get(id).enabled=enabled;}}};
  const runtime=new VlessRuntimeService(profiles,resolve(root,'resources/xray'),()=>{});cleanup.push(()=>runtime.closeAll());
  await runtime.preflight();await Promise.all([runtime.enable('i1'),runtime.enable('i1'),runtime.enable('i2'),runtime.enable('i3')]);
  assert.equal(new Set(runtime.states().map(s=>s.port)).size,3);
  const consumers=[];for(let i=0;i<6;i++)consumers.push(runtime.acquire('i'+(i%3+1),{id:'p'+i,name:'p'+i,kind:'environment'}));
  assert.equal(runtime.states().reduce((n,s)=>n+s.consumers.length,0),6);
  for(const lease of consumers)assert.equal(await exchange([lease.endpoint],{host:'target.invalid',port:targetPort}),'xray-fixture');
  await assert.rejects(()=>runtime.disable('i1'),/XRAY_IN_USE/);await assert.rejects(()=>runtime.restart('i1'),/XRAY_IN_USE/);
  const original=runtime.inspect('i1');managedNode.revision=2;
  assert.equal(runtime.states().find(s=>s.id==='i1').pending,true);
  assert.equal(runtime.inspect('i1').node.revision,1);
  consumers.forEach(l=>l.release());assert.equal(runtime.states().filter(s=>s.status==='ready').length,3);
  await runtime.restart('i1');assert.notEqual(runtime.inspect('i1').generation,original.generation);assert.equal(runtime.inspect('i1').node.revision,2);
  const lease=runtime.acquire('i2',{id:'crash',name:'crash',kind:'test'});const crashed=runtime.states().find(s=>s.id==='i2');process.kill(crashed.pid);
  const end=Date.now()+6000;while(!lease.signal.aborted&&Date.now()<end)await new Promise(r=>setTimeout(r,30));
  assert.equal(lease.signal.aborted,true);assert.throws(()=>lease.assert(),/XRAY_GENERATION_EXPIRED/);lease.release();
  assert.equal(await exchange([runtime.inspect('i3').endpoint],{host:'target.invalid',port:targetPort}),'xray-fixture');
  checks.push('Windows Job Object host, port ownership, three shared instances with six consumers, protected stop, zero-ref retention, immutable revisions, generation invalidation and isolated crash');
  console.log('PASS managed runtime shared lifecycle and crash isolation');
  const blockedPort=await listen(createServer(s=>s.end()));definitions.set('blocked',{id:'blocked',name:'blocked',proxyId:'node',revision:1,enabled:false});
  const originalAllocate=runtime.allocate.bind(runtime);let allocations=0;
  runtime.allocate=async()=>{allocations++;return blockedPort;};
  await assert.rejects(()=>runtime.enable('blocked'),/XRAY_START_FAILED/);assert.equal(allocations,6); // self-check + five bounded start attempts
  runtime.allocate=originalAllocate;
  assert.equal(await exchange([runtime.inspect('i3').endpoint],{host:'target.invalid',port:targetPort}),'xray-fixture');
  checks.push('foreign-port race retries at most five times without touching foreign listener or healthy instances');
  await writeFile(resolve(dir,'report.json'),JSON.stringify({result:'PASS',version:manifest.version,checks},null,2));
  console.log(JSON.stringify({result:'PASS',checks}));
} catch(error) { console.error(records.map(r=>r.output.replaceAll(uuid,'[uuid]').replaceAll(privateKey,'[private]')).join('\n'));throw error; }
finally {for(const close of cleanup.reverse())await close();}
