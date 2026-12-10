/** Real filesystem and ZIP boundary checks; no browser or account state. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve, join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdir, mkdtemp, readFile, writeFile, access } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';

const root = process.cwd(), desktop = resolve('apps/desktop');
const require = createRequire(join(desktop, 'package.json'));
const out = resolve('.xiaojiu/efb', randomUUID().slice(0, 8));
await mkdir(out, { recursive: true });
const buildDir = await mkdtemp(join(desktop, '.extension-file-boundaries-'));
await writeFile(join(buildDir, '.gitignore'), '*\n');
const entry = join(buildDir, 'files.mjs');
const compiled = await require('esbuild').build({
  entryPoints: [resolve('apps/desktop/src/main/extensions/ExtensionFiles.ts')],
  outfile: entry, bundle: true, platform: 'node', format: 'esm', packages: 'external',
  target: 'node20', metafile: true,
  alias: { '@multizen/types': resolve('packages/types/src/index.ts') },
  banner: { js: `import {createRequire as __req} from 'node:module';const require=__req(${JSON.stringify(join(desktop, 'package.json'))});` },
});
const hashes = {};
for (const path of Object.keys(compiled.metafile.inputs)) hashes[path] = createHash('sha256').update(await readFile(resolve(path))).digest('hex');
await writeFile(join(out, 'source-hashes.json'), JSON.stringify(hashes, null, 2));
const api = await import(pathToFileURL(entry).href), AdmZip = require('adm-zip');
const report = { startedAt: new Date().toISOString(), checks: [], scope: 'Production ExtensionFiles with actual ZIP streams and Windows filesystem; browser storage long paths are a separate kernel limitation.' };
const test = async (name, run) => { try { const evidence = await run(); report.checks.push({ name, result: 'PASS', evidence }); } catch (error) { report.checks.push({ name, result: 'FAIL', error: String(error.stack ?? error) }); } };
const makeZip = async (name, files, transform) => {
  const zip = new AdmZip();
  for (const [path, bytes] of files) zip.addFile(path, Buffer.from(bytes));
  const path = join(out, name + '.zip');
  await writeFile(path, transform ? transform(zip) : zip.toBuffer());
  return path;
};
const rejectZip = async (name, files, transform) => {
  const file = await makeZip(name, files, transform);
  await assert.rejects(api.extractExtensionZip(file, join(out, name + '-stage')), /EXT_ARCHIVE_UNSAFE|EXT_LIMIT_EXCEEDED/);
};

await test('Chinese names, spaces and absolute paths longer than 260 characters roundtrip', async () => {
  const relative = ['中文 空格', ...Array.from({ length: 5 }, (_, n) => `segment${n}-${'p'.repeat(36)}`), '文件.txt'].join('/');
  const source = join(out, 'long-source', relative), destination = join(out, 'long-result');
  await mkdir(dirname(source), { recursive: true }); await writeFile(source, 'portable program data');
  assert.ok(source.length > 260);
  const hash = await api.fileDigest(source), zip = join(out, '中文 导出.zip');
  await api.writeExtensionZip(zip, [{ source, path: relative, expectedSha256: hash }]);
  await api.extractExtensionZip(zip, destination);
  assert.equal(await api.fileDigest(join(destination, relative)), hash);
  return { sourceLength: source.length, destinationLength: join(destination, relative).length, sha256: hash };
});
await test('Windows reserved names, alternate streams, absolute paths and excessive depth fail', async () => {
  for (const path of ['CON.txt', 'aux', 'x/NUL', 'COM1.log', 'x:stream', 'C:/outside', '/outside', '../outside', 'a\\b', 'a. /b', Array(26).fill('a').join('/')]) assert.equal(api.validExtensionPath(path), false, path);
  assert.equal(api.validExtensionPath('正常 目录/data.json'), true);
});
await test('Zip Slip cannot write outside its staging directory', async () => {
  await rejectZip('slip', [['ab/x', 'outside']], zip => {
    const bytes = zip.toBuffer(), from = Buffer.from('ab/x');
    for (let offset = 0; (offset = bytes.indexOf(from, offset)) >= 0; offset += from.length) Buffer.from('../x').copy(bytes, offset);
    return bytes;
  });
  await assert.rejects(access(join(out, 'x')));
});
await test('Case collisions are rejected', () => rejectZip('case', [['A.js', '1'], ['a.js', '2']]));
await test('Unicode normalization collisions are rejected', () => rejectZip('unicode', [['é.js', '1'], ['e\u0301.js', '2']]));
await test('File and directory prefix collisions are rejected', () => rejectZip('prefix', [['file', '1'], ['file/child', '2']]));
await test('Archive symbolic links are rejected before extraction', () => rejectZip('symlink', [['link', '../outside']], zip => {
  zip.getEntry('link').header.attr = (0o120777 << 16) >>> 0;
  return zip.toBuffer();
}));
await test('A shared extraction budget prevents nested cumulative overrun', async () => {
  const first = await makeZip('budget-a', [['a', '12345678901234567890']]);
  const second = await makeZip('budget-b', [['b', '12345678901234567890']]);
  const budget = { bytes: 0, files: 0, maxBytes: 1000, maxFiles: 1 };
  await api.extractExtensionZip(first, join(out, 'budget-a-stage'), budget);
  await assert.rejects(api.extractExtensionZip(second, join(out, 'budget-b-stage'), budget), /EXT_LIMIT_EXCEEDED/);
  assert.equal(budget.files, 2);
});
report.finishedAt = new Date().toISOString();
report.result = report.checks.every(check => check.result === 'PASS') ? 'PASS' : 'FAIL';
await writeFile(join(out, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ result: report.result, checks: report.checks, report: join(out, 'report.json') }));
process.exitCode = report.result === 'PASS' ? 0 : 1;
