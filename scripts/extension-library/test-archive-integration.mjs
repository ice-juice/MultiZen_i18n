import {createRequire} from "node:module";
import {resolve,join} from "node:path";
import {mkdir,mkdtemp,readFile,writeFile} from "node:fs/promises";
import {createHash,randomUUID} from "node:crypto";
import {spawn,execFile} from "node:child_process";
import {prepareAcceptanceFixtures} from "./acceptance-fixtures.mjs";

const root=process.cwd(),desktop=resolve("apps/desktop"),req=createRequire(join(desktop,"package.json"));
const out=resolve(".xiaojiu/eai",randomUUID().slice(0,8));await mkdir(out,{recursive:true});
const fixtures=await prepareAcceptanceFixtures(join(out,"fixtures"),{signed:true,mv3:true});
const build=await mkdtemp(join(desktop,".extension-archive-test-"));await writeFile(join(build,".gitignore"),"*\n");
const entry=join(build,"test.mjs");
const result=await req("esbuild").build({entryPoints:[resolve("scripts/extension-library/test-archive-integration.ts")],outfile:entry,bundle:true,platform:"node",format:"esm",target:"node20",packages:"external",metafile:true,
 alias:{"@multizen/types":resolve("packages/types/src/index.ts"),"@multizen/profile-manager":resolve("packages/profile-manager/src/index.ts")},
 banner:{js:`import {createRequire as __archiveRequire} from 'node:module';const require=__archiveRequire(${JSON.stringify(join(desktop,"package.json"))});`},
 plugins:[{name:"archive-offline-network",setup(build){build.onResolve({filter:/^electron$/},()=>({path:"electron",namespace:"archive-test"}));build.onLoad({filter:/.*/,namespace:"archive-test"},()=>({contents:'export const net={request(){throw new Error("Network access outside archive integration scope")}};'}));}}],logLevel:"warning"});
const hashes={};for(const path of Object.keys(result.metafile.inputs)){if(path.startsWith("archive-test:"))continue;hashes[path]=createHash("sha256").update(await readFile(resolve(path))).digest("hex");}
await writeFile(join(out,"source-hashes.json"),JSON.stringify(hashes,null,2));await writeFile(join(out,"fixtures.json"),JSON.stringify(fixtures,null,2));
const child=spawn(req("electron"),[entry],{cwd:root,env:{...process.env,ELECTRON_RUN_AS_NODE:"1",MULTIZEN_EXTENSION_ARCHIVE_REPORT:out},windowsHide:true,stdio:["ignore","pipe","pipe"]});
let log="";child.stdout.on("data",b=>{log+=b;process.stdout.write(b)});child.stderr.on("data",b=>{log+=b;process.stderr.write(b)});
const timer=setTimeout(()=>{if(child.pid)execFile("taskkill",["/PID",String(child.pid),"/T","/F"],{windowsHide:true},()=>{});},180000);
const code=await new Promise((ok,no)=>{child.once("exit",ok);child.once("error",no)});clearTimeout(timer);await writeFile(join(out,"run.log"),log);
console.log(JSON.stringify({exitCode:code,report:join(out,"report.json")}));process.exitCode=code===0?0:1;
