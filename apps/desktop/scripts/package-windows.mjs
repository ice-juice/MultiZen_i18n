/** Sequential Windows packages share one verified x64 payload. ARM64-compatible
 * means Windows 11 x64 emulation; it never cross-builds native ARM64 dependencies.
 * Existing workspace links are restored even when packaging fails.
 */
import { spawn } from 'node:child_process';
import { readFile, readdir, readlink, lstat, symlink, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Run this packaging workflow on Windows x64.');
const target = process.argv[2] ?? 'all';
if (!['all', 'x64', 'arm64-compat'].includes(target)) throw new Error('Target must be all, x64 or arm64-compat');
const targets = target === 'all' ? ['x64', 'arm64-compat'] : [target];
// Never rebuild over a directory the user might currently be running.
const buildOutput = `release/build-staging/${randomUUID()}`;
const buildConfig = join(root, buildOutput, 'packager.json');
await mkdir(dirname(buildConfig), { recursive: true });
await writeFile(buildConfig, JSON.stringify({ extends: join(root, 'electron-builder.yml'), directories: { output: buildOutput } }, null, 2));
const env = { ...process.env, PATH: `${dirname(process.execPath)};${process.env.PATH ?? ''}` };
async function run(script, args) {
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, script), ...args], { cwd: root, env, stdio: 'inherit', windowsHide: true });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Packaging stage exited ${code}: ${script}`)));
  });
}
const linkRoot = join(root, 'node_modules/@multizen');
const links = [];
for (const entry of await readdir(linkRoot)) {
  const path = join(linkRoot, entry);
  if (!(await lstat(path)).isSymbolicLink()) throw new Error('Refusing to remove a non-link workspace package');
  links.push({ name: entry, target: resolve(linkRoot, await readlink(path)) });
}
try {
  await run('scripts/prepare-xray.mjs', []);
  await run('node_modules/electron-vite/bin/electron-vite.js', ['build']);
  await run('scripts/strip-workspace-symlinks.cjs', []);
  await run('node_modules/electron-builder/cli.js', ['--config', buildConfig, '--win', '--x64', '--dir', '--publish', 'never']);
  for (const arch of targets) {
    await run('node_modules/electron-builder/cli.js', ['--config', `packaging/windows/${arch}.json`, '--win', '--x64', '--prepackaged', `${buildOutput}/win-unpacked`, '--publish', 'never']);
  }
  const manifest = { version: JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version, createdAt: new Date().toISOString(), payloadArchitecture: 'x64', unpacked: `${buildOutput}/win-unpacked`, installers: [] };
  for (const arch of targets) {
    const directory = join(root, 'release/installers', arch);
    const file = arch === 'x64' ? `MultiZen-${manifest.version}-windows-x64-setup.exe` : `MultiZen-${manifest.version}-windows11-arm64-x64compat-setup.exe`;
    {
      const data = await readFile(join(directory, file));
      manifest.installers.push({ file: `${arch}/${file}`, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), target: arch, nativeArm64: false });
    }
  }
  await writeFile(join(root, 'release/installers/manifest.json'), JSON.stringify(manifest, null, 2));
  await writeFile(join(root, 'release/installers/SHA256SUMS.txt'), manifest.installers.map(item => `${item.sha256}  ${item.file}`).join('\n') + '\n');
} finally {
  await mkdir(linkRoot, { recursive: true });
  for (const link of links) {
    const path = join(linkRoot, link.name);
    try {
      if (!(await lstat(path)).isSymbolicLink() || resolve(linkRoot, await readlink(path)).toLowerCase() !== link.target.toLowerCase()) {
        throw new Error('Workspace link changed during packaging; refusing to overwrite it');
      }
    }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await symlink(link.target, path, 'junction');
    }
  }
}
