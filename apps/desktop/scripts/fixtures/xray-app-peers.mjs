import {spawn} from 'node:child_process';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {createServer,connect} from 'node:net';
import {createSecureServer} from 'node:http2';
import {resolve} from 'node:path';
export async function xrayAppPeer({root,frontPort,key,cert,managed}) {
 const cover=createSecureServer({key,cert,minVersion:'TLSv1.3',allowHTTP1:true});cover.on('request',(_q,r)=>r.end('cover'));
 const sockets=new Set();cover.on('connection',s=>{sockets.add(s);s.on('error',()=>{});s.on('close',()=>sockets.delete(s));});
 await new Promise(r=>cover.listen(0,'127.0.0.1',r));
 const probe=createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));const port=probe.address().port;await new Promise(r=>probe.close(r));
 const keys=generateKeyPairSync('x25519'),uuid=randomUUID(),pk=keys.publicKey.export({format:'jwk'}).x;
 const config={log:{loglevel:'none',access:'none',error:'none'},inbounds:[{listen:'127.0.0.1',port,protocol:'vless',settings:{clients:[{id:uuid}],decryption:'none'},streamSettings:{network:'raw',security:'reality',realitySettings:{target:`127.0.0.1:${cover.address().port}`,serverNames:['localhost'],privateKey:keys.privateKey.export({format:'jwk'}).d,shortIds:['abcd']}}}],outbounds:[{protocol:'http',settings:{servers:[{address:'127.0.0.1',port:frontPort}]}}]};
 const child=spawn(resolve(root,'resources/xray/xray.exe'),['run','-c','stdin:','-format=json'],{windowsHide:true,stdio:['pipe','ignore','ignore'],env:{SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP}});child.stdin.end(JSON.stringify(config));
 const exit=new Promise(r=>child.once('exit',r));let closed=false;
 managed.push({close:async()=>{if(closed)return;closed=true;if(child.exitCode===null){child.kill();await exit;}for(const s of sockets)s.destroy();await new Promise(r=>cover.close(r));}});
 const end=Date.now()+6000;while(Date.now()<end){const ok=await new Promise(r=>{const s=connect(port,'127.0.0.1');s.once('connect',()=>{s.destroy();r(true);});s.once('error',()=>r(false));});if(ok)return {uri:`vless://${uuid}@127.0.0.1:${port}?type=tcp&security=reality&sni=localhost&fp=chrome&pbk=${pk}&sid=abcd#Shared%20VLESS`,uuid};await new Promise(r=>setTimeout(r,30));}
 throw Error('Controlled Xray server failed to start');
}
