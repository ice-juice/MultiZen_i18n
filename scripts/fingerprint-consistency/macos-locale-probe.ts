import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { probeChromiumNativeLocale, parseChromiumVersion, chromiumIdentityKernelKey } from '../../apps/desktop/src/main/chromiumIdentity';

const binary = resolve(process.argv[2]!);
const output = resolve(process.argv[3]!);
if (process.platform !== 'darwin') throw new Error('NATIVE_MAC_REQUIRED');
const contents = dirname(dirname(binary));
const metadata = await promisify(execFile)('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', join(contents,'Info.plist')]);
const version = parseChromiumVersion(metadata.stdout.trim());
if (!version) throw new Error('EXACT_BINARY_VERSION_REQUIRED');
const hash = createHash('sha256');
for await (const chunk of createReadStream(binary)) hash.update(chunk);
const binarySha256 = hash.digest('hex');
const kernelIdentity=await chromiumIdentityKernelKey(binary);
const resources: string[] = [];
async function inventory(path: string, depth: number): Promise<void> {
  if (depth > 8) return;
  for (const entry of await readdir(path, {withFileTypes:true})) {
    const child=join(path,entry.name);
    if (entry.isDirectory()) await inventory(child,depth+1);
    else if (entry.name.endsWith('.pak') || entry.name==='Chromium Framework' || entry.name==='icudtl.dat' || entry.name==='Info.plist')
      resources.push(relative(contents,child));
  }
}
await inventory(contents,0);
const report: Record<string,unknown> = {platform:process.platform,arch:process.arch,version,binarySha256,kernelIdentity,resources,
  scope:'Native isolated local-only locale probes; this report does not enable production platform support',observations:[]};
const observations: unknown[]=[];
for (const locale of ['en-US','de-DE','zh-CN']) {
  try {
    const evidence=await probeChromiumNativeLocale(binary,version,locale);
    const safeStartup=evidence.initialUrls?.length===1&&evidence.initialUrls[0]==='about:blank';
    observations.push({locale,status:safeStartup?'PASS':'UNEXPECTED_STARTUP_TARGETS',...evidence});
  } catch(error) {
    observations.push({locale,status:'FAIL',error:String(error),observations:(error as {nativeLocaleObservations?:unknown}).nativeLocaleObservations,initialUrls:(error as {initialUrls?:unknown}).initialUrls,nativeLaunch:(error as {nativeLaunch?:unknown}).nativeLaunch});
  }
}
report.observations=observations;
report.supportedLocales=observations.filter(row=>(row as {status:string}).status==='PASS').map(row=>(row as {locale:string}).locale);
report.requiredLocales=['en-US'];
report.status=(report.supportedLocales as string[]).includes('en-US')?'PASS_NATIVE_LOCALE_PROBE':'FAIL_NATIVE_LOCALE_PROBE';
await mkdir(dirname(output),{recursive:true});
await writeFile(output,JSON.stringify(report,null,2));
console.log(JSON.stringify(report,null,2));
if(report.status!=='PASS_NATIVE_LOCALE_PROBE')process.exitCode=1;
