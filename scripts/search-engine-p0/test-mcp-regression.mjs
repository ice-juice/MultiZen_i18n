import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..'),desktop=join(root,'apps/desktop');
const require=createRequire(join(desktop,'package.json'));
const output=join(root,'scripts/search-engine-p0/.runtime');await mkdir(output,{recursive:true});
const report=join(output,'mcp-regression-vitest.json');
const files=['tests/automation-mcp.test.ts','tests/automation-profile-numbers.test.ts'];
const child=spawn(require('electron'),[join(desktop,'node_modules/vitest/vitest.mjs'),'run','--config','vitest.automation.config.ts','--maxWorkers=1','--reporter=default','--reporter=json',`--outputFile.json=${report}`,...files],{
  cwd:desktop,env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:['ignore','pipe','pipe'],
});
let outputText='';for(const stream of [child.stdout,child.stderr])stream.on('data',b=>{const s=b.toString().split(root).join('<project>');outputText+=s;process.stdout.write(s);});
const timer=setTimeout(()=>child.kill(),180000);const code=await new Promise((ok,no)=>{child.once('exit',ok);child.once('error',no);});clearTimeout(timer);
await writeFile(join(output,'mcp-regression.log'),outputText);process.exitCode=code??1;
