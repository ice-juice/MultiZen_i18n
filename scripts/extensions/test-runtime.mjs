import {createRequire} from 'node:module';
import {resolve,join} from 'node:path';
import {mkdir,mkdtemp,writeFile,readFile} from 'node:fs/promises';
import {spawn,execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {prepareAcceptanceFixtures} from '../extension-library/acceptance-fixtures.mjs';
const root=process.cwd(),desktop=resolve('apps/desktop'),req=createRequire(join(desktop,'package.json'));
const out=resolve('.xiaojiu/ert',randomUUID().slice(0,8));await mkdir(out,{recursive:true});
const fixtures=await prepareAcceptanceFixtures(join(out,'fixtures'),{signed:true,mv3:!process.env.MULTIZEN_EXTENSION_RUNTIME_FILTER||process.env.MULTIZEN_EXTENSION_RUNTIME_FILTER.includes('signed-mv3')});
const build=await mkdtemp(join(desktop,'.extension-runtime-test-'));await writeFile(join(build,'.gitignore'),'*\n');
const entry=join(build,'test.mjs');
const compiled=await req('esbuild').build({entryPoints:[resolve('scripts/extensions/test-runtime.ts')],outfile:entry,bundle:true,platform:'node',format:'esm',target:'node20',packages:'external',metafile:true,
 alias:{'@multizen/types':resolve('packages/types/src/index.ts'),'@multizen/profile-manager':resolve('packages/profile-manager/src/index.ts')},
 banner:{js:`import {createRequire as __runtimeRequire} from 'node:module';const require=__runtimeRequire(${JSON.stringify(join(desktop,'package.json'))});`},
 plugins:[{name:'disable-webstore-network-in-runtime-tests',setup(build){build.onResolve({filter:/webstoreDownload$/},()=>({path:'webstore',namespace:'runtime-test'}));build.onLoad({filter:/.*/,namespace:'runtime-test'},()=>({contents:'export function parseExtensionId(id){return id};export async function downloadCrxById(){throw new Error("Web Store networking is outside this local runtime test")}' }));}}],logLevel:'warning'});
const inputs={};for(const path of Object.keys(compiled.metafile.inputs)){if(path.startsWith('runtime-test:'))continue;inputs[path]=createHash('sha256').update(await readFile(resolve(path))).digest('hex');}
await writeFile(join(out,'source-hashes.json'),JSON.stringify(inputs,null,2));
const child=spawn(req('electron'),[entry],{cwd:root,env:{...process.env,ELECTRON_RUN_AS_NODE:'1',MULTIZEN_EXTENSION_RUNTIME_REPORT:out,MULTIZEN_EXTENSION_RUNTIME_FIXTURES:JSON.stringify(fixtures)},windowsHide:true,stdio:['ignore','pipe','pipe']});
let log='';child.stdout.on('data',b=>{log+=b;process.stdout.write(b)});child.stderr.on('data',b=>{log+=b;process.stderr.write(b)});
const timer=setTimeout(()=>{if(child.pid)execFile('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true},()=>{});},480000);
const code=await new Promise((done,fail)=>{child.once('exit',done);child.once('error',fail)});clearTimeout(timer);await writeFile(join(out,'output.log'),log);
console.log(JSON.stringify({exitCode:code,report:join(out,'report.json')}));process.exitCode=code===0?0:1;
