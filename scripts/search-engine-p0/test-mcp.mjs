import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..'),desktop=join(root,'apps/desktop');
const require=createRequire(join(desktop,'package.json')),mcpRequire=createRequire(join(root,'packages/mcp-server/package.json'));
const runtime=join(desktop,'.search-mcp-tests');await mkdir(runtime,{recursive:true});await writeFile(join(runtime,'.gitignore'),'*\n');
const data=await mkdtemp(join(runtime,'run-')),entry=join(data,'host.cjs'),reportPath=join(data,'report.json');
const sourceHashes={};
await require('esbuild').build({entryPoints:[join(desktop,'tests/search-mcp.electron.ts')],outfile:entry,bundle:true,platform:'node',format:'cjs',target:'node20',packages:'external',
  banner:{js:'console.log("STAGE MCP Electron entry");'},
  alias:{'@multizen/types':join(root,'packages/types/src/index.ts'),'@multizen/profile-manager':join(root,'packages/profile-manager/src/index.ts'),'zod':dirname(mcpRequire.resolve('zod/package.json')),'zod-to-json-schema':mcpRequire.resolve('zod-to-json-schema')},
  plugins:[{name:'source-evidence',setup(build){build.onLoad({filter:/\.tsx?$/},async({path})=>{const contents=await readFile(path,'utf8');sourceHashes[path.slice(root.length+1).replaceAll('\\','/')]=createHash('sha256').update(contents).digest('hex');return {contents,loader:path.endsWith('.tsx')?'tsx':'ts'};});}}],logLevel:'warning'});
const env={...process.env,MULTIZEN_SEARCH_MCP_DATA:data,MULTIZEN_SEARCH_MCP_REPORT:reportPath};delete env.ELECTRON_RUN_AS_NODE;
const child=spawn(require('electron'),[entry],{cwd:desktop,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
let log='';const redact=s=>s.split(root).join('<project>').split(process.env.USERPROFILE??'__none__').join('<user>');
for(const stream of [child.stdout,child.stderr])stream.on('data',b=>{const s=redact(b.toString());log+=s;process.stdout.write(s);});
const timer=setTimeout(()=>child.kill(),90000);const code=await new Promise((ok,no)=>{child.once('exit',ok);child.once('error',no);});clearTimeout(timer);
await writeFile(join(data,'host.log'),log);
const report=JSON.parse(await readFile(reportPath,'utf8'));report.sourceHashes=sourceHashes;
report.sourceUnchangedDuringRun=(await Promise.all(Object.entries(sourceHashes).map(async([file,hash])=>createHash('sha256').update(await readFile(join(root,file))).digest('hex')===hash))).every(Boolean);
await writeFile(join(root,'scripts/search-engine-p0/mcp-report.json'),redact(JSON.stringify(report,null,2))+'\n');
console.log(JSON.stringify({result:report.result,checks:report.checks.length,failures:report.failures,sourceUnchangedDuringRun:report.sourceUnchangedDuringRun}));
process.exitCode=code||(report.result==='PASS'&&report.sourceUnchangedDuringRun?0:1);
