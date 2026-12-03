import { createRequire } from 'node:module';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import assert from 'node:assert/strict';
const require=createRequire(import.meta.url);
const production=require(resolve(process.argv[2])),profile=resolve(process.argv[3]),candidatesDirectory=resolve(process.argv[4]);
const report={checks:[]};
const prepare=()=>production.prepareCamoufoxSearch({},profile,join(profile,'source-removed','camoufox.exe'),{candidatesDirectory});
const candidate=await prepare();assert.ok(candidate.executablePath);
report.checks.push('fixed candidate usable without original source');
const directory=dirname(candidate.executablePath),child=relative(candidatesDirectory,directory);
assert.ok(child&&!child.startsWith('..')&&!isAbsolute(child),'Only task-owned explicit candidate directory');
const dependency=join(directory,'dependentlibs.list'),before=await readFile(dependency);
try {await rm(dependency);await assert.rejects(prepare,/SEARCH_ADOPTED_CANDIDATE_UNAVAILABLE/);report.checks.push('missing noncore dependency rejected');}
finally {await writeFile(dependency,before);}
const extra=join(directory,'multizen-unexpected-test-file');
try {await writeFile(extra,'probe');await assert.rejects(prepare,/SEARCH_ADOPTED_CANDIDATE_UNAVAILABLE/);report.checks.push('extra file rejected');}
finally {await rm(extra,{force:true});}
await prepare();report.checks.push('restored candidate verified');report.result='PASS';
await writeFile(join(dirname(profile),'integrity-report.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
