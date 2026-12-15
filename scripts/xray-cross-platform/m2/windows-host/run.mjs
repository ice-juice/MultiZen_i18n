/** Windows-native M2 host tests. Outputs only synthetic scenario names and identities. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, createConnection } from 'node:net';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { release } from 'node:os';

const here=dirname(fileURLToPath(import.meta.url)), root=resolve(here,'../../../..');
const {values}=parseArgs({strict:true,options:{host:{type:'string'},core:{type:'string'},output:{type:'string'},repeats:{type:'string',default:'20'}}});
if(process.platform!=='win32'||!values.host||!values.core||!values.output)throw Error('Windows --host --core --output required');
const host=resolve(values.host),core=resolve(values.core),output=resolve(values.output),repeats=Number(values.repeats);
assert(Number.isInteger(repeats)&&repeats>=1&&repeats<=100);
await mkdir(output,{recursive:false});
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const secret=`m2-secret-${randomUUID()}`;
const sleep=ms=>new Promise(resolveWait=>setTimeout(resolveWait,ms));
const report={schemaVersion:1,status:'FAIL',startedAtUtc:new Date().toISOString(),platform:process.platform,osRelease:release(),arch:process.arch,node:process.version,repeats,
  hostSha256:hash(await readFile(host)),coreSha256:hash(await readFile(core)),sourceSha256:hash(await readFile(join(root,'apps/desktop/resources/xray/XrayHost.cs'))),checks:[],limitations:['No signed installer or GUI acceptance','No public upstream traffic','Native Windows only; POSIX results are separate']};
const active=new Set();
function childProcess(command,args,options={}){
  const p=spawn(command,args,{windowsHide:true,stdio:['pipe','pipe','pipe'],...options});active.add(p);
  const state={p,stdout:'',stderr:'',messages:[],closed:false,code:null};
  p.stdin?.on('error',()=>{});
  p.stdout?.on('data',bytes=>{state.stdout+=bytes;assert(state.stdout.length<256*1024,'unbounded host stdout');});
  p.stderr?.on('data',bytes=>{state.stderr+=bytes;assert(state.stderr.length<256*1024,'unbounded host stderr');});
  state.exit=new Promise((yes,no)=>{p.once('error',no);p.once('close',code=>{state.closed=true;state.code=code;active.delete(p);yes(code);});});
  return state;
}
async function bounded(promise,ms,label){let timer;try{return await Promise.race([promise,new Promise((_,no)=>{timer=setTimeout(()=>no(Error(`Timeout: ${label}`)),ms);})]);}finally{clearTimeout(timer);}}
async function run(command,args,ms=6000,options={}){const state=childProcess(command,args,options);await bounded(state.exit,ms,'command');return state;}
async function eventually(test,ms=5000,label='condition'){const until=Date.now()+ms;do{const result=await test();if(result)return result;await sleep(20);}while(Date.now()<until);throw Error(`Timeout: ${label}`);}
function launch(executable=core,mode='check',port=0,env=process.env,hostExecutable=host){
  const args=mode==='legacy'?[executable,String(process.pid),String(port)]:mode==='serve'?['--serve',executable,String(process.pid),String(port)]:['--check',executable,String(process.pid)];
  const state=childProcess(hostExecutable,args,{env});let pending='';
  state.p.stdout.on('data',bytes=>{pending+=bytes;for(;;){const index=pending.indexOf('\n');if(index<0)break;const line=pending.slice(0,index);pending=pending.slice(index+1);state.messages.push(JSON.parse(line));}});
  return state;
}
async function message(state,key,ms=6000){return eventually(()=>{const found=state.messages.find(item=>item[key]===true);if(found)return found;if(state.closed)throw Error(`Early exit ${state.code} before ${key}`);return false;},ms,key);}
function identity(value){assert.deepEqual(Object.keys(value).sort(),['pid','start']);assert(Number.isInteger(value.pid)&&value.pid>1);assert.match(value.start,/^[1-9][0-9]+$/);}
async function inspect(role){const result=await run(host,['--inspect',String(role.pid),role.start]);assert.equal(result.code,0);assert.equal(result.stderr,'');return JSON.parse(result.stdout);}
async function gone(role){await eventually(async()=>['missing','different','same-stopped'].includes((await inspect(role)).status),5000,`owned identity ${role.pid} gone`);}
async function finish(state,expected,started){const code=await bounded(state.exit,8500,'host exit');assert.equal(code,expected);assert.equal(state.stderr,'');assert(!state.stdout.includes(secret));if(started)await gone(started.core);}
async function check(name,body){const start=Date.now();try{const detail=await body();report.checks.push({name,status:'PASS',elapsedMs:Date.now()-start,...detail});console.log(JSON.stringify({name,status:'PASS'}));}catch(error){report.checks.push({name,status:'FAIL',elapsedMs:Date.now()-start,error:error.message.replaceAll(secret,'<redacted>')});throw error;}}
const config=port=>JSON.stringify({log:{loglevel:'none',access:'none',error:'none'},inbounds:[{listen:'127.0.0.1',port,protocol:'socks',settings:{auth:'noauth',udp:false}}],outbounds:[{protocol:'blackhole'}],remarks:secret});
async function freePort(){const server=createServer();await new Promise(resolveListen=>server.listen(0,'127.0.0.1',resolveListen));const port=server.address().port;await new Promise(resolveClose=>server.close(resolveClose));return port;}
async function socks(port){const socket=createConnection({host:'127.0.0.1',port});try{await bounded(new Promise((yes,no)=>{socket.once('connect',yes);socket.once('error',no);}),2000,'SOCKS connect');socket.write(Buffer.from([5,1,0]));const bytes=await bounded(new Promise((yes,no)=>{socket.once('data',yes);socket.once('error',no);}),2000,'SOCKS greeting');assert.deepEqual(bytes,Buffer.from([5,0]));}finally{socket.destroy();}}
async function portReleased(port){await eventually(async()=>{const server=createServer();const bound=await new Promise(resolveBind=>{server.once('error',()=>resolveBind(false));server.listen({host:'127.0.0.1',port,exclusive:true},()=>resolveBind(true));});if(bound)await new Promise(resolveClose=>server.close(resolveClose));return bound;},5000,'port released');}
try{
  const compiler=join(process.env.WINDIR,'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  const accepted=join(output,'accepted.exe');
  const compiled=await run(compiler,['/nologo','/target:exe','/platform:x64',`/out:${accepted}`,join(here,'Fixture.cs')],15000);
  assert.equal(compiled.code,0,compiled.stdout+compiled.stderr);
  const fixtures={accepted};for(const kind of ['blocked','hanging','tree','handles']){fixtures[kind]=join(output,`${kind}.exe`);await copyFile(accepted,fixtures[kind]);}
  const faultHost=join(output,'XrayHost-fault-fixture.exe'),nested=join(output,'nested.exe');
  for(const [destination,source,extra]of [[faultHost,join(root,'apps/desktop/resources/xray/XrayHost.cs'),['/define:XRAY_HOST_TEST_HOOKS']],[nested,join(here,'NestedJob.cs'),[]]]){
    const compile=await run(compiler,['/nologo','/target:exe','/platform:x64',...extra,`/out:${destination}`,source],15000);assert.equal(compile.code,0,compile.stdout+compile.stderr);
  }
  const unrelated=childProcess(accepted,['--descendant']);
  await check('version_and_inspect',async()=>{
    const version=await run(host,['--version','--json']);assert.equal(version.code,0);assert.deepEqual(JSON.parse(version.stdout),{hostProtocolVersion:1,entryProtocol:'socks5',platformKey:'win32-x64',modes:['serve','check'],capabilities:['started-identities','inspect']});
    assert(!(await readFile(host)).includes(Buffer.from('XRAY_HOST_TEST_WINDOW','utf16le')),'production host must omit test hooks');
    const state=launch(fixtures.hanging);const started=await message(state,'started');identity(started.host);identity(started.core);assert.equal(started.host.pid,state.p.pid);
    assert.equal((await inspect(started.host)).status,'same-running');assert.equal((await inspect(started.core)).status,'same-running');
    assert.equal((await inspect({...started.core,start:'1'})).status,'different');assert.equal((await inspect({pid:2147483647,start:'1'})).status,'missing');
    state.p.stdin.end();await finish(state,8,started);
    for(const args of [[],['--inspect','0','1'],['--inspect','2','bad'],['--check',core,'1'],['--serve',core,String(process.pid),'0']])assert.equal((await run(host,args)).code,2);
    assert.equal((await run(host,['--check',core,String(started.host.pid)])).code,3);
    assert.equal((await run(host,['--check',core,String(unrelated.p.pid)])).code,3);
  });
  await check('official_core_check_valid_repeated',async()=>{
    for(let index=0;index<repeats;index++){const state=launch();const started=await message(state,'started');state.p.stdin.write(config(20000)+'\n');const checked=await message(state,'checked');assert.deepEqual(checked.host,started.host);assert.deepEqual(checked.core,started.core);assert.equal(checked.pid,started.core.pid);await finish(state,0,started);assert.equal(state.messages.length,2);}return{iterations:repeats};
  });
  await check('official_core_invalid_check',async()=>{const state=launch();const started=await message(state,'started');state.p.stdin.write('{"inbounds":false}\n');await finish(state,8,started);assert(!state.messages.some(item=>item.checked));});
  await check('unicode_paths_and_nested_job',async()=>{
    const unicode=join(output,'含 空格 的路径');await mkdir(unicode);const unicodeCore=join(unicode,'官方 核心.exe'),unicodeHost=join(unicode,'宿主 程序.exe');await copyFile(core,unicodeCore);await copyFile(host,unicodeHost);
    const state=launch(unicodeCore,'check',0,process.env,unicodeHost);const started=await message(state,'started');state.p.stdin.write(config(20000)+'\n');await message(state,'checked');await finish(state,0,started);
    const outer=childProcess(nested,[host,core]);outer.p.stdin.write(config(20000)+'\n');await bounded(outer.exit,8500,'nested Job check');assert.equal(outer.code,0);assert.equal(outer.stderr,'');const events=outer.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line));assert.equal(events[0].started,true);assert.equal(events[1].checked,true);await gone(events[0].core);await gone(events[0].host);
  });
  await check('atomic_job_creation_windows',async()=>{
    for(const window of ['before-create','created-in-job','before-resume','after-resume'])for(let index=0;index<repeats;index++){
      const state=launch(fixtures.blocked,'check',0,{...process.env,XRAY_HOST_TEST_WINDOW:window},faultHost);
      const point=await eventually(()=>state.messages.find(item=>item.testWindow===window),5000,window);
      let owned=null;if(point.pid){const current=await inspect({pid:point.pid,start:'1'});assert.equal(current.status,'different');owned={pid:point.pid,start:current.start};}
      state.p.kill();await bounded(state.exit,5000,'fault host exit');if(owned)await gone(owned);assert(!unrelated.closed);
    }return{iterations:4*repeats,perWindow:repeats,fixture:'same source compiled with XRAY_HOST_TEST_HOOKS; hooks absent in shipped build'};
  });
  await check('handle_allowlist_and_no_supervision_fallback',async()=>{
    const state=launch(fixtures.handles,'check',0,{...process.env,XRAY_HOST_TEST_WINDOW:'handle-list'},faultHost);const started=await message(state,'started');const handle=state.messages.find(item=>item.testInheritedHandle).testInheritedHandle;state.p.stdin.write(String(handle)+'\n');await message(state,'checked');await finish(state,0,started);
    const rejected=launch(fixtures.blocked,'check',0,{...process.env,XRAY_HOST_TEST_WINDOW:'job-list-unavailable'},faultHost);await finish(rejected,4);assert.equal(rejected.stdout,'');return{extraInheritableEventExcluded:true,unavailableJobListFailsClosed:true};
  });
  await check('configuration_absent_from_live_argv',async()=>{
    // Inspect the real long-lived serving core. A cold CIM query can outlast
    // the deliberately five-second check fixture and race its expected EOF.
    const port=await freePort(),state=launch(core,'serve',port);const started=await message(state,'started');state.p.stdin.write(config(port)+'\n');
    const ready=await message(state,'ready');assert.deepEqual(ready.host,started.host);assert.deepEqual(ready.core,started.core);
    const command=`Get-CimInstance Win32_Process -Filter 'ProcessId = ${started.host.pid} OR ProcessId = ${started.core.pid}' | Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress`;
    const observed=await run('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],15000);assert.equal(observed.code,0);const rows=JSON.parse(observed.stdout);assert.equal(rows.length,2);assert.deepEqual(rows.map(row=>row.ProcessId).sort((a,b)=>a-b),[started.host.pid,started.core.pid].sort((a,b)=>a-b));for(const row of rows){assert(row.CommandLine);assert(!row.CommandLine.includes(secret));assert(!row.CommandLine.includes('inbounds'));}
    for(const role of [started.host,started.core])assert.equal((await inspect(role)).status,'same-running');
    state.p.stdin.end();await finish(state,0,started);await portReleased(port);return{realServingCore:true,observedIdentitiesConfirmed:true};
  });
  await check('fragmented_utf8_and_exact_byte_limit',async()=>{
    for(const payload of [Buffer.from('{"label":"中文 '+secret+'"}'),Buffer.from('a'.repeat(65536)),Buffer.from('中'.repeat(21845)+'a')]){
      assert(payload.length<=65536);const state=launch(fixtures.accepted,'check',0,{...process.env,M2_SECRET:secret});const started=await message(state,'started');
      for(let offset=0;offset<payload.length;offset+=137)state.p.stdin.write(payload.subarray(offset,offset+137));state.p.stdin.write('\n');await message(state,'checked');await finish(state,0,started);
    }return{largestAcceptedBytes:65536,coreEnvironmentCanaryStripped:true,coreOutputDiscarded:true};
  });
  await check('invalid_input_boundaries',async()=>{
    const cases=[['empty',Buffer.from('\n')],['CRLF',Buffer.from('{}\r\n')],['NUL',Buffer.from([123,0,125,10])],['bad_UTF8',Buffer.from([0xc0,0x80,10])],['oversize_ASCII',Buffer.from('a'.repeat(65537)+'\n')],['oversize_UTF8',Buffer.from('中'.repeat(21846)+'\n')],['second_line',Buffer.from('{}\n{}\n')],['extra_byte',Buffer.from('{}\nx')]];
    for(const [name,payload]of cases){const state=launch(fixtures.hanging);const started=await message(state,'started');state.p.stdin.write(payload);await finish(state,8,started);assert(!state.messages.some(item=>item.checked),name);}return{cases:cases.map(item=>item[0])};
  });
  await check('missing_LF_and_lifecycle_EOF',async()=>{
    for(const payload of ['', '{}', '{}\n']){const state=launch(fixtures.hanging);const started=await message(state,'started');state.p.stdin.end(payload);await finish(state,8,started);}
  });
  await check('bounded_check_and_input_timeouts',async()=>{
    for(const [kind,payload]of [['hanging','{}\n'],['blocked','a'.repeat(65536)+'\n'],['hanging',null]]){
      const state=launch(fixtures[kind]);const started=await message(state,'started');const begin=Date.now();if(payload)state.p.stdin.write(payload);await finish(state,12,started);assert(Date.now()-begin<7500);
    }
  });
  await check('checked_emitted_after_descendant_cleanup',async()=>{
    const state=launch(fixtures.tree);const started=await message(state,'started');state.p.stdin.write('{}\n');await message(state,'checked');await finish(state,0,started);
    const childPid=Number(await readFile(join(output,`child-${started.core.pid}.pid`),'utf8'));const observation=await inspect({pid:childPid,start:'1'});assert.equal(observation.status,'missing');return{descendantPid:childPid};
  });
  await check('official_core_new_and_legacy_serve',async()=>{
    for(const mode of ['serve','legacy']){const port=await freePort();const state=launch(core,mode,port);const started=mode==='serve'?await message(state,'started'):null;state.p.stdin.write(config(port)+'\n');const ready=await message(state,'ready');
      if(started){assert.deepEqual(ready.host,started.host);assert.deepEqual(ready.core,started.core);}else assert.deepEqual(Object.keys(ready).sort(),['pid','ready']);
      await socks(port);state.p.stdin.end();await finish(state,0,started);await portReleased(port);assert.equal(state.messages.length,mode==='serve'?2:1);
    }
  });
  await check('foreign_port_preserved',async()=>{
    const server=createServer(socket=>socket.end('foreign'));await new Promise(resolveListen=>server.listen(0,'127.0.0.1',resolveListen));
    try{const port=server.address().port;const state=launch(core,'serve',port);const started=await message(state,'started');state.p.stdin.write(config(port)+'\n');await finish(state,9,started);assert(!state.messages.some(item=>item.ready));assert(server.listening);}finally{await new Promise(resolveClose=>server.close(resolveClose));}
  });
  await check('parent_and_host_death_before_config_during_check_and_serve',async()=>{
    let scenarios=0;
    for(const phase of ['before-config','check','serve'])for(const killed of ['parent','host'])for(let index=0;index<repeats;index++){
      const port=phase==='serve'?await freePort():0,mode=phase==='serve'?'serve':'check',executable=phase==='check'?fixtures.hanging:core;
      const state=childProcess(process.execPath,[join(here,'worker.mjs'),host,executable,mode,String(port)],{stdio:['ignore','pipe','pipe','ipc']});
      state.p.on('message',item=>{if(item.kind==='line')state.messages.push(item.value);});
      const started=await message(state,'started');identity(started.core);identity(started.host);
      if(phase!=='before-config')state.p.send({kind:'config',base64:Buffer.from(config(port||20000)+'\n').toString('base64')});
      if(phase==='serve')await message(state,'ready');else if(phase==='check')await sleep(30);
      const begin=Date.now();if(killed==='parent')state.p.kill();else state.p.send({kind:'kill-host'});
      await gone(started.core);await gone(started.host);await bounded(state.exit,5000,'worker exit');assert(Date.now()-begin<5000);if(port)await portReleased(port);assert(!unrelated.closed,'unrelated fixture must survive');scenarios++;
    }
    return{iterations:scenarios,perWindow:repeats,unrelatedProcessPreserved:true};
  });
  await check('no_configuration_artifacts',async()=>{for(const item of await readdir(output,{withFileTypes:true})){if(!item.isFile())continue;const bytes=await readFile(join(output,item.name));assert(!bytes.includes(Buffer.from(secret)),item.name);}return{scope:'owned fixture output directory; runtime config sent only through pipes'};});
  report.status='PASS';
}catch(error){report.error=error.message.replaceAll(secret,'<redacted>');console.error(JSON.stringify({status:'FAIL',error:report.error}));process.exitCode=1;}
finally{
  for(const processHandle of active)processHandle.kill();
  report.finishedAtUtc=new Date().toISOString();await writeFile(join(output,'report.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({status:report.status,checks:report.checks.length,report:'report.json'}));
}
