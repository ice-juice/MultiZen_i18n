import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import {mkdir,mkdtemp,writeFile,readFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
const root=process.cwd(),desktop=resolve('apps/desktop'),require=createRequire(join(desktop,'package.json'));
const build=await mkdtemp(join(desktop,'.extension-foundation-test-'));
await writeFile(join(build,'.gitignore'),'*\n');
const output=resolve('.xiaojiu/extension-foundation-tests',new Date().toISOString().replace(/[:.]/g,'-'));await mkdir(output,{recursive:true});
const entry=join(build,'test.mjs');
await require('esbuild').build({entryPoints:[resolve('packages/profile-manager/scripts/test-extensions.ts')],outfile:entry,bundle:true,platform:'node',format:'esm',target:'node20',packages:'external',
 alias:{'@multizen/types':resolve('packages/types/src/index.ts'),'@multizen/profile-manager':resolve('packages/profile-manager/src/index.ts')},
 banner:{js:`import {createRequire as __testRequire} from 'node:module';const require=__testRequire(${JSON.stringify(join(desktop,'package.json'))});`},logLevel:'warning'});
const child=spawn(require('electron'),[entry],{cwd:root,env:{...process.env,ELECTRON_RUN_AS_NODE:'1',MULTIZEN_EXTENSION_FOUNDATION_REPORT:output},windowsHide:true,stdio:['ignore','pipe','pipe']});
let log='';child.stdout.on('data',chunk=>{log+=chunk;process.stdout.write(chunk)});child.stderr.on('data',chunk=>{log+=chunk;process.stderr.write(chunk)});
const code=await new Promise((ok,no)=>{child.once('exit',ok);child.once('error',no)});await writeFile(join(output,'output.log'),log);
console.log(JSON.stringify({exitCode:code,report:join(output,'report.json')}));process.exitCode=code===0?0:1;
