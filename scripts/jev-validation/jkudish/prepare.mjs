import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { dirname, resolve, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const option = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const worktree = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const cache = resolve(option('--cache') ?? resolve(worktree, '.jev-validation/jkudish'));
const source = resolve(cache, 'upstream');
const commit = 'cd425fac72927ac0ca762b8d63b2a1f9b1c236a7';
const repo = 'jkudish/jev-browser';
const files = ['package.json', 'LICENSE', 'src/library.ts', 'src/navigate.ts', 'src/lib.ts', 'src/password.ts', 'src/provider.ts', 'src/questions.ts'];
const hashes = {};
for (const file of files) {
  const response = await fetch(`https://raw.githubusercontent.com/${repo}/${commit}/${file}`, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw Error(`Source download failed (${response.status}): ${file}`);
  const body = Buffer.from(await response.arrayBuffer());
  const target = resolve(source, file);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, body);
  hashes[file] = createHash('sha256').update(body).digest('hex');
}
await writeFile(resolve(cache, 'source-manifest.json'), JSON.stringify({ repo, commit, hashes }, null, 2));
const npmCli = option('--npm-cli');
if (npmCli) {
  const child = spawn(process.execPath, [resolve(npmCli), 'install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund'], {
    cwd: source, stdio: 'inherit', windowsHide: true,
    env: { ...process.env, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1', JEV_BROWSER_SKIP_BROWSER_DOWNLOAD: '1' },
  });
  const code = await new Promise((resolveExit, reject) => { child.once('error', reject); child.once('exit', resolveExit); });
  if (code !== 0) throw Error(`Isolated dependency install exited ${code}`);
  const lock = await readFile(resolve(source, 'package-lock.json'));
  await writeFile(resolve(cache, 'dependency-lock-sha256.txt'), createHash('sha256').update(lock).digest('hex') + '\n');
} else {
  console.log('Source prepared. Install its dependencies in the cache with npm --ignore-scripts --omit=dev, or pass --npm-cli.');
}
