import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// This probe executes fixed upstream source with real dependencies and a fake
// transport. It does not implement a replacement navigation loop.
const here = dirname(fileURLToPath(import.meta.url));
const worktree = resolve(here, '../../..');
const args = process.argv.slice(2);
const arg = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const root = resolve(arg('--dependency-workspace', process.cwd()));
const cache = resolve(arg('--cache', resolve(worktree, '.jev-validation/jkudish')));
const upstream = resolve(cache, 'upstream');
const browserExe = arg('--browser', 'C:/Program Files/Google/Chrome/Application/chrome.exe');
const depRequire = createRequire(resolve(root, 'apps/desktop/package.json'));
const upstreamRequire = createRequire(resolve(upstream, 'package.json'));
const { build } = depRequire('esbuild');
const { chromium } = depRequire('playwright-core');
await mkdir(resolve(upstream, 'build'), { recursive: true });
const bundle = resolve(upstream, 'build/validated.mjs');
await build({ entryPoints: [resolve(upstream, 'src/library.ts')], outfile: bundle,
  bundle: true, packages: 'external', platform: 'node', format: 'esm', sourcemap: true,
  logLevel: 'warning' });
// Never inspect or use a real key. Scrub key names in this child process before
// any provider can be constructed. The parent process environment is unchanged.
for (const key of Object.keys(process.env)) {
  if (/API_KEY|TOKEN|^JEV_|^AI_GATEWAY|^CLOUDFLARE|^DEBUG/.test(key)) delete process.env[key];
}
let forbiddenFetch = 0;
globalThis.fetch = async () => { forbiddenFetch++; throw Error('External HTTP is disabled by this probe'); };
const { navigate } = await import(pathToFileURL(bundle));
const startedAt = new Date().toISOString();
const checks = [];
const sourceFiles = ['library.ts', 'navigate.ts', 'lib.ts', 'password.ts', 'provider.ts', 'questions.ts'];
const sourceHashes = {};
for (const file of sourceFiles) sourceHashes[file] = createHash('sha256').update(await readFile(resolve(upstream, 'src', file))).digest('hex');

