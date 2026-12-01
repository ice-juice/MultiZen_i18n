import './preload.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { chromium } from './runtime-bridge.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const cache = resolve(root, '.jev-validation/ying');
const upstream = resolve(cache, 'upstream');
const { JevBrowser } = await import(pathToFileURL(resolve(upstream, 'src/session.mjs')));
const { credentials } = await import(pathToFileURL(resolve(upstream, 'src/jev.mjs')));
const checks = [];
const report = {
  upstream: 'Ying-Kai-Liao/jev-browser',
  commit: 'b407745d1c670e6738118c5e11726916f02bfa5a',
  node: process.version,
  environment: 'Windows, selected playwright-core and isolated headless Chromium',
  boundary: 'Original upstream source, import alias only. Jev is a deterministic loopback HTTP fixture, not a real model.',
  checks,
};

const html = `<!doctype html><html><head><meta charset="utf-8"><title>Jev validation</title></head><body>
<label for="query">订单编号</label><input id="query" name="query">
<button id="go" onclick="document.getElementById('result').textContent='完成 '+document.getElementById('query').value;window.clicks=(window.clicks||0)+1">查询订单</button>
<p id="result">尚未查询</p>
<script>window.clicks=0;</script></body></html>`;
const requests = [];
let mode = 'workflow';
let active = 0;
let maxConcurrent = 0;
let responseDelay = 0;
function choose(question, selected) {
  const keys = Object.keys(question.criteria ?? {});
  if (!keys.includes(selected)) selected = keys[0];
  const uniform = mode === 'ambiguous';
  return { type: 'choice', choice: selected, confidence: uniform ? 0 : 1,
    probabilities: Object.fromEntries(keys.map(key => [key, uniform ? 1 / keys.length : key === selected ? 1 : 0])) };
}
function answer(request) {
  const page = request.state?.page ?? {};
  const values = request.state?.task?.values ?? {};
  const field = page.elements?.find(element => element.label === '订单编号');
  const button = page.elements?.find(element => element.text === '查询订单');
  const desired = values.query ?? 'probe';
  const done = mode === 'false-done' || (page.text ?? '').includes('完成 ' + desired);
  const type = field && field.value !== desired;
  const operation = done ? 'none' : type ? 'type' : 'click';
  const target = type ? field : button;
  return Object.fromEntries(Object.entries(request.questions).map(([id, question]) => {
    if (question.type === 'noul') return [id, { type: 'noul', noul: ['done', 'done_change', 'complete'].includes(id) && done ? 1 : 0 }];
    let selected;
    if (id === 'tool') selected = operation;
    if (id === 'target') selected = String(target?.i);
    if (id === 'value') selected = 'query';
    return [id, choose(question, selected)];
  }));
}

const server = createServer(async (request, response) => {
  if (request.method !== 'POST') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
    return;
  }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks));
  active++;
  maxConcurrent = Math.max(maxConcurrent, active);
  requests.push({ mode, questionIds: Object.keys(body.questions), goal: body.state?.task?.goal });
  if (responseDelay) await new Promise(resolve => setTimeout(resolve, responseDelay));
  response.setHeader('content-type', 'application/json');
  if (mode === '503') { response.statusCode = 503; response.end(JSON.stringify({ error: 'fixture service unavailable' })); }
  else if (mode === '401') { response.statusCode = 401; response.end(JSON.stringify({ error: 'fixture invalid key' })); }
  else if (mode === 'malformed') response.end(JSON.stringify({ invalid: true }));
  else response.end(JSON.stringify({ answers: answer(body), usage: { input_tokens: 100 } }));
  active--;
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
report.browser = browser.version();
const sessions = new Set();
async function session() {
  const value = await JevBrowser.launch({ browser });
  sessions.add(value);
  await value.open(url);
  return value;
}
async function check(name, classification, fn) {
  const started = performance.now();
  try {
    const details = await fn();
    checks.push({ name, classification, verified: true, elapsedMs: Math.round(performance.now() - started), details });
    console.log('VERIFIED ' + name);
  } catch (error) {
    checks.push({ name, classification, verified: false, elapsedMs: Math.round(performance.now() - started), error: error.message });
    console.error('FAILED ' + name + ': ' + error.message);
  }
}

