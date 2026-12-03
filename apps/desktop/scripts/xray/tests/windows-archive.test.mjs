/** Real Windows bsdtar on tiny owned fixtures; no browser downloads or install. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, writeFile, readFile, rm, access, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { tinyZip, tinyTarGz } from './tiny-archive-fixtures.mjs';

const source = fileURLToPath(new URL('../../../src/main/WindowsArchiveExtractor.ts', import.meta.url));
const require = createRequire(import.meta.url);
const compiled = await build({ entryPoints: [source], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
  plugins: [{ name: 'actual-installed-extract-zip', setup(builder) {
    builder.onResolve({ filter: /^extract-zip$/ }, () => ({ path: pathToFileURL(require.resolve('extract-zip')).href, external: true }));
  } }] });
const { windowsSystemTarPath, extractWindowsBrowserArchive } = await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].text).toString('base64'));
const execFileP = promisify(execFile);

test('the Windows extractor selects an explicit system executable, rejecting ambiguous roots', () => {
  assert.equal(windowsSystemTarPath('C:\\Windows'), 'C:\\Windows\\System32\\tar.exe');
  assert.equal(windowsSystemTarPath('D:/Windows'), 'D:\\Windows\\System32\\tar.exe');
  for (const root of ['', 'Windows', 'C:Windows', '\\\\server\\Windows', 'C:\\Windows\\..\\other', 'C:\\bad"root']) {
    assert.throws(() => windowsSystemTarPath(root), /absolute SystemRoot/);
  }
});

test('actual ZIP reader and system TGZ extractor preserve Unicode paths and original archive bytes', { skip: process.platform !== 'win32' }, async context => {
  const systemTar = windowsSystemTarPath();
  await access(systemTar);
  const stage = await mkdtemp(join(tmpdir(), 'multizen-system-tar-'));
  const originalPath = process.env.PATH;
  const marker = join(stage, 'unexpected-path-tar.txt');
  const poison = join(stage, 'PATH shadow');
  const entries = [['原始内容.txt', 'UTF-8 中文 archive bytes\n'], ['子目录/space file.txt', 'exact nested bytes\n']];
  const checks = [];
  try {
    await mkdir(poison);
    await writeFile(join(poison, 'tar.cmd'), '@echo off\r\necho PATH tar selected > "' + marker + '"\r\nexit /b 97\r\n');
    const version = (await execFileP(systemTar, ['--version'], { windowsHide: true })).stdout.trim();
    for (const [format, createFixture] of [['zip', tinyZip], ['tar.gz', tinyTarGz]]) {
      const archive = join(stage, '档案 ' + format + '.' + format + '.partial');
      const destination = join(stage, '解压 ' + format); await mkdir(destination);
      // Native Windows tar may itself crash when creating ZIP archives. Build
      // standards-based bytes with Node only, then exercise the real native
      // extractor on unchanged archives renamed through Node's wide API.
      const createdName = 'fixture-' + format + '.partial';
      const fixtureBytes = createFixture(entries);
      assert.deepEqual(createFixture(entries), fixtureBytes);
      await writeFile(join(stage, createdName), fixtureBytes);
      await rename(join(stage, createdName), archive);
      const originalBytes = await readFile(archive);
      assert.deepEqual(originalBytes, fixtureBytes);
      const originalSha256 = createHash('sha256').update(originalBytes).digest('hex');
      process.env.PATH = poison;
      const extracted = await extractWindowsBrowserArchive(archive, destination);
      process.env.PATH = originalPath;
      assert.deepEqual(extracted.commandArgs, format === 'zip' ? [] : ['-xzf', '-']);
      assert.ok(extracted.commandArgs.every(argument => /^[\x20-\x7e]+$/.test(argument) && !argument.includes(':')));
      assert.equal(extracted.extractor, format === 'zip' ? 'extract-zip' : 'windows-system-tar');
      assert.equal(extracted.childSpawned, format !== 'zip');
      assert.equal(extracted.transport, format === 'zip' ? 'node-unicode-filesystem' : 'seekable-stdin-with-unicode-cwd');
      assert.equal(extracted.inputSize, originalBytes.length); assert.equal(extracted.inputMetadataUnchanged, true);
      assert.deepEqual(await readFile(archive), originalBytes);
      assert.equal(extracted.childExitCode, format === 'zip' ? null : 0); assert.equal(extracted.cleanupConfirmed, true);
      for (const [name, text] of entries) assert.equal(await readFile(join(destination, name), 'utf8'), text);
      checks.push({ format, partialSuffix: true, exactFiles: entries.length, passed: true, archiveSha256BeforeAndAfter: originalSha256, ...extracted });
    }
    await assert.rejects(access(marker), { code: 'ENOENT' });
    const report = { status: 'PASS_WINDOWS_ARCHIVE_EXTRACTION', systemTar, version, systemTarFormats: ['tar.gz'],
      systemTarSha256: createHash('sha256').update(await readFile(systemTar)).digest('hex'),
      helperSha256: createHash('sha256').update(await readFile(source)).digest('hex'),
      fixtureGeneratorSha256: createHash('sha256').update(await readFile(new URL('./tiny-archive-fixtures.mjs', import.meta.url))).digest('hex'),
      fixtureCreation: 'deterministic Node ZIP-deflate and PAX-TGZ bytes', systemTarCreateInvocations: 0,
      poisonedPathIgnored: true, externalTarSelected: false, unicodePathsViaWideApis: true, asciiOnlyArguments: true, checks,
      scope: 'Tiny owned ZIP/tar.gz fixtures only; no browser payload, application launch or installation' };
    const evidence = fileURLToPath(new URL('../../../../../scripts/xray-cross-platform/m4/product/evidence/windows-system-tar.json', import.meta.url));
    await mkdir(resolve(evidence, '..'), { recursive: true }); await writeFile(evidence, JSON.stringify(report, null, 2) + '\n');
    context.diagnostic(JSON.stringify(report));
  } finally {
    if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
    // This exact mkdtemp result is the only recursive removal target.
    const suffix = relative(resolve(tmpdir()), resolve(stage));
    assert.ok(suffix.startsWith('multizen-system-tar-') && !suffix.includes('..'));
    await rm(stage, { recursive: true, force: true });
  }
});

test('bad archives and missing input fail with owned-child cleanup and leave original bytes intact', { skip: process.platform !== 'win32' }, async () => {
  const stage = await mkdtemp(join(tmpdir(), 'multizen-system-tar-errors-'));
  try {
    const destination = join(stage, '失败 测试'); await mkdir(destination);
    for (const format of ['zip', 'tar.gz']) {
      const archive = join(stage, '无效 档案.' + format + '.partial');
      const invalid = Buffer.from('This is deliberately not a valid archive.\0binary\xff', 'latin1');
      await writeFile(archive, invalid);
      await assert.rejects(extractWindowsBrowserArchive(archive, destination), error => {
        assert.match(error.message, format === 'zip' ? /central directory|zip|signature/i : /Windows system archive extraction failed/);
        assert.equal(error.cleanupConfirmed, true);
        assert.deepEqual(error.commandArgs, format === 'zip' ? [] : ['-xzf', '-']);
        assert.equal(error.childSpawned, format !== 'zip');
        return true;
      });
      assert.deepEqual(await readFile(archive), invalid);
    }
    await assert.rejects(extractWindowsBrowserArchive(join(stage, '不存在.zip.partial'), destination), { code: 'ENOENT' });
    // An error after ZIP entry processing starts must not advertise quiesced
    // writers or let the bootstrap delete partials under an unconfirmed write.
    const blocked = join(destination, 'occupied.txt'); await mkdir(blocked);
    const archive = join(stage, '输出 冲突.zip.partial');
    const original = tinyZip([['occupied.txt', 'must never overwrite a directory']]);
    await writeFile(archive, original);
    await assert.rejects(extractWindowsBrowserArchive(archive, destination), error => {
      assert.equal(error.extractor, 'extract-zip'); assert.equal(error.childSpawned, false);
      assert.equal(error.cleanupConfirmed, false); assert.equal(error.partialWritesMayRemain, true);
      return true;
    });
    assert.deepEqual(await readFile(archive), original);
  } finally {
    const suffix = relative(resolve(tmpdir()), resolve(stage));
    assert.ok(suffix.startsWith('multizen-system-tar-errors-') && !suffix.includes('..'));
    await rm(stage, { recursive: true, force: true });
  }
});
