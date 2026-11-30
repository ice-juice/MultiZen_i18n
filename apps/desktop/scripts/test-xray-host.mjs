import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
const root=resolve(fileURLToPath(new URL('../',import.meta.url))),dir=resolve(root,'release/xray-host-tests',randomUUID());await mkdir(dir,{recursive:true});
const worker=resolve(dir,'worker.cjs');
await writeFile(worker,`const {spawn}=require('node:child_process');const [host,exe,port]=process.argv.slice(2);const p=spawn(host,[exe,String(process.pid),port],{windowsHide:true,stdio:['pipe','pipe','ignore']});p.stdout.on('data',b=>process.stdout.write(JSON.stringify({host:p.pid,...JSON.parse(b.toString())})+'\\n'));p.stdin.write(JSON.stringify({log:{loglevel:'none',access:'none',error:'none'},inbounds:[{listen:'127.0.0.1',port:Number(port),protocol:'socks',settings:{auth:'noauth',udp:false}}],outbounds:[{protocol:'blackhole'}]})+'\\n');p.on('exit',code=>process.exit(code??1));`);
const alive=id=>{try{process.kill(id,0);return true;}catch{return false;}};
async function gone(id){const end=Date.now()+6000;while(alive(id)&&Date.now()<end)await new Promise(r=>setTimeout(r,30));assert.equal(alive(id),false,`Owned process ${id} survived`);}
async function launch(port){const p=spawn(process.execPath,[worker,resolve(root,'resources/xray/XrayHost.exe'),resolve(root,'resources/xray/xray.exe'),String(port)],{windowsHide:true,stdio:['ignore','pipe','inherit']});const exit=new Promise(r=>p.once('exit',r));return {p,exit};}
async function free(){const s=createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const port=s.address().port;await new Promise(r=>s.close(r));return port;}
const checks=[];
for(const mode of ['parent','host']){
 const {p,exit}=await launch(await free());let identity;
 try{identity=await new Promise((yes,no)=>{const timer=setTimeout(()=>no(Error('Ready timeout')),10000);p.once('exit',()=>{clearTimeout(timer);no(Error('Early exit'));});p.stdout.once('data',b=>{clearTimeout(timer);try{yes(JSON.parse(b.toString()));}catch(e){no(e);}});});
 process.kill(mode==='parent'?p.pid:identity.host);await gone(identity.pid);if(mode==='host')await exit;else await gone(identity.host);checks.push(`${mode} abnormal exit kills owned Xray via Job Object/parent watcher`);
 }finally{if(alive(p.pid))p.kill();if(identity&&alive(identity.host))process.kill(identity.host);await exit;}
}
const foreign=createServer(s=>s.end());await new Promise(r=>foreign.listen(0,'127.0.0.1',r));
try{const {p,exit}=await launch(foreign.address().port);let output='';p.stdout.on('data',b=>output+=b);const code=await exit;assert.notEqual(code,0);assert.equal(output,'');assert.equal(foreign.listening,true);checks.push('occupied foreign port is never reported as owned or terminated');}finally{await new Promise(r=>foreign.close(r));}
await writeFile(resolve(dir,'report.json'),JSON.stringify({result:'PASS',checks},null,2));console.log(JSON.stringify({result:'PASS',checks}));
