import { controlValue } from "../../apps/desktop/scripts/select-control.mjs";
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const desktop = join(repo, 'apps/desktop');
const require = createRequire(join(desktop, 'package.json'));
const { _electron } = require('playwright-core');
const manifest = JSON.parse(await readFile(join(desktop, 'release/automation-staging/latest.json'), 'utf8'));
const previousIndex = process.argv.indexOf('--previous-executable');
const previousExecutable = previousIndex >= 0 ? resolve(process.argv[previousIndex + 1]) : undefined;
const data = await mkdtemp(join(tmpdir(), 'multizen-automation-ui-'));
const evidence = join(repo, 'scripts/automation-implementation/ui-evidence');
await mkdir(evidence, { recursive: true });
const server = createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port; await new Promise(resolve => server.close(resolve));
const settings = { uiLanguage: 'zh-CN', autoUpdate: false, engineAutoUpdate: false, mcpHttpEnabled: true,
  mcpHttpPort: port, closeToTray: false, startupInitialized: true, appProxyMode: 'manual', appProxyUrl: 'http://127.0.0.1:1' };
await writeFile(join(data, 'settings.json'), JSON.stringify(settings));
const report = { checks: [], packaged: true, sourceSha256: manifest.sourceSha256, screenshots: [], pageErrors: [],
  boundaries: ['Independent user data; no existing profile changed', 'No external model requests; synthetic key only', 'Editor buttons exercised through injected native-shell observer, actual OS app-selection interaction is not claimed'] };
