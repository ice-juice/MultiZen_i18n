import { createRequire } from "node:module";
import { resolve, join } from "node:path";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { spawn, execFile } from "node:child_process";
const root=process.cwd(), require=createRequire(resolve("apps/desktop/package.json"));
const binary=process.argv[2] ?? "scripts/search-engine-p0/.runtime/ui-20261203T000053138Z-b09bd3a5/user-data/chromium/cloakbrowser/146.0.7680.177.5/chrome.exe";
const base=resolve(".xiaojiu/fingerprint-consistency");await mkdir(base,{recursive:true});
const output=await mkdtemp(join(base,"chromium-driver-"));
const buildDirectory=await mkdtemp(join(resolve("apps/desktop"),".fingerprint-acceptance-"));
await writeFile(join(buildDirectory,".gitignore"),"*\n");
const entry=join(buildDirectory,"acceptance.mjs");
await require("esbuild").build({entryPoints:[resolve("scripts/fingerprint-consistency/chromium-driver-acceptance.ts")],outfile:entry,format:"esm",platform:"node",target:"node20",bundle:true,packages:"external",
  banner:{js:`import {createRequire as _testCreateRequire} from 'node:module';const require=_testCreateRequire(${JSON.stringify(resolve("apps/desktop/package.json"))});`},
  alias:{"@multizen/settings-store":resolve("packages/settings-store/src/index.ts"),"@multizen/types":resolve("packages/types/src/index.ts"),"@multizen/profile-manager":resolve("packages/profile-manager/src/index.ts"),"@multizen/cdp-driver":resolve("packages/cdp-driver/src/index.ts"),"@multizen/browser-automation/execution":resolve("packages/browser-automation/src/execution/index.ts")},
  plugins:[{name:"isolate-companion",setup(build){build.onResolve({filter:/extensions\/companion$/},()=>({path:"companion",namespace:"identity-test"}));build.onLoad({filter:/.*/,namespace:"identity-test"},()=>({contents:"export function companionDir(){return null}"}));build.onResolve({filter:/^electron$/},()=>({path:"electron",namespace:"identity-electron"}));build.onLoad({filter:/.*/,namespace:"identity-electron"},()=>({contents:"export const app={isPackaged:false};export const net={};export const session={};"}));}}],logLevel:"warning"});
// The standalone bundle resolves external workspace dependencies from desktop.
const env={...process.env,ELECTRON_RUN_AS_NODE:"1",MULTIZEN_CHROMIUM_ACCEPTANCE_ROOT:output,MULTIZEN_CHROMIUM_ACCEPTANCE_BINARY:resolve(binary)};
const child=spawn(require("electron"),[entry],{env,windowsHide:true,stdio:["ignore","pipe","pipe"],cwd:root});
child.stdout.on("data",chunk=>process.stdout.write(chunk));child.stderr.on("data",chunk=>process.stderr.write(chunk));
const timer=setTimeout(()=>{
  // This is the task-owned validation process tree, never an installed app.
  if(process.platform==="win32"&&child.pid)execFile("taskkill",["/PID",String(child.pid),"/T","/F"],{windowsHide:true},()=>{});
  else child.kill();
},300000);
const code=await new Promise((done,reject)=>{child.once("exit",done);child.once("error",reject)});clearTimeout(timer);
console.log(JSON.stringify({report:join(output,"report.json"),exitCode:code}));process.exitCode=code===0?0:1;
