/** Reproduce extract-zip's error-path close using old/new yauzl in owned children. */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { tinyZip } from '../../../../apps/desktop/scripts/xray/tests/tiny-archive-fixtures.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const require = createRequire(join(root, 'apps/desktop/package.json'));
const variant = process.argv[2];
if (variant === 'old' || variant === 'modern') {
  const Module = require('node:module'), originalLoad = Module._load;
  const extractPath = require.resolve('extract-zip'), modernPath = require.resolve('yauzl');
  const oldPath = createRequire(extractPath).resolve('yauzl');
  const selectedPath = variant === 'old' ? oldPath : modernPath;
  const selected = require(selectedPath);
  const selectedVersion = JSON.parse(await readFile(join(dirname(selectedPath), 'package.json'), 'utf8')).version;
  if (selectedVersion !== (variant === 'old' ? '2.10.0' : '3.4.0')) {
    throw new Error('Historical regression probe requires isolated yauzl ' + (variant === 'old' ? '2.10.0' : '3.4.0')
      + '; the updated workspace must not be reported as the old dependency. Existing pre-update evidence is retained.');
  }
  Module._load = function(name, parent, ...rest) {
    if (name === 'yauzl' && parent?.filename === extractPath) return selected;
    return originalLoad.call(this, name, parent, ...rest);
  };
  const extract = require(extractPath); Module._load = originalLoad;
  const base = join(root, 'scripts/xray-cross-platform/m4/product/.runtime/zip-close-probe'); await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, variant + '-')), output = join(directory, 'output');
  await mkdir(join(output, 'occupied.txt'), { recursive: true });
  const archive = join(directory, 'output-conflict.zip'); await writeFile(archive, tinyZip([['occupied.txt', 'x'.repeat(65536)]]));
  const report = { variant, api: 'extract-zip@2.0.1', sourceSha256: createHash('sha256').update(await readFile(selectedPath)).digest('hex'),
    selectedYauzl: JSON.parse(await readFile(join(dirname(selectedPath), 'package.json'), 'utf8')).version,
    scope: 'Same real ZIP API and 64 KiB output-directory conflict; dependency substitution only inside this disposable diagnostic process',
    phases: [], entryStreamsClosed: 0, archiveClosed: false, status: 'RUNNING' };
  const timer = setTimeout(() => { report.status = 'PENDING_AFTER_2500MS'; console.log(JSON.stringify(report)); process.exit(2); }, 2500);
  let zipClosed;
  try {
    await extract(archive, { dir: output, onEntry(entry, zip) {
      report.phases.push('entry-started');
      zipClosed ??= new Promise(yes => zip.once('close', () => { report.archiveClosed = true; yes(); }));
      const open = zip.openReadStream.bind(zip);
      zip.openReadStream = (item, callback) => open(item, (error, stream) => {
        if (stream) stream.once('close', () => { report.entryStreamsClosed++; report.phases.push('entry-stream-closed'); });
        callback(error, stream);
      });
    } });
    report.status = 'UNEXPECTED_SUCCESS'; process.exitCode = 1;
  } catch(error) {
    report.phases.push('extraction-rejected'); report.errorCode = error.code;
    await zipClosed;
    report.status = report.archiveClosed && report.entryStreamsClosed === 1 ? 'REJECTED_AND_CLOSED' : 'CLOSE_UNCONFIRMED';
    if (report.status !== 'REJECTED_AND_CLOSED') process.exitCode = 1;
  }
  clearTimeout(timer); console.log(JSON.stringify(report));
} else {
  const currentOld = createRequire(require.resolve('extract-zip'))('yauzl/package.json').version;
  if (currentOld !== '2.10.0') throw new Error('This historical probe needs an isolated pre-update dependency tree; refusing to overwrite original regression evidence.');
  const cases = [];
  for (const name of ['old', 'modern']) {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), name], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', value => { stdout += value; }); child.stderr.on('data', value => { stderr += value; });
    const code = await new Promise((yes, no) => { child.once('error', no); child.once('close', yes); });
    cases.push({ childExitCode: code, result: stdout.trim() ? JSON.parse(stdout.trim().split('\n').at(-1)) : null, stderr: stderr.slice(-2000) });
  }
  const report = { status: cases[0].result?.status === 'PENDING_AFTER_2500MS' && cases[1].result?.status === 'REJECTED_AND_CLOSED' ? 'REPRODUCED_OLD_STREAM_CLOSE_BUG_AND_MODERN_FIX' : 'INVESTIGATE', cases };
  const output = join(root, 'scripts/xray-cross-platform/m4/product/evidence/zip-close-regression.json');
  await mkdir(dirname(output), { recursive: true }); await writeFile(output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
  if (report.status !== 'REPRODUCED_OLD_STREAM_CLOSE_BUG_AND_MODERN_FIX') process.exitCode = 1;
}
