import { readFile, writeFile, mkdir, cp, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const desktop = join(repo, 'apps/desktop');
const installer = process.argv.includes('--installer');
const reuseIndex = process.argv.indexOf('--reuse-stage');
const stage = reuseIndex >= 0 ? resolve(process.argv[reuseIndex + 1]) : join(desktop, 'release/automation-staging', randomUUID());
if (!stage.startsWith(join(desktop, 'release/automation-staging') + '\\') && !stage.startsWith(join(desktop, 'release/automation-staging') + '/')) throw Error('Stage must belong to this worktree');
const appDir = join(stage, 'app');
const output = join(stage, 'output', randomUUID());
await mkdir(appDir, { recursive: true });
const metadata = JSON.parse(await readFile(join(desktop, 'package.json'), 'utf8'));
metadata.dependencies = Object.fromEntries(Object.entries(metadata.dependencies).filter(([key]) => !key.startsWith('@multizen/')));
delete metadata.devDependencies; delete metadata.scripts;
await writeFile(join(appDir, 'package.json'), JSON.stringify(metadata, null, 2));
await cp(join(desktop, 'out'), join(appDir, 'out'), { recursive: true });
await cp(join(desktop, 'resources'), join(appDir, 'resources'), { recursive: true });
if (reuseIndex < 0) await run('robocopy.exe', [join(desktop, 'node_modules'), join(appDir, 'node_modules'), '/E', '/XJ', '/MT:16', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS',
  '/XD', join(desktop, 'node_modules/@multizen'), '/XF', '*.electron130-*'], desktop, true);
const electronVersion = JSON.parse(await readFile(join(desktop, 'node_modules/electron/package.json'), 'utf8')).version;
const sourceBinding = join(desktop, 'node_modules/better-sqlite3/build/Release/better_sqlite3.node');
const sourceBindingHash = createHash('sha256').update(await readFile(sourceBinding)).digest('hex');
const nativeModules = [];
{
  const stageRequire = createRequire(join(appDir, 'package.json'));
  const prebuild = stageRequire.resolve('prebuild-install/bin.js');
  const pending = [join(appDir, 'node_modules')];
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const child = join(directory, entry.name);
      if (entry.name === 'better-sqlite3') {
        // @types/better-sqlite3 has the same directory basename but is not a
        // native package. Never run its install tooling as if it were SQLite.
        const packageInfo = JSON.parse(await readFile(join(child, 'package.json'), 'utf8'));
        if (packageInfo.name !== 'better-sqlite3') continue;
        await run(process.execPath, [prebuild, '--runtime=electron', `--target=${electronVersion}`, '--arch=x64'], child);
        nativeModules.push({ name: packageInfo.name, version: packageInfo.version,
          sha256: createHash('sha256').update(await readFile(join(child, 'build/Release/better_sqlite3.node'))).digest('hex') });
      } else if (entry.name !== '.bin') pending.push(child);
    }
  }
}
if (!nativeModules.length) throw Error('Staged SQLite runtime was not prepared');
const config = {
  extends: join(desktop, 'electron-builder.yml'),
  electronVersion,
  electronDist: join(desktop, 'node_modules/electron/dist'),
  // Native preparation above operates only on copies. Do not let builder's
  // workspace discovery rebuild modules outside this staged application.
  npmRebuild: false,
  directories: { app: appDir, output, buildResources: join(repo, 'build') },
  win: { icon: join(repo, 'build/icon.png'), signAndEditExecutable: false,
    ...(installer ? { target: [{ target: 'nsis', arch: ['x64'] }], artifactName: '${productName}-${version}-windows-x64-setup.${ext}' } : {}) },
  ...(installer ? { nsis: { include: join(desktop, 'packaging/windows/x64.nsh'),
    installerLanguages: ['en_US', 'zh_CN', 'zh_TW'], displayLanguageSelector: true,
    runAfterFinish: false, deleteAppDataOnUninstall: false } } : {}),
  extraResources: [
    ...['tray', 'companion', 'linux'].map(name => ({ from: join(appDir, 'resources', name), to: name === 'linux' ? 'linux-sandbox' : name })),
    { from: join(repo, 'LICENSE'), to: 'LICENSE' },
  ],
};
const configPath = join(stage, 'packager.json');
await writeFile(configPath, JSON.stringify(config, null, 2));
// A normal NSIS pack runs afterPack and generates app-update.yml. Wrapping a
// --dir build with --prepackaged would skip that updater metadata step.
await run(process.execPath, [join(desktop, 'scripts/xray/entry.mjs'), 'package', '--target', 'win32-x64', '--config', configPath,
  '--output', output, '--skip-build', ...(installer ? [] : ['--dir']), '--publish', 'never'], desktop);
if (createHash('sha256').update(await readFile(sourceBinding)).digest('hex') !== sourceBindingHash) throw Error('Packaging changed a workspace native binding');
const executable = join(output, 'win-unpacked/MultiZen.exe');
const manifest = { createdAt: new Date().toISOString(), stage, appDir, output, executable, electronVersion,
  version: metadata.version,
  nativeModules,
  executableSha256: createHash('sha256').update(await readFile(executable)).digest('hex'),
  sourceSha256: createHash('sha256').update(await readFile(join(desktop, 'out/main/index.js'))).digest('hex'),
  boundary: 'Isolated Windows build; no installation or publishing. Native preparation runs only in staged copies, including reused stages; workspace Node test binaries remain unchanged.' };
if (installer) {
  const path = join(output, `MultiZen-${metadata.version}-windows-x64-setup.exe`);
  const bytes = await readFile(path);
  const updateConfig = await readFile(join(output, 'win-unpacked/resources/app-update.yml'), 'utf8');
  if (!/^provider: github\s*$/m.test(updateConfig) || !/^owner: ice-juice\s*$/m.test(updateConfig) || !/^repo: MultiZen_i18n\s*$/m.test(updateConfig))
    throw Error('Installer updater metadata does not point to the intended repository');
  manifest.installer = { path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), architecture: 'x64' };
  manifest.updateRepository = 'ice-juice/MultiZen_i18n';
}
await writeFile(join(desktop, 'release/automation-staging/latest.json'), JSON.stringify(manifest, null, 2));
console.log(JSON.stringify(manifest));

async function run(executable, args, cwd, robocopy = false) {
  await new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, windowsHide: true, stdio: 'inherit', env: { ...process.env, PATH: `${dirname(process.execPath)};${process.env.PATH ?? ''}` } });
    child.once('error', reject);
    child.once('exit', code => code === 0 || (robocopy && code < 8) ? resolve() : reject(new Error(`Packaging command failed (${code})`)));
  });
}
