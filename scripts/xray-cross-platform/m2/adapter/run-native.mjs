/** Build and exercise the real adapter against an explicitly supplied native host/core. */
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, copyFile, realpath, rename, lstat, unlink, rmdir, chmod } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { connect, createServer } from 'node:net';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../../..');
const {build}=await import(pathToFileURL(join(root,'apps/desktop/node_modules/esbuild/lib/main.js')).href);
const argv = process.argv.slice(2);
const option = name => { const index = argv.indexOf(name); if(index < 0 || !argv[index+1]) throw Error('Missing '+name); return resolve(argv[index+1]); };
const hostInput=option('--host'), coreInput=option('--core'), output=option('--output');
const legacyHostInput=argv.includes('--legacy-host')?option('--legacy-host'):null;
const key=process.platform+'-'+process.arch;
if(!['win32-x64','darwin-arm64','darwin-x64','linux-x64','linux-arm64'].includes(key)) throw Error('Unsupported native target');
const stage=join(here,'.runtime','native-'+randomUUID());
await mkdir(stage,{recursive:true});
const binaryDir=join(stage,'xray'); await mkdir(binaryDir);
const windows=process.platform==='win32';
const coreName=windows?'xray.exe':'xray',hostName=windows?'XrayHost.exe':'xray-host';
await copyFile(coreInput,join(binaryDir,coreName)); await copyFile(hostInput,join(binaryDir,hostName));
if(!windows){await chmod(join(binaryDir,coreName),0o755);await chmod(join(binaryDir,hostName),0o755);}
const hash=async path=>createHash('sha256').update(await readFile(path)).digest('hex');
const coreSha=await hash(coreInput),hostSha=await hash(hostInput);
const locked=JSON.parse(await readFile(join(root,'scripts/xray-cross-platform/m0/asset-lock.json'),'utf8'));
if(coreSha!==locked.assets[key].upstreamExecutableSha256)throw Error('Core is not the pinned official asset');
const manifest={schemaVersion:2,platformKey:key,version:'26.11.9',sourceCommit:'0'.repeat(40),sourceManifestSha256:await hash(join(root,'apps/desktop/resources/xray/manifest.json')),
core:{file:coreName,sha256:coreSha,upstreamSha256:coreSha},host:{file:hostName,sha256:hostSha,protocolVersion:windows?1:2},entryProtocol:windows?'socks5':'http',signing:{mode:process.platform==='darwin'?'ad-hoc':'none'}};
await writeFile(join(binaryDir,'manifest.runtime.json'),JSON.stringify(manifest));
const bundle=join(stage,'adapter.cjs');
await build({entryPoints:[join(root,'apps/desktop/src/main/xray/XrayProcessAdapter.ts')],outfile:bundle,bundle:true,platform:'node',format:'cjs'});
const verifier=join(stage,'verifier.cjs');
await build({entryPoints:[join(root,'apps/desktop/src/main/xray/XrayAssetVerifier.ts')],outfile:verifier,bundle:true,platform:'node',format:'cjs'});
const {XrayProcessAdapter}=await import(pathToFileURL(bundle));
const {verifyXrayAssets}=await import(pathToFileURL(verifier));
const adapter=new XrayProcessAdapter();
const assets=await verifyXrayAssets(await realpath(binaryDir));
const checks=[];const active=[];
const configuration=({entryProtocol,udsPath,port})=>({log:{loglevel:'none',access:'none',error:'none'},inbounds:[entryProtocol==='http'?{protocol:'http',listen:udsPath+',0600',settings:{allowTransparent:false}}:{protocol:'socks',listen:'127.0.0.1',port,settings:{auth:'noauth',udp:false}}],outbounds:[{protocol:'blackhole'}]});
const check=async(name,action)=>{try{const evidence=await action();checks.push({name,passed:true,...(evidence?{evidence}:{})});}catch(error){checks.push({name,passed:false,errorCode:error.errorCode??error.name,completion:error.completion});}};
try{
 await check('version matches native target and identity inspection capability',async()=>{if((await adapter.version(assets)).legacy)throw Error('unexpected legacy');});
 await check('configuration runs through supervised native check and confirms cleanup',()=>adapter.checkConfiguration(assets,configuration));
 await check('serve publishes true endpoint and stop confirms actor and port cleanup',async()=>{const handle=await adapter.startOwned(assets,configuration);active.push(handle);if(handle.endpoint.type!==(windows?'socks5':'http'))throw Error('protocol mismatch');const result=await adapter.stopOwned(handle);if(!result.cleanupConfirmed)throw Error('cleanup unconfirmed');active.splice(active.indexOf(handle),1);return{endpoint:handle.endpoint,roles:handle.roles,completion:result};});
 await check('host kill invalidates generation and independently confirms cleanup',async()=>{const handle=await adapter.startOwned(assets,configuration);active.push(handle);process.kill(handle.roles.host.pid,'SIGKILL');const result=await handle.closed;if(!handle.signal.aborted||!result.cleanupConfirmed)throw Error('abnormal cleanup unconfirmed');active.splice(active.indexOf(handle),1);return{endpoint:handle.endpoint,roles:handle.roles,completion:result};});
 await check('foreign occupied port rejects launch and remains listening',async()=>{const foreign=createServer(socket=>socket.end('OWNED_FOREIGN_MARKER'));await new Promise((yes,no)=>{foreign.once('error',no);foreign.listen(0,'127.0.0.1',yes);});try{let failed=false,completion;try{const handle=await adapter.startOwned(assets,configuration,{requestedPort:foreign.address().port});active.push(handle);}catch(error){failed=true;completion=error.completion;if(completion?.retryable||!completion?.cleanupConfirmed)throw Error('fixed-port conflict was not safely cleaned');}if(!failed||!foreign.listening)throw Error('foreign listener was not protected');const marker=await new Promise((yes,no)=>{const socket=connect(foreign.address().port,'127.0.0.1');let text='';socket.setTimeout(1000,()=>{socket.destroy();no(Error('foreign marker timeout'));});socket.on('data',data=>text+=data);socket.once('error',no);socket.once('end',()=>yes(text));});if(marker!=='OWNED_FOREIGN_MARKER')throw Error('foreign payload failed');return{completion,foreignMarkerConfirmed:true};}finally{await new Promise(yes=>foreign.close(yes));}});
 if(!windows)await check('host death with replaced private directory reports cleanup failure and preserves replacement',async()=>{
   let udsPath;
   const handle=await adapter.startOwned(assets,context=>{udsPath=context.udsPath;return configuration(context);});
   active.push(handle);
   const original=dirname(udsPath),saved=original+'-saved-'+randomUUID();
   const originalIdentity=await lstat(original);
   let replacementIdentity,completion,actorsGone=false;
   try{
     await rename(original,saved);
     await mkdir(original,{mode:0o700});
     replacementIdentity=await lstat(original);
     await writeFile(join(original,'foreign.txt'),'KEEP_REPLACEMENT',{mode:0o600});
     try{process.kill(handle.roles.host.pid,'SIGKILL');}catch(error){if(error.code!=='ESRCH')throw error;}
     completion=await handle.closed;
     const inspect=promisify(execFile);
     const observed=await Promise.all([handle.roles.host,handle.roles.core,...(handle.roles.guardian?[handle.roles.guardian]:[])].map(async actor=>{
       const result=await inspect(assets.hostPath,['inspect','--pid',String(actor.pid),'--start',actor.start],{timeout:2000,maxBuffer:4096});
       return JSON.parse(result.stdout);
     }));
     actorsGone=observed.every(value=>['missing','same-stopped','different'].includes(value.status));
     if(completion.cleanupConfirmed||completion.retryable||!actorsGone)throw Error('replaced directory cleanup was not conservatively rejected');
     if(await readFile(join(original,'foreign.txt'),'utf8')!=='KEEP_REPLACEMENT')throw Error('replacement was modified');
     active.splice(active.indexOf(handle),1);
     return{completion,actors:observed,replacementPreserved:true};
   }finally{
     // The fixture removes only its saved, identity-matching directories and fixed names.
     if(actorsGone){
       const old=await lstat(saved).catch(()=>null);
       if(old&&old.dev===originalIdentity.dev&&old.ino===originalIdentity.ino){
         for(const name of ['core.sock','core.sock.lock'])await unlink(join(saved,name)).catch(error=>{if(error.code!=='ENOENT')throw error;});
         await rmdir(saved);
       }
       const current=await lstat(original).catch(()=>null);
       if(current&&replacementIdentity&&current.dev===replacementIdentity.dev&&current.ino===replacementIdentity.ino){
         await unlink(join(original,'foreign.txt'));await rmdir(original);
       }
     }
   }
 });
 if(windows&&legacyHostInput)await check('true legacy host remains explicitly limited and serves without bare-core check fallback',async()=>{
   const directory=join(stage,'legacy');await mkdir(directory);
   await copyFile(coreInput,join(directory,'xray.exe'));await copyFile(legacyHostInput,join(directory,'XrayHost.exe'));
   const hostSha256=await hash(legacyHostInput),source=locked.assets[key];
   await writeFile(join(directory,'manifest.json'),JSON.stringify({version:'26.11.9',platform:'win32',architecture:'x64',url:source.url,archiveSha256:source.archiveSha256,executableSha256:coreSha,source:'https://github.com/XTLS/Xray-core/tree/v26.11.9',license:'MPL-2.0'}));
   await writeFile(join(directory,'host-integrity.json'),JSON.stringify({sha256:hostSha256}));
   const legacy=await verifyXrayAssets(await realpath(directory));
   if(!(await adapter.version(legacy)).legacy)throw Error('input is not a true legacy host');
   let limited=false;
   try{await adapter.checkConfiguration(legacy,configuration);}catch(error){limited=error.errorCode==='XRAY_HOST_CAPABILITY_UNAVAILABLE'&&error.legacyLimited===true;}
   if(!limited)throw Error('legacy check limitation not surfaced');
   const handle=await adapter.startOwned(legacy,configuration);active.push(handle);
   if(!handle.legacyLimited)throw Error('legacy serve limitation missing');
   const completion=await adapter.stopOwned(handle);active.splice(active.indexOf(handle),1);
   return{hostSha256,endpoint:handle.endpoint,completion,independentCheckUnavailable:true};
 });
}finally{for(const handle of active)await adapter.stopOwned(handle).catch(()=>{});}
const report={schemaVersion:1,status:checks.every(c=>c.passed)?'PASS_NATIVE_ADAPTER':'FAIL',platformKey:key,coreSha256:coreSha,hostSha256:hostSha,node:process.version,checks,
sourceSha256:{adapter:await hash(join(root,'apps/desktop/src/main/xray/XrayProcessAdapter.ts')),protocol:await hash(join(root,'apps/desktop/src/main/xray/XrayHostProtocol.ts')),harness:await hash(fileURLToPath(import.meta.url))},
limitations:['Build Node adapter integration only, not packaged Electron/browser acceptance','No public node or real credential used','macOS signing mode in synthetic manifest is not independent signature acceptance']};
await mkdir(dirname(output),{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
if(report.status!=='PASS_NATIVE_ADAPTER')process.exitCode=2;
