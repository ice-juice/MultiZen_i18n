/** Read exact historical Git blobs; never switch refs or execute baseline code. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile, writeFile, mkdir, realpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify, parseArgs } from 'node:util';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASELINE, BASELINE_VERSION, LOCKED_ELECTRON, ordinaryGitEntry } from './contract.mjs';

const here = dirname(fileURLToPath(import.meta.url)), root = resolve(here, '../../../../..');
const require = createRequire(join(root, 'apps/desktop/package.json'));
const yaml = require('js-yaml'), execute = promisify(execFile), sha = bytes => createHash('sha256').update(bytes).digest('hex');
const FILES = ['package.json', '.yarnrc.yml', 'yarn.lock', 'apps/desktop/package.json', 'apps/desktop/electron-builder.yml',
  'apps/desktop/electron.vite.config.ts', 'apps/desktop/scripts/strip-workspace-symlinks.cjs', 'apps/desktop/scripts/prepare-xray.mjs',
  'scripts/automation-implementation/package-stage.mjs', 'apps/desktop/resources/xray/manifest.json',
  'apps/desktop/src/main/xray/VlessRuntimeService.ts', 'apps/desktop/src/main/AppNetwork.ts', 'apps/desktop/src/main/ProfileNetworkService.ts',
  'apps/desktop/src/main/index.ts', 'apps/desktop/src/main/proxySecrets.ts', 'apps/desktop/src/main/proxyGeo.ts',
  'packages/profile-manager/src/ProfileManager.ts', 'packages/profile-manager/src/ProxyCatalogStore.ts',
  'packages/profile-manager/src/VlessCatalog.ts', 'packages/profile-manager/src/XrayInstanceStore.ts',
  'packages/settings-store/src/index.ts', 'packages/settings-store/src/appProxy.ts', 'packages/types/src/network.ts'];
const PERSISTENCE = FILES.filter(name => name.startsWith('packages/') || name.endsWith('/proxySecrets.ts'));

export async function audit(repository, candidateRef) {
  repository = await realpath(repository);
  const git = async args => (await execute('git', args, { cwd: repository, encoding: 'buffer', windowsHide: true,
    timeout: 20000, maxBuffer: 16 * 1024 * 1024 })).stdout;
  const before = { head: (await git(['rev-parse', 'HEAD'])).toString().trim(), refsSha256: sha(await git(['for-each-ref', '--format=%(refname) %(objectname)'])) };
  assert.equal((await git(['rev-parse', '--show-object-format'])).toString().trim(), 'sha256');
  assert.equal((await git(['rev-parse', '--verify', BASELINE + '^{commit}'])).toString().trim(), BASELINE);
  const candidate = (await git(['rev-parse', '--verify', candidateRef + '^{commit}'])).toString().trim(); assert.match(candidate, /^[a-f0-9]{64}$/);
  const tree = await git(['ls-tree', '-rz', '--full-tree', BASELINE]);
  const entries = tree.toString().split('\0').filter(Boolean).map(line => {
    const tab = line.indexOf('\t'), [mode, type, object] = line.slice(0, tab).split(' '), path = line.slice(tab + 1);
    assert.equal(type, 'blob'); ordinaryGitEntry(mode, path); return { mode, object, path };
  });
  const blobs = {}, source = {};
  for (const name of FILES) {
    const bytes = await git(['cat-file', 'blob', BASELINE + ':' + name]); blobs[name] = bytes.toString('utf8');
    source[name] = { sha256: sha(bytes), gitBlob: entries.find(item => item.path === name).object, bytes: bytes.length };
  }
  const metadata = JSON.parse(blobs['apps/desktop/package.json']), config = yaml.load(blobs['apps/desktop/electron-builder.yml']), lock = yaml.load(blobs['yarn.lock']);
  assert.equal(metadata.version, BASELINE_VERSION); assert.equal(config.appId, 'com.multizen.desktop');
  assert.equal(lock['electron@npm:^33.2.0'].version, LOCKED_ELECTRON); assert.equal(lock['electron-builder@npm:^25.1.8'].version, '25.1.8');
  const findings = [];
  const evidence = (id, name, pattern, interpretation) => {
    const lines = blobs[name].split(/\r?\n/), matches = lines.flatMap((text, index) => pattern.test(text) ? [{ line: index + 1, text }] : []);
    assert.ok(matches.length, 'Required historical evidence disappeared: ' + id);
    findings.push({ id, source: name, sourceSha256: source[name].sha256, matches, interpretation });
  };
  evidence('PUBLIC_POSIX_BUILD', 'apps/desktop/package.json', /"build:(?:mac|linux)":/, 'Original POSIX entry is vite, workspace-link stripping and builder; it does not call Windows Xray preparation.');
  evidence('WINDOWS_PREPARER_NOT_PORTABLE', 'apps/desktop/scripts/prepare-xray.mjs', /csc\.exe|XrayHost\.exe|platform:x64/, 'This helper cannot prepare a native POSIX baseline and must not be invoked there.');
  evidence('WINDOWS_STAGE_NOT_PORTABLE', 'scripts/automation-implementation/package-stage.mjs', /robocopy\.exe|--arch=x64|--win|win-unpacked/, 'Original isolated package-stage is Windows-only; do not claim it is a POSIX build.');
  evidence('CONFIG_RUNTIME_AND_ARCH', 'apps/desktop/electron-builder.yml', /electronVersion:|appId:|identity:|arch:|x64/, 'Config pins 33.2.0 while the real old lock resolves Electron 33.4.11; Linux default target is x64. Any task config override must be explicit.');
  evidence('UNSUPPORTED_BEFORE_ASSET_IO', 'apps/desktop/src/main/xray/VlessRuntimeService.ts', /process\.platform !==|XRAY_PLATFORM_UNSUPPORTED|await this\.preflight\(\)|async restore|if \(i\.enabled\)|setEnabled\(id, true\)/,
    'On POSIX preflight rejects before resource reads/spawn; restore catches this without clearing persisted enabled intent. Runtime proof remains required.');
  evidence('UNREADY_ROUTE_REFUSAL', 'apps/desktop/src/main/xray/VlessRuntimeService.ts', /throw networkError\("XRAY_NOT_READY"\)/, 'inspect/acquire reject unavailable routes instead of synthesizing direct endpoints.');
  evidence('APP_SELECTION_PRESERVED', 'apps/desktop/src/main/AppNetwork.ts', /initializeAppProxy|if \(settings.appProxyMode === "xray"\)|unavailable = true|if \(unavailable\)/,
    'Initialization retains the saved Xray selection and blocks app operations when the old POSIX runtime is unavailable.');
  evidence('PUBLIC_IPC_AND_ISOLATION', 'apps/desktop/src/main/index.ts', /MULTIZEN_USER_DATA_DIR|uiHandle\("xray:(?:preflight|saveNode|action|list)|validateInstanceReady|await xrayRuntime.restore/,
    'Existing public IPC and opt-in task userData support same-directory A/B/A/B; no private handler or database patch is needed.');
  evidence('REAL_SECRET_SERVICE_REQUIRED', 'apps/desktop/src/main/proxySecrets.ts', /safeStorage|basic_text/, 'No plaintext fallback; same user/keyring identity must be proved by actual authenticated traffic after reopening.');
  evidence('ORDINARY_ROUTE_IS_INDEPENDENT', 'apps/desktop/src/main/ProfileNetworkService.ts', /mode === "profile"|mode===\"xray\"|async testSaved|source===\"xray\"/,
    'Ordinary profile proxy resolves independently; unsupported Xray/app/chain routes must fail before reaching controlled origin.');
  const persistence = [];
  for (const name of PERSISTENCE) persistence.push({ path: name, baselineSha256: source[name].sha256,
    candidateSha256: sha(await git(['cat-file', 'blob', candidate + ':' + name])) });
  const after = { head: (await git(['rev-parse', 'HEAD'])).toString().trim(), refsSha256: sha(await git(['for-each-ref', '--format=%(refname) %(objectname)'])) };
  assert.deepEqual(after, before, 'Repository HEAD/refs changed during read-only audit');
  return { schemaVersion: 1, status: 'PASS_READ_ONLY_GENUINE_BASELINE_AUDIT', baselineSourceCommit: BASELINE,
    candidateSourceCommit: candidate, objectFormat: 'sha256', sourceTreeSha256: sha(tree), regularSourceEntries: entries.length,
    repositoryBefore: before, repositoryAfter: after, headAndRefsUnchanged: true, source, findings,
    build: { version: metadata.version, originalConfigElectron: config.electronVersion, lockedElectron: LOCKED_ELECTRON,
      builder: lock['electron-builder@npm:^25.1.8'].version, sqlite: lock['better-sqlite3@npm:11.10.0'].version,
      macTarget: config.mac.target, linuxTarget: config.linux.target, originalAppId: config.appId, configuredMacIdentity: config.mac.identity },
    persistence: persistence.map(item => ({ ...item, byteIdentical: item.baselineSha256 === item.candidateSha256 })),
    baselineApplicationBuilt: false, applicationLaunched: false, roundtripExecuted: false,
    scope: 'Immutable historical source inspection only. Existing tracked source, lockfile, version, HEAD and refs are not changed; no POSIX A or compatibility PASS is claimed.' };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ strict: true, options: { repository: { type: 'string' }, candidate: { type: 'string' }, output: { type: 'string' } } });
  assert.ok(values.repository && values.candidate && values.output);
  const output = resolve(values.output); assert.ok(relative(here, output) && !relative(here, output).startsWith('..'));
  const report = await audit(values.repository, values.candidate);
  await mkdir(dirname(output), { recursive: true }); await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ status: report.status, source: report.baselineSourceCommit, candidate: report.candidateSourceCommit,
    findings: report.findings.length, samePersistenceFiles: report.persistence.filter(item => item.byteIdentical).length }));
}