try {
  await check('ordinary snapshot and direct actions require no Jev key', 'adopt', async () => {
    const b = await session();
    await b.snapshotText();
    const snapshot = await b.snapshot();
    const field = snapshot.elements.find(element => element.label === '订单编号');
    await b.actOn({ action: 'type', element: field.i, value: '中文-42' });
    await b.snapshotText();
    const next = await b.snapshot();
    await b.actOn({ action: 'click', element: next.elements.find(element => element.text === '查询订单').i });
    assert.equal(await b.page.locator('#result').textContent(), '完成 中文-42');
    assert.equal(requests.length, 0);
    return { result: '完成 中文-42', providerRequests: requests.length };
  });

  await check('browser_do without key rejects instead of automatic standard handoff', 'adapt', async () => {
    const b = await session();
    await assert.rejects(b.do('查询订单', { values: { query: 'missing-key' } }), /No API key/);
    assert.equal(requests.length, 0);
    await b.page.locator('#query').fill('ordinary-still-works');
    assert.equal(await b.page.locator('#query').inputValue(), 'ordinary-still-works');
    return { rejectsWith: 'No API key', providerRequests: 0, ordinaryStillWorks: true };
  });

  process.env.TYPESAFE_API_KEY = 'local-validation-key-a';
  process.env.JEV_API_URL = url + '/v1/systemone';

  await check('one browser_do performs multiple actions with one HTTP request per ordinary decision round', 'adopt', async () => {
    const b = await session();
    const initial = requests.length;
    const result = await b.do('查询指定订单', { values: { query: 'order-123' }, maxActions: 4 });
    assert.equal(result.status, 'done');
    assert.equal(await b.page.locator('#result').textContent(), '完成 order-123');
    assert.equal(await b.page.evaluate(() => window.clicks), 1);
    assert.equal(result.actions.length, 2);
    const made = requests.slice(initial);
    assert.equal(made.length, 3);
    assert.ok(made.every(request => ['tool', 'target', 'done', 'value'].every(id => request.questionIds.includes(id))));
    return { status: result.status, actions: result.actions.length, requests: made.length, questionIds: made[0].questionIds };
  });

  await check('explicit browser sharing creates a separate context with no existing login cookie', 'adapt', async () => {
    const original = await browser.newContext({ viewport: { width: 923, height: 611 } });
    await original.addCookies([{ name: 'fixture_session', value: 'fixture-only', url }]);
    const page = await original.newPage();
    await page.goto(url);
    await page.locator('#query').fill('draft-kept');
    const count = browser.contexts().length;
    const b = await JevBrowser.launch({ browser });
    assert.equal(browser.contexts().length, count + 1);
    assert.notEqual(b.context, original);
    assert.equal((await b.context.cookies(url)).some(cookie => cookie.name === 'fixture_session'), false);
    const viewport = b.page.viewportSize();
    await b.close();
    assert.equal(browser.isConnected(), true);
    assert.equal(await page.locator('#query').inputValue(), 'draft-kept');
    await original.close();
    return { createdNewContext: true, inheritedCookie: false, viewport, externalBrowserKept: true, externalDraftKept: true };
  });

  await check('directly injecting a context into constructor still closes that external context', 'reject-as-is', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(url);
    const b = new JevBrowser(browser, context, false);
    b.page = page;
    await b.close();
    assert.equal(page.isClosed(), true);
    assert.equal(browser.isConnected(), true);
    return { externalContextClosed: true, browserStillConnected: true };
  });

  await check('same-context unrelated new page silently becomes active', 'adapt', async () => {
    const b = await session();
    const before = b.page;
    const unrelated = await b.context.newPage();
    await unrelated.goto(url + '/unrelated');
    assert.notEqual(b.page, before);
    assert.equal(b.page, unrelated);
    return { activePageSwitched: true };
  });

  await check('503 retries are bounded but impose about 2400 ms backoff and throw', 'adapt', async () => {
    const b = await session(); mode = '503';
    const before = requests.length; const started = performance.now();
    await assert.rejects(b.do('查询订单', { values: { query: 'error' } }), /503/);
    const elapsed = performance.now() - started;
    assert.equal(requests.length - before, 3);
    assert.ok(elapsed >= 2400);
    assert.equal(await b.page.evaluate(() => window.clicks), 0);
    mode = 'workflow';
    return { attempts: requests.length - before, elapsedMs: Math.round(elapsed), browserMutations: 0, handoffStatusReturned: false };
  });

  await check('401 and malformed replies do not execute a browser action', 'adopt-with-handoff', async () => {
    const evidence = [];
    for (const failureMode of ['401', 'malformed']) {
      const b = await session(); mode = failureMode; const before = requests.length;
      await assert.rejects(b.do('查询订单', { values: { query: 'failure' } }));
      assert.equal(await b.page.evaluate(() => window.clicks), 0);
      evidence.push({ mode, requests: requests.length - before, clicks: 0 });
    }
    mode = 'workflow'; return evidence;
  });

  await check('external AbortSignal option is ignored by original do loop', 'adapt', async () => {
    const b = await session();
    const controller = new AbortController(); controller.abort('fixture cancellation');
    const result = await b.do('查询订单', { values: { query: 'cancelled-task' }, maxActions: 4, signal: controller.signal });
    assert.equal(result.status, 'done');
    assert.equal(await b.page.evaluate(() => window.clicks), 1);
    return { signalInitiallyAborted: true, result: result.status, clickExecutedAfterAbort: true };
  });

  await check('same session does not serialize concurrent do calls', 'adapt', async () => {
    const b = await session();
    maxConcurrent = 0; responseDelay = 150;
    await Promise.all([
      b.do('并发 A', { values: { query: 'alpha' }, maxActions: 1 }),
      b.do('并发 B', { values: { query: 'beta' }, maxActions: 1 }),
    ]);
    responseDelay = 0;
    assert.ok(maxConcurrent >= 2);
    return { maxConcurrentModelRequests: maxConcurrent, finalFieldValue: await b.page.locator('#query').inputValue() };
  });

  await check('low target confidence returns ambiguous without a click', 'adopt', async () => {
    const b = await session();
    await b.page.evaluate(() => { for (let i = 0; i < 12; i++) { const button = document.createElement('button'); button.textContent = '备选 ' + i; document.body.append(button); } });
    mode = 'ambiguous';
    const result = await b.do('查询订单', { values: { query: 'ambiguous' } });
    mode = 'workflow';
    assert.equal(result.status, 'ambiguous');
    assert.equal(await b.page.evaluate(() => window.clicks), 0);
    return { status: result.status, actions: result.actions.length };
  });

  await check('model done status can disagree with independently checked page outcome', 'adapt', async () => {
    const b = await session(); mode = 'false-done';
    const result = await b.do('查询订单', { values: { query: 'not-done' } });
    mode = 'workflow';
    assert.equal(result.status, 'done');
    assert.equal(await b.page.locator('#result').textContent(), '尚未查询');
    return { reportedStatus: result.status, actualOutcome: '尚未查询', fixtureProviderIntentionallyWrong: true };
  });

  await check('default quiet wait and highlight add measurable execution delays', 'adapt', async () => {
    const b = await session();
    const times = [];
    for (let i = 0; i < 3; i++) {
      await b.page.evaluate(i => { document.querySelector('#result').textContent = 'mutation-' + i; }, i);
      const started = performance.now(); await b.settle(); times.push(Math.round(performance.now() - started));
    }
    const snap = await b.snapshot();
    const target = snap.elements.find(element => element.text === '查询订单');
    const started = performance.now();
    await b.showDecision({ tool: 'click', target: target.i }, { p_target: 1, done: 0 });
    const highlightMs = Math.round(performance.now() - started);
    assert.ok(Math.min(...times) >= 350);
    assert.ok(highlightMs >= 850);
    return { defaultQuietWaitMs: times, highlightMs, liveJevLatencyIncluded: false };
  });

  await check('credential cache ignores key rotation within process', 'adapt', async () => {
    const old = credentials();
    process.env.TYPESAFE_API_KEY = 'local-validation-key-b';
    const changed = credentials();
    assert.equal(old.key, changed.key);
    return { newEnvironmentKeyApplied: false, keysAreFixtureValuesOnly: true };
  });

  await check('ordinary actions with a configured key still make zero provider requests', 'adopt', async () => {
    const b = await session();
    const before = requests.length;
    await b.snapshotText();
    const snap = await b.snapshot();
    const field = snap.elements.find(element => element.label === '订单编号');
    await b.actOn({ action: 'type', element: field.i, value: 'ordinary-with-key' });
    assert.equal(await b.page.locator('#query').inputValue(), 'ordinary-with-key');
    assert.equal(requests.length, before);
    return { credentialConfigured: true, providerRequests: 0, hostProfileSwitchNotImplementedUpstream: true };
  });
} finally {
  for (const b of sessions) await b.close().catch(() => {});
  await browser.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  report.requests = requests;
  report.summary = { verified: checks.filter(check => check.verified).length, failed: checks.filter(check => !check.verified).length,
    liveModelRequests: 0, loopbackRequests: requests.length };
  report.sourceHashes = {};
  for (const name of ['session.mjs', 'jev.mjs', 'page-script.mjs', 'page-model.mjs', 'prune.mjs', 'webmcp.mjs']) {
    report.sourceHashes['src/' + name] = createHash('sha256').update(await readFile(resolve(upstream, 'src', name))).digest('hex');
  }
  await mkdir(cache, { recursive: true });
  await writeFile(resolve(cache, 'probe-results.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report.summary));
  process.exitCode = report.summary.failed ? 1 : 0;
}
