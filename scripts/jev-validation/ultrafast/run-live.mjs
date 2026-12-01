import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const args = Object.fromEntries(process.argv.slice(2).map((v, i, a) =>
  v.startsWith('--') ? [v.slice(2), a[i + 1]] : null).filter(Boolean));
for (const key of ['dependencies', 'source', 'python', 'browser', 'output'])
  assert.ok(args[key], `Missing --${key}`);
const require = createRequire(resolve(args.dependencies, 'package.json'));
const { chromium } = require('playwright-core');
const output = resolve(args.output);
await mkdir(output, { recursive: true });
const token = randomBytes(24).toString('hex');
const html = `<!doctype html><meta charset="UTF-8"><title>Upstream validation fixture</title>
<style>body{font:16px sans-serif;margin:20px}form{padding:12px;border:1px solid #ccc}button,input,select{margin:8px;padding:6px}iframe{width:300px;height:70px}</style>
<form onsubmit="return false"><label for="username">用户名</label><input id="username" value="初始值">
<button type="button" id="go">查询</button><button disabled>禁用按钮</button><button hidden>隐藏按钮</button>
<label><input type="checkbox" id="remember">记住选择</label><label for="color">颜色</label>
<select id="color"><option value="red">红色</option><option value="blue">蓝色</option></select></form>
<div id="clock">unrelated clock</div><div id="shadow"></div>
<iframe srcdoc='<button>FrameOnly</button>'></iframe><canvas width="100" height="35" id="canvas"></canvas>
<script>window.clicks=0;window.selectChanges=0;document.querySelector('#go').onclick=()=>window.clicks++;
document.querySelector('#color').onchange=()=>window.selectChanges++;
document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML='<button>ShadowOnly</button>';
document.querySelector('#canvas').getContext('2d').fillText('CanvasOnly',0,20)</script>`;
let browser, context, server;
try {
  browser = await chromium.launch({ executablePath: resolve(args.browser), headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--no-first-run'] });
  context = await browser.newContext({ viewport: { width: 1100, height: 780 } });
  const page = await context.newPage();
  await context.route('**/*', route => route.abort());
  const session = await context.newCDPSession(page);
  const allowed = new Set(['Runtime.evaluate', 'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent',
    'Input.insertText', 'Page.captureScreenshot']);
  const bridgeCalls = [];
  server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(403); res.end('{}'); return;
    }
    try {
      let body = '';
      for await (const data of req) { body += data; if (body.length > 512000) throw Error('Body too large'); }
      const payload = JSON.parse(body || '{}');
      if (req.url === '/reset') {
        await page.goto('about:blank');
        await page.setContent(html);
        res.end('{}'); return;
      }
      if (req.url !== '/cdp' || !allowed.has(payload.method)) throw Error('Unsupported test command');
      bridgeCalls.push({ method: payload.method });
      res.end(JSON.stringify(await session.send(payload.method, payload.params)));
    } catch (err) { res.end(JSON.stringify({ bridge_error: err.message })); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env };
  delete env.TYPESAFE_API_KEY; delete env.TEXT_MODEL_API_KEY;
  const child = spawn(resolve(args.python), ['-X', 'utf8', '-B', resolve(dirname(fileURLToPath(import.meta.url)), 'live.py'),
    '--source', resolve(args.source), '--bridge', `http://127.0.0.1:${server.address().port}`,
    '--token', token, '--output', resolve(output, 'live.json'),
    ...(args['python-deps'] ? ['--python-deps', resolve(args['python-deps'])] : [])], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', d => { log += d; process.stdout.write(d); });
  child.stderr.on('data', d => { log += d; process.stderr.write(d); });
  const timer = setTimeout(() => child.kill(), 120000);
  const code = await new Promise(resolve => child.on('exit', code => resolve(code ?? 1)));
  clearTimeout(timer);
  await writeFile(resolve(output, 'live.log'), log);
  await writeFile(resolve(output, 'browser-metadata.json'), JSON.stringify({ browserVersion: browser.version(),
    playwrightVersion: require('playwright-core/package.json').version, nodeVersion: process.version,
    bridgeCalls: bridgeCalls.length, upstreamSourceUnmodified: true,
    externalPageRequestsAllowed: false, reusedUserProfiles: false }, null, 2));
  process.exitCode = code;
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  await context?.close();
  await browser?.close();
}
