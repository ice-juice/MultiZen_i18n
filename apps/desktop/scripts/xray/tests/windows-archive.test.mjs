/** Actual maintained ZIP/TGZ readers, tiny owned fixtures, no application launch. */
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, writeFile, readFile, rm, access, rename, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { tinyZip, tinyTarGz } from './tiny-archive-fixtures.mjs';

const source = fileURLToPath(new URL('../../../src/main/WindowsArchiveExtractor.ts', import.meta.url));
const require = createRequire(import.meta.url);
const compiled = await build({ entryPoints: [source], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
  plugins: [{ name: 'actual-installed-readers', setup(builder) {
    builder.onResolve({ filter: /^(yauzl|tar)$/ }, args => ({ path: args.path === 'tar' ? import.meta.resolve('tar') : pathToFileURL(require.resolve(args.path)).href, external: true }));
  } }] });
const { extractWindowsBrowserArchive, assertWindowsArchiveExtractionIdle } = await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].text).toString('base64'));
const checks = [];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const versions = { tar: require('tar/package.json').version, yauzl: require('yauzl/package.json').version,
  extractZipYauzl: createRequire(require.resolve('extract-zip'))('yauzl/package.json').version };
const report = { status: 'RUNNING', runtime: { node: process.versions.node, electron: process.versions.electron ?? null,
  platform: process.platform, arch: process.arch }, dependencies: versions, checks,
  scope: 'Tiny owned archives only; no browser download, GUI/product launch, installation, system tar or locale change' };
const log = (caseName, phase, details = {}) => console.log(JSON.stringify({ caseName, phase, ...details }));

test('actual dependency graph uses pinned maintained readers and Node20-compatible tar', () => {
  assert.deepEqual(versions, { tar: '7.5.24', yauzl: '3.4.0', extractZipYauzl: '3.4.0' });
});

async function owned(caseName, fn) {
  const stage = await mkdtemp(join(tmpdir(), 'multizen-node-archive-'));
  let closed = false;
  const deadline = setTimeout(() => { log(caseName, 'TEST_WATCHDOG_EXPIRED'); process.exit(2); }, 20_000);
  log(caseName, 'start');
  try { const result = await fn(stage); closed = true; checks.push({ caseName, passed: true, ...result }); log(caseName, 'pass', result); }
  catch (error) { closed = error.cleanupConfirmed !== false; checks.push({ caseName, passed: false, error: error.message }); log(caseName, 'fail', { error: error.message }); throw error; }
  finally {
    clearTimeout(deadline);
    const suffix = relative(resolve(tmpdir()), resolve(stage));
    assert.ok(suffix.startsWith('multizen-node-archive-') && !suffix.includes('..'));
    if (closed) await rm(stage, { recursive: true, force: true });
  }
}

