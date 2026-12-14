import {createRequire} from 'node:module';
import {resolve,join} from 'node:path';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
const root=process.cwd(),require=createRequire(resolve('apps/desktop/package.json'));
const build=await mkdtemp(join(resolve('apps/desktop'),'.fingerprint-locale-probe-'));
await writeFile(join(build,'.gitignore'),'*\n');
const entry=join(build,'probe.mjs');
await require('esbuild').build({entryPoints:[resolve('scripts/fingerprint-consistency/macos-locale-probe.ts')],outfile:entry,
  bundle:true,packages:'external',platform:'node',format:'esm',target:'node22'});
const output=resolve('artifacts/fingerprint-macos/locale-'+process.arch+'.json');
await mkdir(resolve('artifacts/fingerprint-macos'),{recursive:true});
const child=spawn(process.execPath,[entry,resolve(process.argv[2]),output],{cwd:root,stdio:'inherit',env:process.env});
const timeout=setTimeout(()=>child.kill('SIGKILL'),180000);
const code=await new Promise((done,reject)=>{child.once('exit',done);child.once('error',reject)});
clearTimeout(timeout);process.exitCode=code===0?0:1;