const server = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><head><title>Controlled ${req.url}</title></head><body>
    <h1>Fixture ${req.url}</h1><main id="result">Task not completed</main>
    <label>订单编号 <input id="order" name="order"></label>
    <button id="open" onclick="window.clicks=(window.clicks||0)+1;document.querySelector('#result').textContent='Target opened'">Open details</button>
    <button id="noop" onclick="window.noops=(window.noops||0)+1">No effect</button>
    <button id="alternate" onclick="window.alternates=(window.alternates||0)+1">Unrequested alternate</button>
    <script>window.clicks=0;window.noops=0;window.alternates=0;window.replacements=0;</script>
  </body></html>`);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: browserExe, headless: true,
  args: ['--disable-background-networking', '--disable-component-update'] });
const version = browser.version();
const contexts = new Set();
const setup = async (suffix) => {
  const context = await browser.newContext({ viewport: { width: 1111, height: 777 } });
  contexts.add(context);
  await context.route('**/*', route => route.request().url().startsWith(origin) ? route.continue() : route.abort());
  const page = await context.newPage();
  await page.goto(`${origin}/${suffix}`);
  return { context, page };
};
const observe = page => page.evaluate(() => ({ clicks, noops, alternates, replacements, text: document.querySelector('#result')?.textContent }));
const option = (input, label) => {
  const entry = Object.entries(input.questions.action.criteria).find(([, value]) => String(value).includes(label));
  assert.ok(entry, `Observed candidate missing: ${label}`);
  return entry[0];
};
const answer = (input, selected, { goal = 0, stuck = 0, confidence = 1, probs } = {}) => {
  const keys = Object.keys(input.questions.action.criteria);
  const probabilities = probs ?? Object.fromEntries(keys.map(k => [k, k === selected ? 1 : 0]));
  return { answers: {
    action: { type: 'choice', choice: selected, probabilities, confidence },
    goal_done: { type: 'noul', noul: goal }, stuck: { type: 'noul', noul: stuck },
  }, model: 'fixture-not-jev', usage: { input_tokens: 10, output_tokens: 1 } };
};
const transport = fn => ({ name: 'fixture', ask: fn });
const run = (page, provider, extra = {}, signal) => navigate({ task: 'Open the target order details', page,
  transport: provider, maxSteps: 5, maxSeconds: 12, allowTyping: false, screenshot: 'none', ...extra }, signal);
const test = async (id, classification, title, action) => {
  const t = performance.now();
  try {
    const evidence = await action();
    checks.push({ id, title, classification, assertion: 'passed', duration_ms: Math.round(performance.now() - t), evidence });
    console.log(`PASS ${id}: ${title}`);
  } catch (error) {
    checks.push({ id, title, classification: 'investigate', assertion: 'failed', duration_ms: Math.round(performance.now() - t), error: String(error) });
    console.log(`FAIL ${id}: ${String(error)}`);
  }
};

try {
  await test('J01', 'adopt', 'Ordinary Playwright works with no model credentials', async () => {
    const { context, page } = await setup('ordinary');
    await page.getByLabel('订单编号').fill('本地订单-001');
    await page.getByRole('button', { name: 'Open details' }).click();
    assert.equal(await page.locator('#order').inputValue(), '本地订单-001');
    assert.equal((await observe(page)).clicks, 1);
    await context.close(); contexts.delete(context);
    return { model_calls: 0, remote_http_attempts: forbiddenFetch, result: 'filled and clicked' };
  });
  await test('J02', 'adopt', 'Injected page preserves context, fixture login state, viewport and lifecycle', async () => {
    const { context, page } = await setup('borrowed');
    await context.addCookies([{ name: 'fixture_session', value: 'local-fixture-only', url: origin }]);
    await page.evaluate(() => localStorage.setItem('fixture-login', 'logged-in'));
    const initialListeners = context.listenerCount('page');
    let calls = 0;
    const result = await run(page, transport(async input => {
      calls++;
      return answer(input, calls === 1 ? option(input, 'Open details') : 'done');
    }));
    assert.equal(result.status, 'done'); assert.equal(page.isClosed(), false);
    assert.equal(page.context(), context); assert.equal(browser.isConnected(), true);
    assert.deepEqual(page.viewportSize(), { width: 1111, height: 777 });
    assert.equal((await context.cookies(origin)).find(c => c.name === 'fixture_session')?.value, 'local-fixture-only');
    assert.equal(await page.evaluate(() => localStorage.getItem('fixture-login')), 'logged-in');
    assert.equal(context.listenerCount('page'), initialListeners);
    const state = await observe(page); assert.equal(state.clicks, 1);
    await context.close(); contexts.delete(context);
    return { status: result.status, calls, state, context_preserved: true, viewport_preserved: true, fixture_login_preserved: true };
  });
  await test('J03', 'needs_adaptation', 'Missing Jev key rejects natural-language navigation but leaves ordinary tools usable', async () => {
    const { context, page } = await setup('missing-key');
    let error;
    try { await navigate({ task: 'Open details', page, allowTyping: false, screenshot: 'none' }); }
    catch (e) { error = String(e); }
    assert.match(error ?? '', /No .*API_KEY|configuration|provider|credentials/i);
    await page.locator('#open').click(); assert.equal((await observe(page)).clicks, 1);
    await context.close(); contexts.delete(context);
    return { rejected: true, error, ordinary_page_still_usable: true };
  });
  await test('J04', 'do_not_adopt_unchanged', 'Model done is accepted without independent task verification', async () => {
    const { context, page } = await setup('false-done');
    const result = await run(page, transport(async input => answer(input, 'done')));
    const state = await observe(page);
    assert.equal(result.status, 'done'); assert.equal(state.clicks, 0); assert.equal(state.text, 'Task not completed');
    await context.close(); contexts.delete(context);
    return { reported_status: result.status, actual_task_completed: false, state };
  });
  await test('J05', 'do_not_adopt_unchanged', 'Low-confidence valid choice can execute a click', async () => {
    const { context, page } = await setup('low-confidence'); let calls = 0;
    const result = await run(page, transport(async input => {
      if (++calls > 1) return answer(input, 'done');
      const selected = option(input, 'Open details'), keys = Object.keys(input.questions.action.criteria);
      return answer(input, selected, { confidence: 0.01, probs: Object.fromEntries(keys.map(k => [k, k === selected ? 0.25 : 0.75 / (keys.length - 1)])) });
    }));
    assert.equal((await observe(page)).clicks, 1);
    assert.equal(result.steps[0].confidence, 0.01);
    await context.close(); contexts.delete(context);
    return { first_action_confidence: result.steps[0].confidence, executed_action: result.steps[0].executed_action, clicked: true };
  });
  await test('J06', 'do_not_adopt_unchanged', 'No-op recovery can execute a low-probability unrequested alternate', async () => {
    const { context, page } = await setup('alternate'); let calls = 0;
    const result = await run(page, transport(async input => {
      if (++calls > 2) return answer(input, 'done');
      const selected = option(input, 'No effect'), alternate = option(input, 'Unrequested alternate');
      return answer(input, selected, { probs: Object.fromEntries(Object.keys(input.questions.action.criteria).map(k => [k, k === selected ? 0.99 : k === alternate ? 0.01 : 0])) });
    }));
    const state = await observe(page);
    assert.equal(state.noops, 1); assert.equal(state.alternates, 1);
    assert.match(result.steps[1].recovery_reason, /next-best/);
    await context.close(); contexts.delete(context);
    return { state, recovery: result.steps[1], alternate_probability: 0.01 };
  });
  await test('J07', 'adopt', 'Malformed out-of-candidate answer produces no mutation', async () => {
    const { context, page } = await setup('malformed');
    const result = await run(page, transport(async input => { const r = answer(input, 'done'); r.answers.action.choice = 'click_not_observed'; return r; }));
    assert.equal(result.status, 'error'); assert.equal((await observe(page)).clicks, 0);
    assert.equal(page.isClosed(), false);
    await context.close(); contexts.delete(context);
    return { status: result.status, error: result.error, actions: result.steps.length };
  });
  await test('J08', 'needs_adaptation', 'Provider outage after a click keeps completed action and page', async () => {
    const { context, page } = await setup('provider-outage'); let calls = 0;
    const result = await run(page, transport(async input => {
      if (++calls === 1) return answer(input, option(input, 'Open details'));
      throw Object.assign(Error('Controlled outage'), { status: 503 });
    }));
    assert.equal(result.status, 'error'); assert.equal((await observe(page)).clicks, 1);
    assert.equal(result.steps.length, 1); assert.equal(page.isClosed(), false);
    await page.locator('#order').fill('普通模式继续');
    assert.equal(await page.locator('#order').inputValue(), '普通模式继续');
    await context.close(); contexts.delete(context);
    return { status: result.status, error: result.error, completed_actions: result.steps.length, replayed: false, ordinary_continuation: true };
  });
  await test('J09', 'adopt', 'External cancellation aborts an in-flight transport and preserves page', async () => {
    const { context, page } = await setup('cancel'); const controller = new AbortController(); let observedAbort = false;
    const result = await run(page, transport(input => new Promise((resolve, reject) => {
      input.signal.addEventListener('abort', () => { observedAbort = true; reject(input.signal.reason); }, { once: true });
      setTimeout(() => controller.abort(), 25);
    })), {}, controller.signal);
    assert.equal(observedAbort, true); assert.equal(result.status, 'error');
    assert.match(result.error, /cancelled-by-caller/); assert.equal((await observe(page)).clicks, 0); assert.equal(page.isClosed(), false);
    await context.close(); contexts.delete(context);
    return { observedAbort, status: result.status, error: result.error };
  });
  await test('J10', 'adopt', 'Deadline aborts stalled judgment and does not close borrowed page', async () => {
    const { context, page } = await setup('deadline'); let observedAbort = false;
    const result = await run(page, transport(input => new Promise((resolve, reject) => {
      if (input.signal.aborted) { observedAbort = true; reject(input.signal.reason); return; }
      input.signal.addEventListener('abort', () => { observedAbort = true; reject(input.signal.reason); }, { once: true });
    })), { maxSeconds: 0.6 });
    assert.equal(result.status, 'timeout'); assert.equal(page.isClosed(), false); assert.equal((await observe(page)).clicks, 0);
    await context.close(); contexts.delete(context);
    return { status: result.status, transport_observed_abort: observedAbort, error: result.error };
  });
  await test('J11', 'do_not_adopt_unchanged', 'An unrelated new tab in the borrowed context can become task page', async () => {
    const { context, page } = await setup('intended-tab'); let other; let calls = 0; const pagesSeen = [];
    const result = await run(page, transport(async input => {
      pagesSeen.push(input.state.current_page.url);
      if (++calls === 1) {
        other = await context.newPage(); await other.goto(`${origin}/unrelated-tab`);
        return answer(input, option(input, 'No effect'));
      }
      return answer(input, 'done');
    }));
    assert.match(result.final_url, /unrelated-tab/); assert.match(pagesSeen[1], /unrelated-tab/);
    assert.equal(page.isClosed(), false); assert.equal(other.isClosed(), false);
    await context.close(); contexts.delete(context);
    return { final_path: new URL(result.final_url).pathname, observed_paths: pagesSeen.map(u => new URL(u).pathname), original_page_open: true };
  });
  await test('J12', 'do_not_adopt_unchanged', 'Replacement node that inherits stamped selector can receive stale decision', async () => {
    const { context, page } = await setup('replacement'); let calls = 0;
    const result = await run(page, transport(async input => {
      if (++calls > 1) return answer(input, 'done');
      const selected = option(input, 'Open details');
      await page.locator('#open').evaluate(el => {
        const replacement = document.createElement('button');
        replacement.id = 'replacement'; replacement.textContent = 'Different action';
        replacement.setAttribute('data-jev-id', el.getAttribute('data-jev-id'));
        replacement.onclick = () => { window.replacements++; };
        el.replaceWith(replacement);
      });
      return answer(input, selected);
    }));
    const state = await observe(page);
    assert.equal(state.replacements, 1); assert.equal(state.clicks, 0);
    await context.close(); contexts.delete(context);
    return { state, first_action: result.steps[0], semantic_target_rechecked: false };
  });
  await test('J13', 'do_not_adopt_unchanged', 'Action-result-unknown does not stop the upstream loop', async () => {
    const { context, page } = await setup('unknown-action'); let calls = 0; let injected = false;
    const realClick = page.click.bind(page);
    page.click = async (...parameters) => {
      await realClick(...parameters);
      if (!injected) { injected = true; throw Error('Controlled transport loss after click dispatch; outcome unknown'); }
    };
    const result = await run(page, transport(async input => answer(input, ++calls < 3 ? option(input, 'Open details') : 'done')));
    const state = await observe(page);
    assert.equal(injected, true); assert.equal(state.clicks, 2);
    assert.match(result.steps[0].action_error, /outcome unknown/);
    assert.equal(result.steps[1].executed_action, result.steps[0].executed_action);
    await context.close(); contexts.delete(context);
    return { state, first_action: result.steps[0], subsequent_action: result.steps[1], fault_injection: 'Real page.click completes; wrapper then throws once to model missing reply. All other code unchanged.' };
  });
} finally {
  for (const context of contexts) await context.close().catch(() => {});
  await browser.close();
  await new Promise(r => server.close(r));
}
const report = {
  upstream: { repo: 'jkudish/jev-browser', commit: 'cd425fac72927ac0ca762b8d63b2a1f9b1c236a7', sourceHashes },
  environment: { node: process.version, platform: process.platform, browser: version,
    supplied_page_playwright: depRequire('playwright-core/package.json').version,
    upstream_playwright: upstreamRequire('playwright/package.json').version,
    upstream_transport: JSON.parse(await readFile(resolve(upstream, 'node_modules/@jkudish/jev-agent-tools/package.json'), 'utf8')).version },
  started_at: startedAt, finished_at: new Date().toISOString(),
  boundaries: ['Real Chrome and real Playwright with synthetic localhost fixture', 'Original fixed upstream loop transpiled with esbuild; no loop rewrite or transport shim', 'Fake Jev transport with real upstream answer validation', 'No API keys inspected or used, no real Jev accuracy or latency measured', 'This does not establish CloakBrowser, Camoufox or packaged Electron compatibility'],
  forbidden_fetch_attempts: forbiddenFetch,
  totals: { checks: checks.length, passed: checks.filter(c => c.assertion === 'passed').length, failed: checks.filter(c => c.assertion !== 'passed').length },
  checks,
};
await writeFile(resolve(cache, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report.totals));
if (report.totals.failed || forbiddenFetch) process.exitCode = 1;
