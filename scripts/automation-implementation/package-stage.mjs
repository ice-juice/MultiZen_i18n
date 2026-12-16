import { readFile, writeFile, mkdir, cp, readdir, lstat, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const desktop = join(repo, 'apps/desktop');
const require = createRequire(join(desktop, 'package.json'));
const baseConfig = require('js-yaml').load(await readFile(join(desktop, 'electron-builder.yml'), 'utf8'));
const installer = process.argv.includes('--installer');
const reuseIndex = process.argv.indexOf('--reuse-stage');
const stage = reuseIndex >= 0 ? resolve(process.argv[reuseIndex + 1]) : join(desktop, 'release/automation-staging', randomUUID());
if (!stage.startsWith(join(desktop, 'release/automation-staging') + '\\') && !stage.startsWith(join(desktop, 'release/automation-staging') + '/')) throw Error('Stage must belong to this worktree');
const appDir = join(stage, 'app');
const outputIndex = process.argv.indexOf('--output-name');
const outputName = outputIndex < 0 ? 'output' : process.argv[outputIndex + 1];
if (!/^output(?:-[A-Za-z0-9._-]+)?$/.test(outputName ?? '')) throw Error('Invalid output directory name');
const output = outputIndex < 0 ? join(stage, outputName, randomUUID()) : join(stage, outputName);
await mkdir(appDir, { recursive: true });
const metadata = JSON.parse(await readFile(join(desktop, 'package.json'), 'utf8'));
// Local acceptance candidates need an explicit identity without changing the
// workspace/release version or overwriting another installer.
const versionIndex = process.argv.indexOf('--version');
if (versionIndex >= 0) {
  const candidateVersion = process.argv[versionIndex + 1];
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(candidateVersion ?? '')) throw Error('Invalid candidate version');
  metadata.version = candidateVersion;
}
metadata.dependencies = Object.fromEntries(Object.entries(metadata.dependencies).filter(([key]) => !key.startsWith('@multizen/')));
delete metadata.devDependencies; delete metadata.scripts;
await writeFile(join(appDir, 'package.json'), JSON.stringify(metadata, null, 2));
// Chunk filenames change between builds. A reused stage must not merge old
// compiled chunks into the new payload. Only replace this owned build copy;
// the source output and each versioned packaged output remain untouched.
const stagedOutput = join(appDir, 'out');
const stagedOutputInfo = await lstat(stagedOutput).catch(error => {
  if (error.code === 'ENOENT') return undefined;
  throw error;
});
if (stagedOutputInfo) {
  const canonicalStage = await realpath(stage);
  const canonicalOutput = await realpath(stagedOutput);
  if (!stagedOutputInfo.isDirectory() || stagedOutputInfo.isSymbolicLink()
    || canonicalOutput.toLowerCase() !== join(canonicalStage, 'app', 'out').toLowerCase()) throw Error('Unsafe staged build output');
  await rm(stagedOutput, { recursive: true });
}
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
  // electron-builder concatenates inherited arrays. Extending the base while
  // overriding extraResources copies the same destinations concurrently and
  // can fail with EBUSY (notably xray.exe). Resolve the base once, then replace
  // its resource list with this stage's explicit, unique destinations.
  ...baseConfig,
  extends: null,
  electronVersion,
  electronDist: join(desktop, 'node_modules/electron/dist'),
  // Native preparation above operates only on copies. Do not let builder's
  // workspace discovery rebuild modules outside this staged application.
  npmRebuild: false,
  directories: { app: appDir, output, buildResources: join(repo, 'build') },
  win: { ...baseConfig.win, icon: join(repo, 'build/icon.png'),
    ...(installer ? { target: [{ target: 'nsis', arch: ['x64'] }], artifactName: '${productName}-${version}-windows-x64-setup.${ext}' } : {}) },
  ...(installer ? { nsis: { ...baseConfig.nsis, include: join(desktop, 'packaging/windows/x64.nsh'),
    installerLanguages: ['en_US', 'zh_CN', 'zh_TW'], displayLanguageSelector: true,
    runAfterFinish: false, deleteAppDataOnUninstall: false } } : {}),
  extraResources: [
    { from: join(repo, 'build/icon.png'), to: 'icon.png' },
    { from: join(appDir, 'resources/search-source'), to: 'search-source' },
    { from: join(desktop, 'src/main/search/camoufoxSearchPatch.ts'), to: 'search-source/camoufoxSearchPatch.ts' },
    { from: join(repo, 'packages/types/src/search.ts'), to: 'search-source/search.ts' },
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
