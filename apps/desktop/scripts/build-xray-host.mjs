/** Build only the native POSIX host. Windows C# remains in prepare-xray.mjs. */
import { parseArgs } from 'node:util';
import { chmod, lstat, mkdir, readFile, readdir } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { platform, release } from 'node:os';
import { inspectExecutable, platformKey, targetContract } from '../src/shared/xray/asset-contract.mjs';
import { executeBounded, publishNoReplace, reserveReceipt } from './xray/build-support.mjs';

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..'), project = resolve(desktop, '../..');
const sourceDirectory = join(desktop, 'resources/xray/host-posix');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function fail(code) { throw Object.assign(new Error(code), { errorCode: code }); }
function portable(value) { return String(value).split(project).join('<project>').split(project.replaceAll('\\', '/')).join('<project>'); }
async function checkedPath(path, missing = false) {
  const suffix = relative(project, resolve(path));
  if (!suffix || suffix === '..' || suffix.startsWith(`..${sep}`)) fail('XRAY_BUILD_PATH_INVALID');
  let cursor = project;
  for (const part of suffix.split(sep)) {
    cursor = join(cursor, part);
    try { if ((await lstat(cursor)).isSymbolicLink()) fail('XRAY_BUILD_PATH_INVALID'); }
    catch (e) { if (missing && e.code === 'ENOENT') return; throw e; }
  }
}
const execute = (command, args, options = {}) => executeBounded(command, args, { cwd: desktop, ...options });
let output, ownedReceipt, success, failed;
const receipt = { schemaVersion: 1, status: 'FAIL', scope: 'Native POSIX host build and version smoke only', startedAtUtc: new Date().toISOString(), attempts: [] };
try {
  const { values } = parseArgs({ strict: true, options: { platform: { type: 'string' }, arch: { type: 'string' }, output: { type: 'string' }, compiler: { type: 'string' } } });
  if (!['darwin', 'linux'].includes(values.platform) || !['x64', 'arm64'].includes(values.arch) || !values.output) fail('XRAY_ARGUMENT_INVALID');
  if (values.platform !== process.platform || values.arch !== process.arch) fail('XRAY_NATIVE_BUILD_REQUIRED');
  const target = platformKey(values.platform, values.arch), contract = targetContract(target);
  output = resolve(values.output);
  const expectedRoot = join(desktop, 'release/xray-staging'), parts = relative(expectedRoot, output).split(sep);
  if (parts.length !== 4 || !/^[a-zA-Z0-9_-]+$/.test(parts[0]) || parts[1] !== target || parts[2] !== 'host-build' || parts[3] !== 'xray-host') fail('XRAY_BUILD_PATH_INVALID');
  await checkedPath(output, true); await mkdir(dirname(output), { recursive: true, mode: 0o700 });
  const candidateReceipt = join(dirname(output), 'host-build-receipt.json');
  for (const candidate of [output, candidateReceipt]) {
    try { await lstat(candidate); fail('XRAY_BUILD_OUTPUT_EXISTS'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  ownedReceipt = await reserveReceipt(candidateReceipt);
  await ownedReceipt.write({ ...receipt, status: 'BUILDING' });
  const files = (await readdir(sourceDirectory)).filter(name => /\.(?:c|h)$/.test(name)).sort();
  if (!files.includes('main.c')) fail('XRAY_HOST_SOURCE_MISSING');
  receipt.sourceFiles = {};
  for (const name of files) { const path = join(sourceDirectory, name); await checkedPath(path); receipt.sourceFiles[name] = hash(await readFile(path)); }
  const sources = files.filter(name => name.endsWith('.c')).map(name => join(sourceDirectory, name));
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: dirname(output) };
  let compiler = values.compiler ?? 'cc', sdk = null;
  if (process.platform === 'darwin') {
    if (values.compiler) fail('XRAY_MAC_COMPILER_MUST_USE_XCRUN');
    const tool = await execute('/usr/bin/xcrun', ['--sdk', 'macosx', '--find', 'clang'], { env });
    const selectedSdk = await execute('/usr/bin/xcrun', ['--sdk', 'macosx', '--show-sdk-path'], { env });
    if ([tool, selectedSdk].some(result => result.code !== 0 || result.timedOut || result.overflow)) fail('XRAY_HOST_TOOLCHAIN_UNAVAILABLE');
    compiler = tool.stdout.trim(); sdk = selectedSdk.stdout.trim();
    if (!(await lstat(compiler)).isFile() && !(await lstat(compiler)).isSymbolicLink()) fail('XRAY_HOST_TOOLCHAIN_UNAVAILABLE');
    if (!(await lstat(sdk)).isDirectory() && !(await lstat(sdk)).isSymbolicLink()) fail('XRAY_HOST_TOOLCHAIN_UNAVAILABLE');
  }
  const compilerVersion = await execute(compiler, ['--version'], { env });
  if (compilerVersion.code !== 0 || compilerVersion.timedOut || compilerVersion.overflow) fail('XRAY_HOST_TOOLCHAIN_UNAVAILABLE');
  Object.assign(receipt, { target, buildNode: process.versions.node, os: { platform: platform(), release: release(), arch: process.arch },
    compiler: compilerVersion.stdout.trim().split('\n')[0], sdk, minimumMacOS: sdk ? '13.0' : null, environmentKeys: Object.keys(env).sort() });
  const temporary = `${output}.${randomUUID()}.building`;
  const common = ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror'];
  if (sdk) common.push('-D_DARWIN_C_SOURCE', '-isysroot', sdk, '-mmacosx-version-min=13.0', '-arch', process.arch === 'arm64' ? 'arm64' : 'x86_64');
  let linked = false;
  for (const linkage of process.platform === 'linux' ? ['static', 'dynamic'] : ['system']) {
    const args = [...common, ...(linkage === 'static' ? ['-static'] : []), ...sources, '-o', temporary];
    const result = await execute(compiler, args, { env });
    receipt.attempts.push({ linkage, argv: args.map(portable), exitCode: result.code, timedOut: result.timedOut, closeConfirmed: result.closeConfirmed, diagnostics: portable(result.stderr).slice(-16000) });
    if (result.timedOut) fail('XRAY_HOST_BUILD_TIMEOUT');
    if (result.overflow) fail('XRAY_HOST_BUILD_OUTPUT_LIMIT');
    if (result.code === 0 && !result.timedOut && !result.overflow) { receipt.linkage = linkage; linked = true; break; }
  }
  if (!linked) fail('XRAY_HOST_BUILD_FAILED');
  await chmod(temporary, 0o755);
  const bytes = await readFile(temporary); receipt.format = inspectExecutable(bytes, target);
  if (process.platform === 'linux') {
    const headers = await execute('readelf', ['--program-headers', temporary], { env });
    const dynamic = await execute('readelf', ['--dynamic', temporary], { env });
    const symbols = await execute('readelf', ['--version-info', temporary], { env });
    if ([headers, dynamic, symbols].some(r => r.code !== 0 || r.timedOut || r.overflow)) fail('XRAY_HOST_DEPENDENCY_AUDIT_FAILED');
    const interpreter = headers.stdout.match(/Requesting program interpreter:\s*([^\]]+)/)?.[1] ?? null;
    const needed = [...dynamic.stdout.matchAll(/\(NEEDED\).*\[([^\]]+)\]/g)].map(m => m[1]);
    const glibcVersions = [...new Set(symbols.stdout.match(/GLIBC_[0-9.]+/g) ?? [])].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    receipt.dependencies = { interpreter, needed, glibcVersions, maximumGlibcSymbolVersion: glibcVersions.at(-1) ?? null };
    if (receipt.linkage === 'static' && (interpreter || needed.length)) fail('XRAY_HOST_STATIC_LINK_MISMATCH');
  }
  const smoke = await execute(temporary, ['--version', '--json'], { env: {}, timeout: 5000 });
  if (smoke.code !== 0 || smoke.timedOut || smoke.overflow || smoke.stderr || smoke.stdout.length > 4096) fail('XRAY_HOST_VERSION_INVALID');
  let version; try { version = JSON.parse(smoke.stdout.trim()); } catch { fail('XRAY_HOST_VERSION_INVALID'); }
  if (version.hostProtocolVersion !== contract.hostProtocolVersion || version.entryProtocol !== contract.entryProtocol || version.platformKey !== target || !Array.isArray(version.modes) || !['serve', 'check'].every(mode => version.modes.includes(mode)) || !Array.isArray(version.capabilities) || !['prepared-identities', 'inspect'].every(capability => version.capabilities.includes(capability))) fail('XRAY_HOST_VERSION_INVALID');
  for (const name of files) if (hash(await readFile(join(sourceDirectory, name))) !== receipt.sourceFiles[name]) fail('XRAY_HOST_SOURCE_CHANGED');
  receipt.version = version; receipt.hostSha256 = hash(bytes); receipt.output = relative(project, output).split(sep).join('/');
  await ownedReceipt.assertOwned();
  await publishNoReplace(temporary, output); receipt.status = 'PASS';
  success = { status: receipt.status, target, linkage: receipt.linkage, hostSha256: receipt.hostSha256, version };
} catch (error) {
  receipt.errorCode = error.errorCode ?? 'XRAY_HOST_BUILD_FAILED'; receipt.errorType = error.name;
  failed = { status: 'FAIL', errorCode: receipt.errorCode, errorType: receipt.errorType }; process.exitCode = 1;
} finally {
  receipt.finishedAtUtc = new Date().toISOString();
  if (ownedReceipt) {
    try { await ownedReceipt.write(receipt); }
    catch (error) {
      success = null; process.exitCode = 1;
      failed = { status: 'FAIL', errorCode: error.errorCode ?? 'XRAY_BUILD_RECEIPT_WRITE_FAILED', errorType: error.name };
    } finally { await ownedReceipt.close(); }
  }
}
if (success) console.log(JSON.stringify(success));
else if (failed) console.error(JSON.stringify(failed));
