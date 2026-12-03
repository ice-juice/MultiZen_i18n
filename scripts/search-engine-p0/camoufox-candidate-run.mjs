import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
const root=process.cwd(),require=createRequire(join(root,'apps/desktop/package.json'));
if(!process.argv[2])throw Error('Pass the original verified Camoufox installation directory');
const data=resolve('scripts/search-engine-p0/.runtime',`camoufox-search-${Date.now()}`);await mkdir(data,{recursive:true});
const env={...process.env,CAMOUFOX_SEARCH_PROBE_DATA:data,CAMOUFOX_SEARCH_PROBE_ENGINE:resolve(process.argv[2])};delete env.ELECTRON_RUN_AS_NODE;
{
 const modulePath=join(data,'search-production.cjs');
 await require('esbuild').build({entryPoints:[join(root,'apps/desktop/src/main/search/camoufoxSearch.ts')],outfile:modulePath,bundle:true,platform:'node',format:'cjs',logLevel:'warning',alias:{'@multizen/types':join(root,'packages/types/src/index.ts')}});
 env.CAMOUFOX_SEARCH_PRODUCTION_MODULE=modulePath;
}
const child=spawn(require('electron'),[join(root,'scripts/search-engine-p0/camoufox-candidate-host.mjs')],{env,cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe']});
let log='';for(const stream of [child.stdout,child.stderr])stream.on('data',b=>{log+=b;process.stdout.write(b);});
const code=await new Promise((ok,no)=>{child.once('exit',ok);child.once('error',no);});await writeFile(join(data,'host.log'),log);console.log(JSON.stringify({data,code}));process.exitCode=code??1;
