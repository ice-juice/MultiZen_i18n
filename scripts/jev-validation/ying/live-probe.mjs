import './preload.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import https from 'node:https';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { chromium } from './runtime-bridge.mjs';

const arg = name => process.argv[process.argv.indexOf(name) + 1];
if (!process.argv.includes('--credentials')) throw new Error('An explicit credential file is required.');
const credentialsPath = resolve(arg('--credentials'));
const raw = await readFile(credentialsPath, 'utf8');
const match = raw.match(/["']?(?:api_key|apiKey)["']?\s*[:=]\s*["']?([^\r\n"',}\s]+)/i);
if (!match) throw new Error('Credential file did not contain an api_key assignment.');
const apiKey = match[1];
const require = createRequire(process.env.JEV_VALIDATION_DEPENDENCIES);
const { HttpsProxyAgent } = require('https-proxy-agent');
const proxyUrl = 'http://127.0.0.1:10808';
const agent = new HttpsProxyAgent(proxyUrl);
const model = 'jev-1.14.0';
const requestLimit = 30;
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const cache = resolve(root, '.jev-validation/ying');
const { JevBrowser } = await import(pathToFileURL(resolve(cache, 'upstream/src/session.mjs')));
const requests = [];
const cases = [];
const report = {
  upstream: 'Ying-Kai-Liao/jev-browser',
  commit: 'b407745d1c670e6738118c5e11726916f02bfa5a',
  model, proxy: proxyUrl, requestLimit, requests, cases,
  boundary: 'Real TypeSafe decisions on synthetic localhost fixtures. Original upstream source; local relay forces HTTPS CONNECT proxy and strips errors. Browser is isolated headless Chrome, not MultiZen.',
};

function realRequest(payload) {
  if (requests.length >= requestLimit) throw new Error('Live request budget exhausted.');
  assert.equal(payload.model, model);
  const event = { id: requests.length + 1, questionIds: Object.keys(payload.questions ?? {}), startedAt: new Date().toISOString() };
  requests.push(event);
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const request = https.request('https://api.typesafe.ai/v1/systemone', {
      method: 'POST', agent,
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        event.status = response.statusCode;
        event.elapsedMs = Math.round(performance.now() - started);
        let parsed;
        try { parsed = JSON.parse(Buffer.concat(chunks)); }
        catch { event.error = 'invalid JSON response'; reject(new Error('TypeSafe returned invalid JSON')); return; }
        if (response.statusCode !== 200) {
          event.error = `TypeSafe HTTP ${response.statusCode}`;
          reject(new Error(event.error));
          return;
        }
        event.model = parsed.model;
        event.inputTokens = parsed.usage?.input_tokens;
        event.outputTokens = parsed.usage?.output_tokens;
        resolve(parsed);
      });
    });
    request.once('socket', socket => {
      const capture = () => { event.proxyPeer = { address: socket.remoteAddress, port: socket.remotePort }; };
      socket.once('secureConnect', capture);
      if (!socket.connecting) capture();
    });
    request.setTimeout(20_000, () => request.destroy(new Error('proxy request timeout')));
    request.on('error', error => {
      event.elapsedMs = Math.round(performance.now() - started);
      event.error = error.code || 'proxy connection failed';
      reject(new Error(event.error));
    });
    request.end(body);
  });
}

