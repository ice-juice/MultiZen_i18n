import {createRequire} from "node:module";
import {resolve,join} from "node:path";
import {mkdir,mkdtemp,readFile,writeFile,lstat} from "node:fs/promises";
import {createHash,randomUUID} from "node:crypto";
import {spawn,execFile,execFileSync} from "node:child_process";
import {prepareAcceptanceFixtures} from "./acceptance-fixtures.mjs";

const root=process.cwd(),desktop=resolve("apps/desktop"),req=createRequire(join(desktop,"package.json"));
if(!process.env.MULTIZEN_EXTENSION_CHROME)throw Error("Set MULTIZEN_EXTENSION_CHROME to the tested Chromium executable.");
if(!process.env.MULTIZEN_EXTENSION_CRX_FIXTURE)throw Error("Set MULTIZEN_EXTENSION_CRX_FIXTURE to the pinned Dark Reader 4.9.135 CRX.");
const chromium=resolve(process.env.MULTIZEN_EXTENSION_CHROME),crx=resolve(process.env.MULTIZEN_EXTENSION_CRX_FIXTURE);
const expected="0b7857ae92fd3aeab4292bb755aa0f108de6b68bc12f18d0c87fe757cdd40a9d";
const info=await lstat(crx);if(!info.isFile()||info.isSymbolicLink()||info.size>150*1024*1024)throw Error("CRX fixture is not a bounded regular file");
const crxHash=createHash("sha256").update(await readFile(crx)).digest("hex");if(crxHash!==expected)throw Error("CRX fixture does not match the pinned version/hash; no substitution is allowed");
const out=resolve(".xiaojiu/ene",randomUUID().slice(0,8));await mkdir(out,{recursive:true});
const fixtures=await prepareAcceptanceFixtures(join(out,"fixtures"),{signed:false});
const input={out,chromium,crx,crxHash,fixtures,commit:execFileSync("git",["rev-parse","HEAD"],{cwd:root,encoding:"utf8",windowsHide:true}).trim()};await writeFile(join(out,"inputs.json"),JSON.stringify(input,null,2));
const build=await mkdtemp(join(desktop,".extension-native-extraction-"));await writeFile(join(build,".gitignore"),"*\n");const entry=join(build,"test.mjs");
const result=await req("esbuild").build({entryPoints:[resolve("scripts/extension-library/test-native-extraction.ts")],outfile:entry,bundle:true,platform:"node",format:"esm",target:"node20",packages:"external",metafile:true,
 alias:{"@multizen/types":resolve("packages/types/src/index.ts"),"@multizen/profile-manager":resolve("packages/profile-manager/src/index.ts")},
 banner:{js:`import {createRequire as __nativeRequire} from 'node:module';const require=__nativeRequire(${JSON.stringify(join(desktop,"package.json"))});`},
 plugins:[{name:"native-offline-network",setup(build){build.onResolve({filter:/^electron$/},()=>({path:"electron",namespace:"native-test"}));build.onLoad({filter:/.*/,namespace:"native-test"},()=>({contents:'export const net={request(){throw new Error("Web Store download outside pinned native extraction test")}};'}));}}],logLevel:"warning"});
const hashes={};for(const path of Object.keys(result.metafile.inputs)){if(path.startsWith("native-test:"))continue;hashes[path]=createHash("sha256").update(await readFile(resolve(path))).digest("hex");}await writeFile(join(out,"source-hashes.json"),JSON.stringify(hashes,null,2));
const child=spawn(req("electron"),[entry],{cwd:root,env:{...process.env,ELECTRON_RUN_AS_NODE:"1",MULTIZEN_EXTENSION_NATIVE_REPORT:out},windowsHide:true,stdio:["ignore","pipe","pipe"]});let log="";child.stdout.on("data",b=>{log+=b;process.stdout.write(b)});child.stderr.on("data",b=>{log+=b;process.stderr.write(b)});
const timer=setTimeout(()=>{if(child.pid)execFile("taskkill",["/PID",String(child.pid),"/T","/F"],{windowsHide:true},()=>{});},180000);const code=await new Promise((ok,no)=>{child.once("exit",ok);child.once("error",no)});clearTimeout(timer);await writeFile(join(out,"run.log"),log);console.log(JSON.stringify({exitCode:code,report:join(out,"report.json")}));process.exitCode=code===0?0:1;
