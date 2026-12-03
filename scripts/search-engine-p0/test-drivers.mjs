import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..'),desktop=join(root,'apps/desktop');
const require=createRequire(join(desktop,'package.json'));
const arg=n=>{const i=process.argv.indexOf(n);return i<0?undefined:process.argv[i+1];};
if(!arg('--cloak-binary')||!arg('--camoufox-root'))throw Error('Pass exact --cloak-binary and --camoufox-root');
const runtime=join(desktop,'.search-driver-tests');await mkdir(runtime,{recursive:true});await writeFile(join(runtime,'.gitignore'),'*\n');
const data=await mkdtemp(join(runtime,'run-')),entry=join(data,'host.mjs'),config=join(data,'config.json');
const sourceHashes={};
await require('esbuild').build({entryPoints:[join(desktop,'tests/search-drivers.electron.ts')],outfile:entry,bundle:true,platform:'node',format:'esm',target:'node20',packages:'external',
  alias:{'@multizen/types':join(root,'packages/types/src/index.ts'),'@multizen/profile-manager':join(root,'packages/profile-manager/src/index.ts'),'@multizen/cdp-driver':join(root,'packages/cdp-driver/src/index.ts'),'@multizen/browser-automation/execution':join(root,'packages/browser-automation/src/execution/index.ts'),'@multizen/settings-store':join(root,'packages/settings-store/src/index.ts')},
  plugins:[{name:'source-evidence',setup(build){build.onLoad({filter:/\.tsx?$/},async({path})=>{const contents=await readFile(path,'utf8');sourceHashes[path.slice(root.length+1).replaceAll('\\','/')]=createHash('sha256').update(contents).digest('hex');return {contents,loader:path.endsWith('.tsx')?'tsx':'ts'};});}}],logLevel:'warning'});
await writeFile(config,JSON.stringify({data,cloakBinary:resolve(arg('--cloak-binary')),camoufoxRoot:resolve(arg('--camoufox-root')),only:arg('--only'),candidatesDirectory:arg('--candidates-directory')?resolve(arg('--candidates-directory')):undefined}));
const env={...process.env,MULTIZEN_SEARCH_DRIVER_CONFIG:config,CAMOUFOX_INSTALL_DIR:resolve(arg('--camoufox-root'))};delete env.ELECTRON_RUN_AS_NODE;
const child=spawn(require('electron'),[entry],{cwd:desktop,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
let output='';const clean=s=>s.split(root).join('<project>').split(process.env.USERPROFILE??'__missing__').join('<user>');
child.stdout.on('data',b=>{const s=clean(b.toString());output+=s;process.stdout.write(s);});child.stderr.on('data',b=>{const s=clean(b.toString());output+=s;if(process.env.DEBUG||/Error|error|App threw/.test(s))process.stderr.write(s.slice(0,2000));if(s.includes('App threw an error during load'))setTimeout(()=>child.kill(),1000);});
const timer=setTimeout(()=>child.kill(),900000);const code=await new Promise((ok,no)=>{child.once('exit',ok);child.once('error',no);});clearTimeout(timer);
await writeFile(join(data,'host.log'),output);
const report=JSON.parse(await readFile(join(data,'report.json'),'utf8'));report.sourceHashes=sourceHashes;
report.sourceUnchangedDuringRun=(await Promise.all(Object.entries(sourceHashes).map(async([file,hash])=>createHash('sha256').update(await readFile(join(root,file))).digest('hex')===hash))).every(Boolean);
const reportPath=join(root,`scripts/search-engine-p0/driver-report-${arg('--only')??'all'}.json`);
await writeFile(reportPath,clean(JSON.stringify(report,null,2))+'\n');
console.log(JSON.stringify({report:reportPath,result:report.result,checks:report.checks.length,failures:report.failures,sourceUnchangedDuringRun:report.sourceUnchangedDuringRun},null,2));
process.exitCode=code||(report.result==='PASS'&&report.sourceUnchangedDuringRun?0:1);