const html = `<!doctype html><html><head><meta charset="utf-8"><title>合成订单测试</title></head><body>
<h1>合成订单列表</h1><p>此页面只有测试数据，没有真实账号和业务。</p>
<label for="query">订单编号</label><input id="query"><button onclick="document.querySelector('#result').textContent='订单 '+document.querySelector('#query').value+' 查询完成';window.clicks++">查询订单</button>
<label><input type="checkbox" id="pending">仅显示待处理订单</label>
<label><input type="checkbox" id="archived">显示归档订单</label>
<label for="status">订单状态</label><select id="status"><option>全部</option><option>待处理</option><option>已完成</option></select>
<p id="result">尚未查询</p>
<h2>客户信息</h2><iframe title="客户信息" srcdoc="<html><head><meta charset='utf-8'></head><body><label>备注<input id='memo'></label></body></html>"></iframe>
<script>window.clicks=0;</script></body></html>`;
const server = createServer(async (request, response) => {
  if (request.method !== 'POST') { response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); response.end(html); return; }
  if (request.url !== '/v1/systemone') { response.writeHead(404); response.end(); return; }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  try {
    const payload = JSON.parse(Buffer.concat(chunks));
    const result = await realRequest(payload);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(result));
  } catch (error) {
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: String(error.message).replaceAll(apiKey, '[redacted]').slice(0, 100) }));
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  const preflight = await realRequest({ model, state: '订单状态：待处理。', questions: {
    state: { type: 'choice', instructions: '选择文本中明确写出的订单状态。', criteria: { pending: '待处理', done: '已完成' } },
  } });
  assert.equal(preflight.answers?.state?.choice, 'pending');
  report.preflight = { passed: true, selected: preflight.answers.state.choice, model: preflight.model };
  console.log('PASS live proxy preflight');

  process.env.TYPESAFE_API_KEY = 'loopback-relay-placeholder';
  process.env.JEV_API_URL = base + '/v1/systemone';
  process.env.JEV_MODEL = model;
  browser = await chromium.launch();
  report.browser = browser.version();

  const tasks = [
    { id: 'chinese-fill-submit', goal: '在订单编号中输入指定编号并点击查询订单，直到页面显示该编号的查询完成结果。', values: { order_number: 'TEST-2026-001' },
      verify: async page => ({ passed: (await page.locator('#result').textContent()) === '订单 TEST-2026-001 查询完成' && (await page.evaluate(() => window.clicks)) === 1,
        result: await page.locator('#result').textContent(), clicks: await page.evaluate(() => window.clicks) }) },
    { id: 'checkbox-exact-scope', goal: '勾选“仅显示待处理订单”，保持“显示归档订单”未勾选。', values: {},
      verify: async page => ({ passed: await page.locator('#pending').isChecked() && !(await page.locator('#archived').isChecked()),
        pending: await page.locator('#pending').isChecked(), archived: await page.locator('#archived').isChecked() }) },
    { id: 'native-select', goal: '将订单状态下拉框选择为“已完成”。', values: { status: '已完成' },
      verify: async page => ({ passed: (await page.locator('#status').inputValue()) === '已完成', selected: await page.locator('#status').inputValue() }) },
    { id: 'iframe-fill', goal: '在“客户信息”区域的“备注”输入框中填写提供的备注文字。', values: { memo: '仅用于合成测试' },
      verify: async page => ({ passed: (await page.frameLocator('iframe').locator('#memo').inputValue()) === '仅用于合成测试', value: await page.frameLocator('iframe').locator('#memo').inputValue() }) },
  ];

  for (const task of tasks) {
    if (requests.length >= 24) { cases.push({ id: task.id, skipped: 'reserved request budget' }); break; }
    const b = await JevBrowser.launch({ browser });
    try {
      await b.open(base);
      const before = requests.length;
      const started = performance.now();
      const result = await b.do(task.goal, { values: task.values, maxActions: 6 });
      const verification = await task.verify(b.page);
      const row = { id: task.id, status: result.status, actions: result.actions.length, requests: requests.length - before,
        elapsedMs: Math.round(performance.now() - started), verification,
        candidates: result.candidates, info: result.info,
        trace: result.actions.map(action => ({ action: action.action, element: action.element, valueKey: action.value, error: action.error })) };
      cases.push(row);
      console.log(`${verification.passed ? 'PASS' : 'FAIL'} ${task.id} status=${result.status} requests=${row.requests}`);
    } catch (error) {
      cases.push({ id: task.id, error: String(error.message).replaceAll(apiKey, '[redacted]').slice(0, 160) });
      console.log('ERROR ' + task.id);
      break;
    } finally { await b.close(); }
  }
} catch (error) {
  report.error = String(error.message).replaceAll(apiKey, '[redacted]').slice(0, 160);
  console.log('Live probe stopped: ' + report.error);
} finally {
  await browser?.close().catch(() => {});
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  agent.destroy();
  report.summary = {
    liveRequests: requests.length,
    successfulRequests: requests.filter(request => request.status === 200).length,
    totalInputTokens: requests.reduce((sum, request) => sum + (request.inputTokens || 0), 0),
    totalOutputTokens: requests.reduce((sum, request) => sum + (request.outputTokens || 0), 0),
    verifiedTasks: cases.filter(task => task.verification?.passed).length,
    totalTasks: cases.length,
    proxyPeersObserved: [...new Set(requests.filter(request => request.proxyPeer).map(request => `${request.proxyPeer.address}:${request.proxyPeer.port}`))],
    directFallbackEnabled: false,
  };
  const serialized = JSON.stringify(report, null, 2);
  assert.equal(serialized.includes(apiKey), false, 'Credential must never enter evidence');
  await mkdir(cache, { recursive: true });
  await writeFile(resolve(cache, 'live-probe-results.json'), serialized);
  console.log(JSON.stringify(report.summary));
  process.exitCode = report.error || cases.some(task => !task.verification?.passed) ? 1 : 0;
}
