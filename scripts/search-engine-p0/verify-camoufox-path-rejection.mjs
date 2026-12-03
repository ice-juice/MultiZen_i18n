/** Exercise real resolver/prepare rejection with owned hardlinked engine fixtures. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..'),desktop=join(root,'apps/desktop');
const require=createRequire(join(desktop,'package.json'));
const data=join(root,'scripts/search-engine-p0/.runtime',`path-reject-${randomUUID()}`);await mkdir(data,{recursive:true});
const modulePath=join(data,'adapter.cjs');
await require('esbuild').build({entryPoints:[join(desktop,'src/main/search/camoufoxSearch.ts')],outfile:modulePath,bundle:true,platform:'node',format:'cjs',alias:{'@multizen/types':join(root,'packages/types/src/index.ts')},logLevel:'warning'});
const adapter=require(modulePath),id='152.0.4-beta.30-multizen-search-v1-b8536169c074f532a25c4c65fa2c3142481a038255df8eb12b5a42861930700e';
const source=join(root,'scripts/search-engine-p0/.runtime/production-candidates',id);
const candidateRoot=join(data,'x'.repeat(140),'candidates'),legacy=join(candidateRoot,id),profile=join(data,'profile');
async function hardlinkTree(source,target){await mkdir(target,{recursive:true});for(const entry of await readdir(source,{withFileTypes:true})){assert.ok(!entry.isSymbolicLink());if(entry.isDirectory())await hardlinkTree(join(source,entry.name),join(target,entry.name));else{assert.ok(entry.isFile());await link(join(source,entry.name),join(target,entry.name));}}}
await hardlinkTree(source,legacy);await mkdir(profile);
const marker=JSON.parse(await readFile(join(desktop,'.search-driver-tests/run-DxBLX5/profiles/a7b6b332-c3ba-49a1-84e9-a20efc34b9f8/engines/camoufox/multizen-search-adoption.json'),'utf8'));
const markerText=JSON.stringify(marker)+'\n';await writeFile(join(profile,'multizen-search-adoption.json'),markerText);
const expected={message:'SEARCH_CANDIDATE_PATH_TOO_LONG',errorCode:'SEARCH_CANDIDATE_PATH_TOO_LONG'};
await assert.rejects(adapter.resolveAdoptedCamoufoxSearchCandidate(profile,candidateRoot,{allowMissing:true}),expected);
await assert.rejects(adapter.prepareCamoufoxSearch({searchProviderManaged:true,searchProvider:'google'},profile,join(source,'camoufox.exe'),{candidatesDirectory:candidateRoot}),expected);
const unadopted=join(data,'unadopted');await mkdir(unadopted);
await assert.rejects(adapter.prepareCamoufoxSearch({searchProviderManaged:true,searchProvider:'bing'},unadopted,join(desktop,'release/network-acceptance/engines/camoufox/camoufox.exe'),{candidatesDirectory:candidateRoot}),expected);
assert.equal(await readFile(join(profile,'multizen-search-adoption.json'),'utf8'),markerText);
await assert.rejects(readFile(join(unadopted,'multizen-search-adoption.json')),{code:'ENOENT'});
assert.deepEqual(await readdir(candidateRoot),[id]);
const report={result:'PASS',checks:['resolver preserves specific path error','adopted prepare preserves specific path error','first adoption prepare rejects before marker or browser spawn','existing marker and legacy-only layout remain unchanged'],compactDependentListBytes:Buffer.byteLength(join(adapter.camoufoxSearchCandidateDirectory(candidateRoot,id),'dependentlibs.list'),'utf8'),candidateId:id,manifestHash:marker.manifestHash,browserStarts:0,boundary:'Actual production adapter, owned hardlinks only; no user data or source file writes.'};
await writeFile(join(root,'docs/audit/evidence/search-engine-user-fix/camoufox/path-rejection.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
