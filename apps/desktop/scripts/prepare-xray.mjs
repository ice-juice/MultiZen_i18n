import { readFile,writeFile,mkdir,copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import extract from 'extract-zip';
const root=resolve(fileURLToPath(new URL('../',import.meta.url))), dir=resolve(root,'resources/xray');
const manifest=JSON.parse(await readFile(resolve(dir,'manifest.json'),'utf8'));
const hash=b=>createHash('sha256').update(b).digest('hex');
let valid=false;try{valid=hash(await readFile(resolve(dir,'xray.exe')))===manifest.executableSha256;}catch{}
if(!valid){
  const response=await fetch(manifest.url,{signal:AbortSignal.timeout(180000)});if(!response.ok)throw Error('Xray download failed');
  const archive=Buffer.from(await response.arrayBuffer());if(hash(archive)!==manifest.archiveSha256)throw Error('Xray archive integrity failed');
  const cache=resolve(root,'release/xray-build',manifest.version);await mkdir(cache,{recursive:true});await writeFile(resolve(cache,'core.zip'),archive);
  await extract(resolve(cache,'core.zip'),{dir:resolve(cache,'unpacked')});
  const binary=await readFile(resolve(cache,'unpacked/xray.exe'));if(hash(binary)!==manifest.executableSha256)throw Error('Xray binary integrity failed');
  await writeFile(resolve(dir,'xray.exe'),binary);
}
const compiler=resolve(process.env.WINDIR??'C:/Windows','Microsoft.NET/Framework64/v4.0.30319/csc.exe');
const build=spawnSync(compiler,['/nologo','/target:exe','/platform:x64','/optimize+',`/out:${resolve(dir,'XrayHost.exe')}`,resolve(dir,'XrayHost.cs')],{windowsHide:true,encoding:'utf8'});
if(build.status!==0)throw Error('Xray process host build failed: '+build.stdout+build.stderr);
await writeFile(resolve(dir,'host-integrity.json'),JSON.stringify({sha256:hash(await readFile(resolve(dir,'XrayHost.exe')))},null,2));
console.log('PASS pinned Xray executable and Windows Job Object host prepared');