for (const [format, fixture, extractor] of [['zip', tinyZip, 'yauzl'], ['tar.gz', tinyTarGz, 'node-tar']]) {
  test(`${format}: real extraction preserves internal/external Unicode and original bytes`, { skip: process.platform !== 'win32' }, async () => owned(`${format}:unicode`, async stage => {
    const archive = join(stage, '档案 空格.' + format + '.partial'), output = join(stage, '解压 空格');
    await mkdir(output);
    const entries = [['原始内容.txt', 'UTF-8 中文 archive bytes\n'], ['子目录/space file.txt', 'exact nested bytes\n']];
    const bytes = fixture(entries); await writeFile(join(stage, 'fixture'), bytes); await rename(join(stage, 'fixture'), archive);
    const savedPath = process.env.PATH;
    let result;
    try { process.env.PATH = join(stage, 'nonexistent PATH'); result = await extractWindowsBrowserArchive(archive, output); }
    finally { if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath; }
    assert.equal(result.extractor, extractor); assert.equal(result.childSpawned, false);
    assert.deepEqual(result.commandArgs, []); assert.equal(result.transport, 'node-unicode-filesystem');
    assert.equal(result.childExitCode, null); assert.equal(result.cleanupConfirmed, true);
    assert.equal(result.filesWritten, 2); assert.equal(result.outputStreamsClosed, 2);
    assert.equal(result.inputSize, bytes.length); assert.equal(result.inputMetadataUnchanged, true);
    assert.deepEqual(await readFile(archive), bytes);
    for (const [name, text] of entries) assert.equal(await readFile(join(output, name), 'utf8'), text);
    assertWindowsArchiveExtractionIdle(output);
    return { archiveSha256BeforeAndAfter: sha(bytes), ...result };
  }));

  for (const fault of ['corrupt', 'missing', 'output-conflict-64KiB', 'traversal', 'absolute', 'ads', 'symlink', ...(format === 'tar.gz' ? ['hardlink'] : [])]) {
    test(`${format}: ${fault} rejects and actually closes owned IO`, { skip: process.platform !== 'win32' }, async () => owned(`${format}:${fault}`, async stage => {
      const archive = join(stage, '失败 档案.' + format + '.partial'), output = join(stage, '失败 输出'); await mkdir(output);
      let bytes;
      if (fault === 'corrupt') bytes = Buffer.from('not an archive\0\xff', 'latin1');
      else if (fault === 'output-conflict-64KiB') { bytes = fixture([['occupied.txt', 'x'.repeat(65536)]]); await mkdir(join(output, 'occupied.txt')); }
      else if (fault !== 'missing') {
        const name = { traversal: '../escape.txt', absolute: '/escape.txt', ads: 'safe.txt:stream' }[fault] ?? 'link.txt';
        const attributes = fault === 'symlink' ? { mode: 0o120777, type: '2', link: 'target.txt' }
          : fault === 'hardlink' ? { type: '1', link: 'target.txt' } : {};
        bytes = fixture([[name, fault.includes('link') ? '' : 'unsafe', attributes]], { unsafeNames: true });
      }
      if (bytes) await writeFile(archive, bytes);
      let failure;
      await assert.rejects(extractWindowsBrowserArchive(archive, output), error => {
        failure = error; assert.equal(error.cleanupConfirmed, true); assert.equal(error.childSpawned, false);
        assert.equal(error.filesWritten, error.outputStreamsClosed); return true;
      });
      if (bytes) assert.deepEqual(await readFile(archive), bytes);
      assertWindowsArchiveExtractionIdle(output);
      await assert.rejects(access(join(stage, 'escape.txt')), { code: 'ENOENT' });
      if (fault !== 'output-conflict-64KiB') assert.deepEqual(await readdir(output), []);
      // Immediate real retry proves no lingering writer/lease owns the partial.
      const retry = join(stage, '重试.' + format); await writeFile(retry, fixture([['重试.txt', 'retry succeeds']]));
      const result = await extractWindowsBrowserArchive(retry, output);
      assert.equal(result.cleanupConfirmed, true); assert.equal(await readFile(join(output, '重试.txt'), 'utf8'), 'retry succeeds');
      return { code: failure.code ?? null, error: failure.message, cleanupConfirmed: failure.cleanupConfirmed,
        filesWritten: failure.filesWritten, outputStreamsClosed: failure.outputStreamsClosed, retryPassed: true };
    }));
  }
}

after(async () => {
  if (process.platform !== 'win32') return;
  report.status = checks.length === 17 && checks.every(item => item.passed) ? 'PASS_WINDOWS_ARCHIVE_EXTRACTION' : 'FAIL_WINDOWS_ARCHIVE_EXTRACTION';
  report.helperSha256 = sha(await readFile(source));
  report.fixtureGeneratorSha256 = sha(await readFile(new URL('./tiny-archive-fixtures.mjs', import.meta.url)));
  report.testSha256 = sha(await readFile(fileURLToPath(import.meta.url)));
  // Historical checked-in reports must never become mutable test output: M6
  // derives D only from a clean exact B tree. CI already collects product-ci.
  const evidencePath = process.env.GITHUB_ACTIONS === 'true'
    ? '../../../../../scripts/xray-cross-platform/evidence/m4/product-ci/win32-x64/'
    : '../../../../../scripts/xray-cross-platform/m4/.runtime/windows-archive/';
  const base = fileURLToPath(new URL(evidencePath, import.meta.url));
  await mkdir(base, { recursive: true });
  const output = join(base, 'windows-system-tar.json'); // retained report name; no system tar is used
  await writeFile(output, JSON.stringify(report, null, 2) + '\n');
  await writeFile(join(base, `windows-archive-node${process.versions.node.split('.')[0]}.json`), JSON.stringify(report, null, 2) + '\n');
  log('suite', report.status, { cases: checks.length, ...report.runtime });
});
