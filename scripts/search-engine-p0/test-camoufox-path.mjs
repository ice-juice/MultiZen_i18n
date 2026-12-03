import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..'),desktop=join(root,'apps/desktop');
const require=createRequire(join(desktop,'package.json'));
const data=join(root,'scripts/search-engine-p0/.runtime',`xpcom-fix-${randomUUID()}`);await mkdir(data,{recursive:true});
const hostRoot=join(desktop,'.search-path-tests',randomUUID());await mkdir(hostRoot,{recursive:true});await writeFile(join(desktop,'.search-path-tests/.gitignore'),'*\n');
const sourceHashes={},entry=join(hostRoot,'host.mjs'),config=join(data,'config.json');
await require('esbuild').build({entryPoints:[join(desktop,'tests/search-camoufox-path.electron.ts')],outfile:entry,bundle:true,platform:'node',format:'esm',target:'node20',packages:'external',
  alias:{'@multizen/types':join(root,'packages/types/src/index.ts'),'@multizen/profile-manager':join(root,'packages/profile-manager/src/index.ts'),'@multizen/cdp-driver':join(root,'packages/cdp-driver/src/index.ts'),'@multizen/browser-automation/execution':join(root,'packages/browser-automation/src/execution/index.ts'),'@multizen/settings-store':join(root,'packages/settings-store/src/index.ts')},
  plugins:[{name:'sources',setup(build){build.onLoad({filter:/\.tsx?$/},async({path})=>{const contents=await readFile(path,'utf8');sourceHashes[relative(root,path).replaceAll('\\','/')]=createHash('sha256').update(contents).digest('hex');return{contents,loader:path.endsWith('.tsx')?'tsx':'ts'};});}}],logLevel:'warning'});
await writeFile(config,JSON.stringify({data,candidatesRoot:join(data,'user-data/camoufox-search-candidates'),sourceCandidate:join(root,'scripts/search-engine-p0/.runtime/production-candidates/152.0.4-beta.30-multizen-search-v1-b8536169c074f532a25c4c65fa2c3142481a038255df8eb12b5a42861930700e'),sourceProfile:join(desktop,'.search-driver-tests/run-DxBLX5/profiles/a7b6b332-c3ba-49a1-84e9-a20efc34b9f8')}));
const env={...process.env,MULTIZEN_SEARCH_PATH_CONFIG:config,MULTIZEN_SEARCH_DIAGNOSTICS:'1'};delete env.ELECTRON_RUN_AS_NODE;
const child=spawn(require('electron'),[entry],{cwd:desktop,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
let log='';const clean=s=>String(s).split(root).join('<project>').split(process.env.USERPROFILE??'__none__').join('<user>');
child.stdout.on('data',b=>{const s=clean(b);log+=s;process.stdout.write(s);});child.stderr.on('data',b=>{const s=clean(b);log+=s;if(/Error|error|App threw/.test(s))process.stderr.write(s.slice(0,1500));if(s.includes('App threw an error during load'))setTimeout(()=>child.kill(),1000);});
const timer=setTimeout(()=>child.kill(),900000);const code=await new Promise((yes,no)=>{child.once('exit',yes);child.once('error',no);});clearTimeout(timer);
await writeFile(join(data,'host.log'),log);const report=JSON.parse(await readFile(join(data,'report.json'),'utf8'));report.sourceHashes=sourceHashes;report.runtimeDirectory=relative(root,data).replaceAll('\\','/');
report.sourceUnchangedDuringRun=(await Promise.all(Object.entries(sourceHashes).map(async([file,hash])=>createHash('sha256').update(await readFile(join(root,file))).digest('hex')===hash))).every(Boolean);
await writeFile(join(root,'scripts/search-engine-p0/camoufox-path-report.json'),clean(JSON.stringify(report,null,2))+'\n');
console.log(JSON.stringify({result:report.result,checks:report.checks.length,failures:report.failures,sourceUnchangedDuringRun:report.sourceUnchangedDuringRun,runtimeDirectory:report.runtimeDirectory}));process.exitCode=code||(report.result==='PASS'&&report.sourceUnchangedDuringRun?0:1);