let app;
async function launch() {
  const env = { ...process.env, MULTIZEN_USER_DATA_DIR: data, MULTIZEN_SKIP_ENGINE_BOOTSTRAP: '1', MULTIZEN_NO_TELEMETRY: '1' };
  delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL;
  app = await _electron.launch({ executablePath: manifest.executable, args: [], cwd: dirname(manifest.executable), env, timeout: 45000 });
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), true);
  const page = await app.firstWindow(); page.setDefaultTimeout(20000);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 1050));
  page.on('pageerror', e => report.pageErrors.push(e.message));
  await page.waitForFunction(() => !!window.multizen?.jev);
  // The preload exists before React mounts; wait for either real startup UI
  // before deciding whether this fresh directory needs onboarding.
  await page.getByRole('button', { name: '继续', exact: true })
    .or(page.locator('summary').filter({ hasText: '应用网络代理' })).first().waitFor();
  if (await page.getByRole('button', { name: '继续', exact: true }).isVisible().catch(() => false)) {
    await page.getByRole('button', { name: '继续', exact: true }).click();
    await page.getByRole('button', { name: '创建配置', exact: true }).click();
  }
  // Wait until the renderer has mounted its bootstrap subscription before
  // emitting the documented UI-only readiness fixture event.
  await page.locator('summary').filter({ hasText: '应用网络代理' }).waitFor();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('chromium:status', { kind: 'ready', version: 'test-ui-no-engine-launch' }));
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('heading', { name: 'Jev 加速', exact: true }).waitFor();
  return page;
}
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };
async function seedInterruptedAction(profileId) {
  // Seed only this test's stopped instance through the production journal.
  // It models an interrupted dispatch; it is not a real browser crash test.
  const { code } = await require('esbuild').transform(await readFile(join(desktop, 'src/main/automation/AutomationJournal.ts'), 'utf8'), { loader: 'ts', format: 'cjs', target: 'node22' });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', code)(require, module, module.exports);
  const generation = randomUUID();
  const journal = new module.exports.AutomationJournal(generation, join(data, 'automation-journal.db'));
  try {
    const scope = { serviceGeneration: generation, profileId, launchGeneration: randomUUID(), tabId: 'isolated-rollback-fixture' };
    const operation = journal.accept(scope, randomUUID(), 'browser_action', { op: 'click' }).record;
    return journal.dispatch(operation.id, 'click', { executionMode: 'standard' }).id;
  } finally { journal.close(); }
}
try {
  let page = await launch();
  const panel = page.getByRole('region', { name: 'Jev 加速', exact: true });
  await panel.getByText('尚未配置密钥', { exact: true }).waitFor();
  assert.ok(await panel.getByText('网络：跟随程序代理设置。', { exact: true }).isVisible());
  assert.equal(await panel.locator('textarea,[contenteditable=true]').count(), 0);
  check('packaged Jev UI has no mandatory key, no independent proxy field and no built-in editor');
  const profiles = await page.evaluate(async () => {
    const a = await window.multizen.profiles.create({ name: 'Automation acceptance A' });
    const b = await window.multizen.profiles.create({ name: 'Automation acceptance B' }, { jevEnabled: true });
    return [a, b];
  });
  assert.equal(profiles[0].automation.jevEnabled, false);
  assert.equal(profiles[1].automation.jevEnabled, true);
  let policy = await page.evaluate(id => window.multizen.automation.profileGet(id), profiles[1].id);
  assert.equal(policy.effectiveMode, 'standard'); assert.equal(policy.reason, 'JEV_KEY_MISSING');
  check('real preload/main IPC persists per-profile opt-in and returns ordinary mode when key is missing');
  await panel.getByLabel('Jev 密钥', { exact: true }).fill('synthetic-ui-key-12345678');
  await panel.getByRole('button', { name: '保存密钥', exact: true }).click();
  await panel.getByText('已保存密钥', { exact: true }).waitFor();
  assert.equal(await controlValue(panel.getByLabel('替换 Jev 密钥', { exact: true })), '');
  const credential = JSON.parse(await readFile(join(data, 'automation/jev/credential.json'), 'utf8'));
  assert.ok(!JSON.stringify(credential).includes('synthetic-ui-key-12345678'));
  assert.equal((await page.evaluate(id => window.multizen.automation.profileGet(id), profiles[0].id)).config.jevEnabled, false);
  check('saving a key encrypts it, clears the UI field and leaves other profiles disabled');
  const factoryBefore = await page.evaluate(() => window.multizen.jev.status());
  await panel.getByText('查看出厂规则（只读）', { exact: true }).click();
  assert.ok(await panel.getByLabel('只读出厂规则').isVisible());
  // Observe shell invocation instead of launching an unrelated user editor.
  await app.evaluate(({ shell }) => {
    globalThis.__automationOpened = [];
    shell.openPath = async path => { globalThis.__automationOpened.push(path); return ''; };
  });
  await panel.getByRole('button', { name: '使用系统默认应用', exact: true }).click();
  await page.waitForFunction(() => document.body.innerText.includes('已将打开请求交给系统'));
  const paths = await app.evaluate(() => globalThis.__automationOpened);
  assert.deepEqual(paths, [join(data, 'automation/jev/user-rules.md')]);
  const custom = '# Test user preferences\n\n优先查看详细报告。\n';
  await writeFile(paths[0], custom, 'utf8');
  await panel.getByRole('button', { name: '重新加载规则', exact: true }).click();
  await page.waitForFunction(() => document.body.innerText.includes('规则已通过本地校验'));
  const after = await page.evaluate(() => window.multizen.jev.status());
  assert.equal(after.rules.factory_document, factoryBefore.rules.factory_document);
  assert.ok(after.rules.accepted_user_revision); assert.ok(after.rules.user_rules_bytes > 0);
  check('external-file workflow opens only the fixed user document and reloads preferences without changing factory rules');
  await panel.getByText('查看出厂规则（只读）', { exact: true }).click();
  await panel.scrollIntoViewIfNeeded();
  await panel.screenshot({ path: join(evidence, 'jev-settings.png') }); report.screenshots.push('jev-settings.png');
  await panel.getByRole('button', { name: '删除已保存密钥', exact: true }).click();
  await panel.getByText('尚未配置密钥', { exact: true }).waitFor();
  policy = await page.evaluate(id => window.multizen.automation.profileGet(id), profiles[1].id);
  await page.evaluate(({ id, revision }) => window.multizen.automation.profileSet(id, revision, false), { id: profiles[1].id, revision: policy.revision });
  await app.close(); app = undefined;
  page = await launch();
  assert.equal((await page.evaluate(id => window.multizen.automation.profileGet(id), profiles[1].id)).config.jevEnabled, false);
  assert.equal(await readFile(paths[0], 'utf8'), custom);
  assert.equal((await page.evaluate(() => window.multizen.jev.status())).credential.configured, false);
  check('packaged restart retains profile choice and external user rules, with deleted credentials remaining absent');
  if (previousExecutable) {
    const asar = require('@electron/asar');
    const oldArchive = join(dirname(previousExecutable), 'resources/app.asar');
    const oldMain = asar.extractFile(oldArchive, 'out\\main\\index.js').toString('utf8');
    assert.ok(oldMain.includes('MULTIZEN_USER_DATA_DIR') && oldMain.includes('MULTIZEN_SKIP_ENGINE_BOOTSTRAP'));
    const oldPackage = JSON.parse(asar.extractFile(oldArchive, 'package.json').toString('utf8'));
    const beforeRollback = await page.evaluate(id => window.multizen.automation.profileGet(id), profiles[1].id);
    await page.evaluate(({ id, revision }) => window.multizen.automation.profileSet(id, revision, true), { id: profiles[1].id, revision: beforeRollback.revision });
    await app.close(); app = undefined;
    const interruptedAction = await seedInterruptedAction(profiles[1].id);
    const oldEnv = { ...process.env, MULTIZEN_USER_DATA_DIR: data, MULTIZEN_SKIP_ENGINE_BOOTSTRAP: '1', MULTIZEN_NO_TELEMETRY: '1' };
    delete oldEnv.ELECTRON_RUN_AS_NODE; delete oldEnv.ELECTRON_RENDERER_URL;
    app = await _electron.launch({ executablePath: previousExecutable, args: [], cwd: dirname(previousExecutable), env: oldEnv, timeout: 45000 });
    const oldPage = await app.firstWindow();
    await oldPage.waitForFunction(() => !!window.multizen?.profiles);
    await oldPage.waitForFunction(async id => { try { return !!await window.multizen.profiles.get(id); } catch { return false; } }, profiles[1].id);
    const oldProfile = await oldPage.evaluate(id => window.multizen.profiles.get(id), profiles[1].id);
    assert.equal(oldProfile.name, 'Automation acceptance B');
    await oldPage.evaluate(id => window.multizen.profiles.update(id, { notes: 'Updated by isolated rollback acceptance' }), profiles[1].id);
    await app.close(); app = undefined;
    page = await launch();
    const returned = await page.evaluate(id => window.multizen.profiles.get(id), profiles[1].id);
    assert.equal(returned.notes, 'Updated by isolated rollback acceptance');
    assert.equal((await page.evaluate(id => window.multizen.automation.profileGet(id), profiles[1].id)).config.jevEnabled, true);
    assert.equal(await readFile(paths[0], 'utf8'), custom);
    const state = await page.evaluate(id => window.multizen.automation.profileGet(id), profiles[1].id);
    assert.equal(state.runtime.unresolvedActions, 1);
    const db = new (require('better-sqlite3'))(join(data, 'automation-journal.db'), { readonly: true });
    try {
      assert.deepEqual(db.prepare('SELECT state, reconciliation FROM automation_actions WHERE id = ?').get(interruptedAction), { state: 'outcome_unknown', reconciliation: null });
      assert.equal(db.prepare('SELECT count(*) AS n FROM automation_actions').get().n, 1);
    } finally { db.close(); }
    report.previousVersion = oldPackage.version;
    check('actual previous packaged version can read/update the upgraded isolated catalog; new version retains the user rule document and profile policy');
    check('rollback and re-upgrade preserve a seeded interrupted dispatch as unresolved outcome_unknown without replay');
    report.boundaries.push('Rollback journal check uses a production-journal seeded dispatch, not a forced real-browser crash');
  }
  assert.deepEqual(report.pageErrors, []);
  check('packaged renderer and automation IPC have no uncaught errors');
  report.result = 'PASS';
} catch (error) {
  report.result = 'FAIL'; report.failure = error instanceof Error ? error.message : String(error);
  if (app) { const pages = app.windows(); if (pages[0]) await pages[0].screenshot({ path: join(evidence, 'failure.png') }).catch(() => {}); }
  process.exitCode = 1;
} finally {
  if (app) await app.close().catch(() => {});
  report.finishedAt = new Date().toISOString();
  await writeFile(join(evidence, 'results.json'), JSON.stringify(report, null, 2));
  await writeFile(join(evidence, `ui-${report.finishedAt.replaceAll(/[^0-9TZ]/g, '')}.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ result: report.result, checks: report.checks.length, failure: report.failure }));
}
