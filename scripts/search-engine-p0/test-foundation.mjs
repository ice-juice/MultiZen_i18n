import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
const here=dirname(fileURLToPath(import.meta.url)),root=resolve(here,'../..'),desktop=join(root,'apps/desktop');
const require=createRequire(join(desktop,'package.json'));
const sourceFiles=['packages/types/src/search.ts','packages/types/src/index.ts','packages/settings-store/src/index.ts','packages/profile-manager/src/ProfileManager.ts','packages/profile-manager/src/archive.ts','apps/desktop/tests/search-foundation.electron.ts'];
const digest=async file=>createHash('sha256').update(await readFile(join(root,file))).digest('hex');
const hashes=Object.fromEntries(await Promise.all(sourceFiles.map(async file=>[file,await digest(file)])));
const owned=await mkdtemp(join(desktop,'.search-foundation-run-'));
const childPath=relative(desktop,owned);
if(isAbsolute(childPath)||childPath.startsWith(`..${sep}`)||!childPath.startsWith('.search-foundation-run-'))throw Error('Unsafe fixture root');
try{
  const entry=join(owned,'main.cjs'),data=join(owned,'data'),output=join(owned,'report.json');await mkdir(data);
  await require('esbuild').build({entryPoints:[join(desktop,'tests/search-foundation.electron.ts')],outfile:entry,bundle:true,platform:'node',format:'cjs',target:'node20',packages:'external',alias:{'@multizen/types':join(root,'packages/types/src/index.ts')},logLevel:'warning'});
  const env={...process.env,MULTIZEN_SEARCH_FOUNDATION_DATA:data,MULTIZEN_SEARCH_FOUNDATION_REPORT:output};delete env.ELECTRON_RUN_AS_NODE;
  const child=spawn(require('electron'),[entry],{cwd:desktop,env,windowsHide:true,stdio:'inherit'});
  const timer=setTimeout(()=>child.kill(),60000);const code=await new Promise((ok,no)=>{child.once('exit',ok);child.once('error',no);});clearTimeout(timer);
  const report=JSON.parse(await readFile(output,'utf8'));
  const after=Object.fromEntries(await Promise.all(sourceFiles.map(async file=>[file,await digest(file)])));
  report.sourceHashes=hashes;report.sourceUnchangedDuringRun=sourceFiles.every(file=>hashes[file]===after[file]);
  const reportPath=join(here,'foundation-report.json');await writeFile(reportPath,JSON.stringify(report,null,2)+'\n');
  if(code!==0||report.result!=='PASS'||!report.sourceUnchangedDuringRun)throw Error(`Foundation tests failed: exit=${code}, result=${report.result}, sourceUnchanged=${report.sourceUnchangedDuringRun}`);
  console.log(`PASS ${report.checks.length} foundation checks; report: scripts/search-engine-p0/foundation-report.json`);
}finally{await rm(owned,{recursive:true,force:true,maxRetries:5,retryDelay:200});}
