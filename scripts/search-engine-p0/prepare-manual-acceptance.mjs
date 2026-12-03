/** Prepare six isolated profiles through the real packaged IPC. No browser is launched. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..'), desktop = join(root, 'apps/desktop');
const require = createRequire(join(desktop, 'package.json')), { _electron } = require('playwright-core');
const option = (name, fallback) => { const index = process.argv.indexOf(name); if (index < 0) return fallback; assert.ok(process.argv[index + 1] && !process.argv[index + 1].startsWith('--')); return resolve(process.argv[index + 1]); };
const manifestPath = option('--manifest'); assert.ok(manifestPath, 'Pass --manifest <frozen package manifest>');
assert.equal(process.platform, 'win32'); assert.equal(process.arch, 'x64');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const executable = isAbsolute(manifest.executable) ? manifest.executable : resolve(root, manifest.executable);
const portable = path => relative(root, path).split(sep).join('/');
const sha = value => createHash('sha256').update(value).digest('hex');
const hash = async path => { const digest = createHash('sha256'); for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 * 1024 })) digest.update(chunk); return digest.digest('hex'); };
const inside = (parent, child) => { const value = relative(resolve(parent), resolve(child)); return value !== '' && !isAbsolute(value) && value !== '..' && !value.startsWith(`..${sep}`); };
const reuseManual = option('--reuse-manual');
const runtime = reuseManual ?? join(root, 'scripts/search-engine-p0/.runtime', `manual-${randomUUID()}`), userData = join(runtime, 'user-data');
assert.ok(inside(join(root, 'scripts/search-engine-p0/.runtime'), runtime) && /^manual-[a-f0-9-]{36}$/.test(basename(runtime)), 'INVALID_MANUAL_RUNTIME');
const prior = reuseManual ? JSON.parse(await readFile(join(runtime, 'receipt.json'), 'utf8')) : undefined;
if (prior) { assert.equal(prior.result, 'PREPARED'); assert.equal(prior.profiles.length, 6); assert.ok(prior.profiles.every(profile => profile.browserStarted === false)); }
await mkdir(userData, { recursive: true });
const receipt = {
  schemaVersion: 1, preparedAt: new Date().toISOString(), result: 'PREPARING', checks: [], failures: [],
  manifest: portable(manifestPath), runtime: portable(runtime), userData: portable(userData), profiles: [],
  network: { appProxyMode: 'system', profileNetwork: { version: 1, mode: 'app' }, description: '六个新测试环境显式跟随应用网络；应用选择系统代理。未读取或复制既有环境的代理凭据。用户可在此独立实例的界面修改测试线路。' },
  manualAcceptance: { state: 'NOT_RUN', parallelIsolationState: 'NOT_RUN', nativeAddressBarInput: false, externalResultsVerified: false },
  handoff: { finalManifestConfirmation: 'PENDING', reason: 'Isolated profile preparation is not aggregate P4 acceptance.' },
  boundaries: ['Preparation uses actual packaged preload IPC, not forged readiness or direct database inserts.', 'No browser profile is launched and no native toolbar or global keyboard operation is performed.', 'Original profiles, engine caches and application installation are not modified.', 'Launcher only changes the new child process environment; no process-wide or persistent user environment setting is written.'],
};
let app, page;
const logs = [];
const clean = value => String(value).split(root).join('<project>').split(process.env.USERPROFILE ?? '__missing__').join('<user>');
const check = (name, detail = true) => { receipt.checks.push({ name, detail }); console.log(`PASS ${name}`); };
async function inventory(directory) {
  const files = {};
  async function walk(path) {
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      assert.ok(!entry.isSymbolicLink(), 'ENGINE_SOURCE_LINK_REJECTED');
      const file = join(path, entry.name);
      if (entry.isDirectory()) await walk(file);
      else { assert.ok(entry.isFile()); files[relative(directory, file).split(sep).join('/')] = await hash(file); }
    }
  }
  await walk(directory); return files;
}
const sorted = object => Object.fromEntries(Object.entries(object).sort(([a], [b]) => a.localeCompare(b, 'en')));
async function copyVerified(source, destination, expected, name) {
  assert.ok(inside(userData, destination));
  console.log(`STAGE copy ${name}`);
  await cp(source, destination, { recursive: true, force: false, errorOnExist: true });
  assert.deepEqual(sorted(await inventory(destination)), sorted(expected), `${name}: copied file tree mismatch`);
  check(`${name}: independent copied cache matches all expected file hashes`, { files: Object.keys(expected).length });
}

const manualClosingGuidance = `完成六个环境的单项首次/重启验证后，进行并行地址栏隔离验证：

1. 同时手工启动环境 1（Chromium Google）和 2（Chromium Bing）。交替在 1、2、1、2 的真实地址栏输入不同关键词，例如“parallel A 中文 空格 & +”“parallel B 中文 空格 & +”“parallel A 再查 中文 & +”“parallel B 再查 中文 & +”。记录每次最终网址与页面分类，确认各自始终使用所选提供者，查询没有串到另一个环境。
2. 关闭环境 1，保持环境 2 运行。在 2 的真实地址栏输入“parallel B 保持 中文 & +”，记录它仍能使用 Bing 查询的最终网址和页面结果。完成后关闭环境 2。
3. 对环境 4（Camoufox Google）和 5（Camoufox Bing）重复上述交替查询，再关闭 4、确认 5 仍可继续查询。记录两组结果；网站验证、网络错误或持续加载单独说明，不能据此声称正常结果页已通过。

可以直接用文字回复，无需编辑 JSON。例如：“环境 1：首次网址……，页面为正常结果；重启后网址……，页面为……；网络线路……”；并行组回复：“1/2：交替查询各自网址……；关闭 1 后，2 的网址……、页面……；4/5 同样记录……”。单项首次与重启后的网址分别保留，不能用后一次覆盖前一次。

results-template.json 只是可选记录模板，含六项单项及两组 parallelIsolation。准备时所有搜索、并行隔离与关闭后继续查询项目均为 NOT_RUN。已有自动验证不能替代这些真实地址栏及正常结果页证据。本目录保留全部独立测试数据，关闭主界面即可退出这份准备实例。`;

function manualResultsTemplate(version, profiles) {
  return {
    schemaVersion: 2, candidateVersion: version, query: 'multizen 中文 空格 & + search validation',
    results: profiles.map(profile => ({ profileId: profile.id, profileNumber: profile.profileNumber, profileName: profile.name,
      engine: profile.engine, provider: profile.provider, firstSearch: 'NOT_RUN', restartSearch: 'NOT_RUN',
      firstFinalUrl: '', restartFinalUrl: '', firstResultPageClassification: 'NOT_RUN', restartResultPageClassification: 'NOT_RUN',
      networkNotes: 'profile=app; appProxyMode=system', notes: '' })),
    parallelIsolation: ['cloakbrowser', 'camoufox'].map(engine => {
      const first = profiles.find(profile => profile.engine === engine && profile.provider === 'google');
      const second = profiles.find(profile => profile.engine === engine && profile.provider === 'bing');
      return {
        engine, state: 'NOT_RUN', profileIds: [first.id, second.id], profileNumbers: [first.profileNumber, second.profileNumber],
        queries: [[first, 'parallel A 中文 空格 & +'], [second, 'parallel B 中文 空格 & +'],
          [first, 'parallel A 再查 中文 & +'], [second, 'parallel B 再查 中文 & +']]
          .map(([profile, query]) => ({ profileId: profile.id, profileNumber: profile.profileNumber, provider: profile.provider,
            query, state: 'NOT_RUN', finalUrl: '', resultPageClassification: 'NOT_RUN' })),
        afterClose: { closedProfileId: first.id, closedProfileNumber: first.profileNumber, remainingProfileId: second.id,
          remainingProfileNumber: second.profileNumber, query: 'parallel B 保持 中文 & +', state: 'NOT_RUN', finalUrl: '', resultPageClassification: 'NOT_RUN' },
        networkNotes: 'profile=app; appProxyMode=system', notes: '',
      };
    }),
  };
}

try {
  assert.equal(await hash(executable), manifest.executableSha256);
  const asarFile = join(dirname(executable), 'resources/app.asar'), asarHash = await hash(asarFile);
  const asar = require('@electron/asar');
  assert.equal(sha(asar.extractFile(asarFile, join('out', 'main', 'index.js'))), manifest.sourceSha256);
  const packageInfo = JSON.parse(asar.extractFile(asarFile, 'package.json'));
  assert.equal(packageInfo.version, manifest.version);
  receipt.artifact = { version: manifest.version, executable: portable(executable), executableSha256: manifest.executableSha256, asar: portable(asarFile), asarSha256: asarHash, mainSha256: manifest.sourceSha256 };
  check('fixed packaged application matches manifest', receipt.artifact);

  if (prior) {
    const snapshot = join(runtime, `before-rebind-${prior.artifact.version}-${randomUUID()}`);
    await mkdir(snapshot);
    for (const file of ['receipt.json', 'launcher.json', 'start.ps1', 'manual-instructions.md', 'results-template.json']) await cp(join(runtime, file), join(snapshot, file), { errorOnExist: true, force: false });
    receipt.previousPreparation = { version: prior.artifact.version, receipt: portable(join(snapshot, 'receipt.json')), reusedProfiles: true };
    const manualResults = JSON.parse(await readFile(join(runtime, 'results-template.json'), 'utf8'));
    assert.ok(manualResults.results.every(result => result.firstSearch === 'NOT_RUN' && result.restartSearch === 'NOT_RUN'), 'MANUAL_RESULTS_ALREADY_ENTERED');
    assert.ok(!manualResults.parallelIsolation || manualResults.parallelIsolation.every(group => group.state === 'NOT_RUN'
      && group.queries.every(query => query.state === 'NOT_RUN') && group.afterClose.state === 'NOT_RUN'), 'MANUAL_PARALLEL_RESULTS_ALREADY_ENTERED');
  }

  const cloakCache = prior ? join(userData, 'chromium/cloakbrowser') : option('--cloak-cache', join(process.env.APPDATA, 'MultiZen/chromium/cloakbrowser'));
  const originalRoot = option('--camoufox-root', join(desktop, 'release/network-acceptance/engines/camoufox'));
  const candidateManifestFile = option('--candidate-manifest', join(root, 'docs/audit/evidence/search-engine-p2/camoufox/candidate-manifest.json'));
  const candidateManifestText = await readFile(candidateManifestFile, 'utf8'), candidate = JSON.parse(candidateManifestText);
  assert.match(candidate.candidateId, /^152\.0\.4-beta\.30-multizen-search-v1-[a-f0-9]{64}$/);
  const candidateRoot = option('--candidate-root', join(root, 'scripts/search-engine-p0/.runtime/production-candidates', candidate.candidateId));
  assert.equal(sha(await readFile(join(candidateRoot, 'multizen-search-candidate.json'))), sha(candidateManifestText));
  const currentText = await readFile(join(cloakCache, 'current.json'), 'utf8'), current = JSON.parse(currentText);
  assert.equal(current.version, '146.0.7680.177.5'); assert.equal(current.binaryRelative, 'chrome.exe');
  const cloakVersion = join(cloakCache, current.version);
  assert.ok(inside(await realpath(cloakCache), await realpath(cloakVersion)));
  const known = { 'chrome.exe': '03f53661a5c47e7b0a661bee2bce8a0d302b7a60834c328df417561fa0636d80', 'chrome.dll': 'ed7009a70d76fa4da222a5b37c34012d77fcc04092ef8df5fb572062940fa4dd', 'resources.pak': '0c8ae2a6c432f088dc995efc6023eb31f4f665475b14a187fed8fda12e9d19b6' };
  if (prior) {
    console.log('STAGE recheck existing manual cache identities without copying');
    assert.equal(prior.engines.camoufox.candidateId, candidate.candidateId);
    assert.equal(prior.engines.camoufox.manifestSha256, sha(candidateManifestText));
    for (const [file, expected] of Object.entries(known)) assert.equal(await hash(join(cloakVersion, file)), expected);
    const ownCandidate = join(userData, 'camoufox-search-candidates', candidate.candidateId);
    assert.equal(await hash(join(ownCandidate, 'multizen-search-candidate.json')), sha(candidateManifestText));
    for (const file of ['camoufox.exe', 'xul.dll', 'omni.ja', 'distribution/policies.json']) {
      assert.equal(await hash(join(userData, 'camoufox', file)), candidate.sourceFiles[file]);
      assert.equal(await hash(join(ownCandidate, file)), candidate.candidateFiles[file]);
    }
    receipt.engines = prior.engines;
    check('rebind retains previously fully verified caches and rechecks current core and manifest identities');
  } else {
  console.log('STAGE hash read-only CloakBrowser source');
  const cloakFiles = await inventory(cloakVersion);
  for (const [file, expected] of Object.entries(known)) assert.equal(cloakFiles[file], expected, 'CLOAK_SOURCE_UNVERIFIED');
  const cloakDestination = join(userData, 'chromium/cloakbrowser');
  await mkdir(cloakDestination, { recursive: true });
  await copyVerified(cloakVersion, join(cloakDestination, current.version), cloakFiles, 'CloakBrowser');
  assert.equal(await readFile(join(cloakCache, 'current.json'), 'utf8'), currentText, 'CLOAK_METADATA_CHANGED_DURING_COPY');
  await writeFile(join(cloakDestination, 'current.json'), currentText);
  await copyVerified(originalRoot, join(userData, 'camoufox'), candidate.sourceFiles, 'Camoufox original');
  await copyVerified(candidateRoot, join(userData, 'camoufox-search-candidates', candidate.candidateId), { ...candidate.candidateFiles, 'multizen-search-candidate.json': sha(candidateManifestText) }, 'Camoufox fixed search candidate');
  receipt.engines = {
    cloakbrowser: { version: current.version, files: Object.keys(cloakFiles).length, sourceFileSetSha256: sha(JSON.stringify(sorted(cloakFiles))), keyHashes: known },
    camoufox: { version: candidate.baseVersion, files: Object.keys(candidate.sourceFiles).length, candidateId: candidate.candidateId, recipeHash: candidate.recipeHash, manifestSha256: sha(candidateManifestText) },
  };
  await writeFile(join(runtime, 'engine-files.json'), JSON.stringify({ cloakbrowser: cloakFiles, camoufoxOriginal: candidate.sourceFiles, camoufoxCandidate: candidate.candidateFiles }, null, 2));
  }
  const settings = { uiLanguage: 'zh-CN', startupInitialized: true, closeToTray: false, autoUpdate: false, engineAutoUpdate: false, usageReporting: false, mcpHttpEnabled: false,
    browserEngine: 'cloakbrowser', defaultSearchProvider: 'google', appProxyMode: 'system', appProxyUrl: '', appProxyId: '', appXrayInstanceId: '' };
  if (!prior) await writeFile(join(userData, 'settings.json'), JSON.stringify(settings, null, 2));
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: userData, MULTIZEN_NO_TELEMETRY: '1' };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'MULTIZEN_SKIP_ENGINE_BOOTSTRAP', 'CAMOUFOX_INSTALL_DIR', 'MULTIZEN_STARTUP_TEST_NAME']) delete env[key];
  console.log('STAGE open isolated actual package and wait for real cached bootstrap');
  app = await _electron.launch({ executablePath: executable, cwd: dirname(executable), args: [], env, timeout: 60000 });
  app.process().stdout?.on('data', value => logs.push(clean(value))); app.process().stderr?.on('data', value => logs.push(clean(value)));
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), true);
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), userData);
  page = await app.firstWindow(); page.setDefaultTimeout(30000);
  await page.waitForFunction(() => !!window.multizen?.profiles?.searchState);
  await page.waitForFunction(async () => (await window.multizen.chromium.status()).kind === 'ready', null, { timeout: 90000 });
  const bootstrap = await page.evaluate(() => window.multizen.chromium.status());
  assert.ok(inside(userData, bootstrap.binaryPath)); assert.equal(bootstrap.version, current.version);
  assert.equal((await page.evaluate(() => window.multizen.profiles.list())).length, prior ? 6 : 0);
  const actualSettings = await page.evaluate(() => window.multizen.settings.get());
  for (const [key, value] of Object.entries(settings)) assert.deepEqual(actualSettings[key], value, `SETTINGS_MISMATCH:${key}`);
  check('actual package uses only isolated userData, real cached readiness and explicit system-app network');
  for (const [engine, label] of [['cloakbrowser', 'Chromium'], ['camoufox', 'Camoufox']]) {
    for (const [provider, name] of [['google', 'Google'], ['bing', 'Bing'], ['duckduckgo', 'DuckDuckGo']]) {
      const input = { name: `人工搜索验收 ${label} ${name}`, engine, searchProvider: provider, startUrl: 'about:blank', network: { version: 1, mode: 'app' }, tags: ['search-manual-acceptance'] };
      const created = prior ? prior.profiles.find(profile => profile.engine === engine && profile.provider === provider)
        : await page.evaluate(input => window.multizen.profiles.create(input), input);
      assert.ok(created, 'PREVIOUS_PROFILE_MISSING');
      const reread = await page.evaluate(id => window.multizen.profiles.get(id), created.id);
      const status = await page.evaluate(id => window.multizen.profiles.searchState(id), created.id);
      assert.equal(reread.name, input.name); assert.equal(reread.engine, engine); assert.equal(reread.searchProvider, provider);
      assert.equal(reread.searchProviderManaged, true); assert.equal(reread.startUrl, 'about:blank'); assert.deepEqual(reread.network, input.network);
      assert.ok(inside(userData, reread.dataDir)); assert.equal(status.isRunning, false); assert.equal(status.application.state, 'pending');
      receipt.profiles.push({ id: reread.id, profileNumber: reread.profileNumber, name: reread.name, engine, provider, startUrl: reread.startUrl, network: reread.network, dataDir: portable(reread.dataDir), createdBy: 'actual-package-preload-IPC', browserStarted: false });
    }
  }
  const listed = await page.evaluate(() => window.multizen.profiles.list());
  assert.equal(listed.length, 6); assert.ok(listed.every(profile => !profile.isRunning));
  check(prior ? 'new fixed package rereads the same six profiles through actual IPC without recreating them'
    : 'six explicit engine/provider/about:blank/system-app profiles are created and reread through actual IPC', { count: receipt.profiles.length, browserLaunches: 0 });
  // FirstRun has no skip action; its only completion action creates a profile.
  // Initialize only this test directory's two UI keys so the manual entry does
  // not make the user create an unrelated seventh profile. This is fixture
  // preparation, explicitly not an onboarding UI acceptance claim.
  const initialUi = await page.evaluate(() => ({ onboarded: localStorage.getItem('multizen.ui.onboarded'), section: localStorage.getItem('multizen.ui.section') }));
  await page.evaluate(() => {
    localStorage.setItem('multizen.ui.onboarded', JSON.stringify(true));
    localStorage.setItem('multizen.ui.section', JSON.stringify('profiles'));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.multizen?.profiles?.searchState);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 1000));
  for (const profile of receipt.profiles) await page.getByText(profile.name, { exact: true }).first().waitFor({ state: 'visible' });
  assert.equal((await page.evaluate(() => window.multizen.profiles.list())).length, 6);
  const screenshot = join(runtime, `main-list-${manifest.version}.png`);
  await page.screenshot({ path: screenshot });
  receipt.preparationUi = { method: 'test-directory local initialization', keys: ['multizen.ui.onboarded', 'multizen.ui.section'], prior: initialUi,
    onboardingUiAcceptance: false, extraProfileCreated: false, mainListVisible: true, visibleProfileNames: receipt.profiles.map(profile => profile.name), screenshot: portable(screenshot) };
  check('manual entry opens its real main list with exactly the six prepared profiles', receipt.preparationUi);
  await app.close(); app = undefined; page = undefined;
  check('preparation application closed; no test browser was launched');
  assert.equal(await hash(executable), manifest.executableSha256); assert.equal(await hash(asarFile), asarHash);
  const launcherFiles = [
    { path: portable(executable), sha256: manifest.executableSha256 },
    { path: portable(asarFile), sha256: asarHash },
    { path: portable(join(dirname(executable), 'resources/search-source/camoufoxSearchPatch.ts')), sha256: await hash(join(dirname(executable), 'resources/search-source/camoufoxSearchPatch.ts')) },
    { path: portable(join(dirname(executable), 'resources/search-source/search.ts')), sha256: await hash(join(dirname(executable), 'resources/search-source/search.ts')) },
  ];
  const launcher = { schemaVersion: 1, version: manifest.version, projectRootRelative: relative(runtime, root).split(sep).join('/'), executable: portable(executable), userData: portable(userData), files: launcherFiles };
  const launcherText = JSON.stringify(launcher, null, 2) + '\n';
  await writeFile(join(runtime, 'launcher.json'), launcherText);
  const ps = `param([switch]$CheckOnly)\n$ErrorActionPreference = 'Stop'\n$launcherFile = Join-Path $PSScriptRoot 'launcher.json'\nif ((Get-FileHash -Algorithm SHA256 -LiteralPath $launcherFile).Hash.ToLowerInvariant() -ne '${sha(launcherText)}') { throw 'Launcher metadata changed. Re-prepare this acceptance entry.' }\n$spec = Get-Content -LiteralPath $launcherFile -Raw -Encoding UTF8 | ConvertFrom-Json\n$projectRoot = [IO.Path]::GetFullPath([IO.Path]::Combine($PSScriptRoot, $spec.projectRootRelative))\nforeach ($file in $spec.files) {\n  $artifact = [IO.Path]::GetFullPath([IO.Path]::Combine($projectRoot, $file.path))\n  if (-not (Test-Path -LiteralPath $artifact -PathType Leaf)) { throw ('Missing fixed artifact: ' + $file.path) }\n  if ((Get-FileHash -Algorithm SHA256 -LiteralPath $artifact).Hash.ToLowerInvariant() -ne $file.sha256) { throw ('Fixed artifact hash mismatch: ' + $file.path) }\n}\n$binary = [IO.Path]::GetFullPath([IO.Path]::Combine($projectRoot, $spec.executable))\n$testData = [IO.Path]::GetFullPath([IO.Path]::Combine($projectRoot, $spec.userData))\nif (-not (Test-Path -LiteralPath $testData -PathType Container)) { throw 'Acceptance data directory is missing.' }\nWrite-Host ('MultiZen ' + $spec.version + ': six isolated manual search profiles.')\nWrite-Host 'Network: profiles follow application settings; application uses system proxy. You may change this isolated instance in its UI.'\nWrite-Host 'Read manual-instructions.md in this folder. Native address-bar checks remain for you to perform.'\nif ($CheckOnly) { Write-Host 'CHECK_ONLY_PASS'; exit 0 }\n$startInfo = New-Object System.Diagnostics.ProcessStartInfo\n$startInfo.FileName = $binary\n$startInfo.WorkingDirectory = [IO.Path]::GetDirectoryName($binary)\n$startInfo.UseShellExecute = $false\n$startInfo.CreateNoWindow = $true\n$startInfo.EnvironmentVariables['MULTIZEN_USER_DATA_DIR'] = $testData\n$startInfo.EnvironmentVariables['MULTIZEN_NO_TELEMETRY'] = '1'\nforeach ($key in @('ELECTRON_RUN_AS_NODE','ELECTRON_RENDERER_URL','MULTIZEN_SKIP_ENGINE_BOOTSTRAP','CAMOUFOX_INSTALL_DIR','MULTIZEN_STARTUP_TEST_NAME')) { $startInfo.EnvironmentVariables.Remove($key) }\n$launched = [System.Diagnostics.Process]::Start($startInfo)\nif ($null -eq $launched) { throw 'Application did not start.' }\nWrite-Host ('Independent acceptance app started, PID ' + $launched.Id)\n`;
  await writeFile(join(runtime, 'start.ps1'), '\ufeff' + ps, 'utf8');
  const rows = receipt.profiles.map(profile => `| ${profile.profileNumber} | ${profile.name} | ${profile.provider} |`).join('\n');
  const instructions = `# 独立人工搜索验收\n\n固定候选：MultiZen ${manifest.version}。本目录内的 start.ps1 会先核对固定包的 SHA-256，再打开仅使用此目录 user-data 的独立实例。此实例已关闭自动更新、内核更新、遥测与 MCP；准备过程不为此实例注册开机启动，六个环境尚未启动。\n\n启动：在本目录右键 start.ps1，选择“使用 PowerShell 运行”，或在终端执行 powershell -NoProfile -ExecutionPolicy Bypass -File .\\start.ps1。不要直接双击 MultiZen.exe，以免进入常规数据目录。脚本不修改当前终端或系统的环境变量。\n\n网络：六个测试环境均显式选择“跟随应用网络”，此独立实例的应用代理设为“系统代理”。没有复制既有环境的代理凭据。若需要专用代理，请在这份独立实例的界面配置应用或环境线路，然后再测。线路设置变化应记入结果，不能把网络不可达当成搜索配置已失败或偷偷换搜索引擎。\n\n| 环境编号 | 环境名 | 所选引擎 |\n| --- | --- | --- |\n${rows}\n\n单项验证阶段，每次只手工启动一个环境。在浏览器的真实地址栏输入“multizen 中文 空格 & + search validation”并回车。分别记录首次与重启后的最终地址、所选提供者是否正确、中文/空格/&/+是否保持为同一查询，以及页面属于正常结果、站点验证、网络错误或持续加载。不要把直接打开搜索网址当成地址栏验收。\n\n关闭该测试浏览器并再次启动，在真实地址栏重复搜索，检查选择保持。完成后再测下一个环境。Google/Bing/DuckDuckGo 的结果页分别核实；出现验证码由用户处理，无法完成时如实保留未通过/未完成。\n\n${manualClosingGuidance}\n`;
  await writeFile(join(runtime, 'manual-instructions.md'), instructions);
  await writeFile(join(runtime, 'results-template.json'), JSON.stringify(manualResultsTemplate(manifest.version, receipt.profiles), null, 2));
  receipt.entry = { script: portable(join(runtime, 'start.ps1')), instructions: portable(join(runtime, 'manual-instructions.md')), launcherManifestSha256: sha(launcherText), resultsTemplate: portable(join(runtime, 'results-template.json')) };
  receipt.result = 'PREPARED';
} catch (error) {
  receipt.result = 'FAILED'; receipt.failures.push(String(error?.stack ?? error)); process.exitCode = 1; console.error(String(error?.message ?? error));
} finally {
  if (app) await app.close().catch(error => receipt.failures.push(`cleanup: ${String(error)}`));
  receipt.finishedAt = new Date().toISOString();
  await writeFile(join(runtime, 'app.log'), logs.join(''));
  await writeFile(join(runtime, 'receipt.json'), clean(JSON.stringify(receipt, null, 2)) + '\n');
  await writeFile(join(root, 'scripts/search-engine-p0/manual-acceptance-report.json'), clean(JSON.stringify(receipt, null, 2)) + '\n');
  console.log(JSON.stringify({ result: receipt.result, runtime: portable(runtime), profiles: receipt.profiles.length, entry: receipt.entry, failures: receipt.failures.length }, null, 2));
}
