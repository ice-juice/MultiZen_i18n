/** Real Windows bsdtar on tiny owned fixtures; no browser downloads or install. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const source = fileURLToPath(new URL('../../../src/main/WindowsArchiveExtractor.ts', import.meta.url));
const compiled = await build({ entryPoints: [source], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' });
const { windowsSystemTarPath, extractWindowsBrowserArchive } = await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].text).toString('base64'));
const execFileP = promisify(execFile);

test('the Windows extractor selects an explicit system executable, rejecting ambiguous roots', () => {
  assert.equal(windowsSystemTarPath('C:\\Windows'), 'C:\\Windows\\System32\\tar.exe');
  assert.equal(windowsSystemTarPath('D:/Windows'), 'D:\\Windows\\System32\\tar.exe');
  for (const root of ['', 'Windows', 'C:Windows', '\\\\server\\Windows', 'C:\\Windows\\..\\other', 'C:\\bad"root']) {
    assert.throws(() => windowsSystemTarPath(root), /absolute SystemRoot/);
  }
});

test('actual Windows tar extracts ZIP and tar.gz partial files with drive letters, Unicode and poisoned PATH', { skip: process.platform !== 'win32' }, async context => {
  const systemTar = windowsSystemTarPath();
  await access(systemTar);
  const stage = await mkdtemp(join(tmpdir(), 'multizen-system-tar-'));
  const originalPath = process.env.PATH;
  const marker = join(stage, 'unexpected-path-tar.txt');
  const input = join(stage, '原始 输入'), poison = join(stage, 'PATH shadow');
  const entries = [['原始内容.txt', 'UTF-8 中文 archive bytes\n'], ['子目录/space file.txt', 'exact nested bytes\n']];
  const checks = [];
  try {
    await mkdir(join(input, '子目录'), { recursive: true }); await mkdir(poison);
    for (const [name, text] of entries) await writeFile(join(input, name), text, 'utf8');
    await writeFile(join(poison, 'tar.cmd'), '@echo off\r\necho PATH tar selected > "' + marker + '"\r\nexit /b 97\r\n');
    const version = (await execFileP(systemTar, ['--version'], { windowsHide: true })).stdout.trim();
    for (const [format, createArgs] of [['zip', ['--format=zip', '-cf']], ['tar.gz', ['-czf']]]) {
      const archive = join(stage, '档案 ' + format + '.' + format + '.partial');
      const destination = join(stage, '解压 ' + format); await mkdir(destination);
      await execFileP(systemTar, [...createArgs, archive, '-C', input, '.'], { windowsHide: true });
      process.env.PATH = poison;
      await extractWindowsBrowserArchive(archive, destination);
      process.env.PATH = originalPath;
      for (const [name, text] of entries) assert.equal(await readFile(join(destination, name), 'utf8'), text);
      checks.push({ format, partialSuffix: true, exactFiles: entries.length, passed: true });
    }
    await assert.rejects(access(marker), { code: 'ENOENT' });
    const report = { status: 'PASS_NATIVE_WINDOWS_SYSTEM_TAR', systemTar, version,
      systemTarSha256: createHash('sha256').update(await readFile(systemTar)).digest('hex'),
      helperSha256: createHash('sha256').update(await readFile(source)).digest('hex'),
      poisonedPathIgnored: true, externalTarSelected: false, checks,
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
