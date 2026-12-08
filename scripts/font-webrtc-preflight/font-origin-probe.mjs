// Runs only with task-owned profiles. Invoked by font-origin-acceptance.py.
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
const root = process.cwd(), output = resolve(process.argv[2]);
const require = createRequire(join(root, 'apps/desktop/package.json'));
const runtime = createRequire(join(process.env.MULTIZEN_PRIVACY_RUNTIME_MODULES, '../package.json'));
const { firefox, chromium } = runtime('playwright-core');
const { launchOptions } = runtime('camoufox-js');
await mkdir(output, { recursive: true });
const bundle = join(output, 'privacy.mjs');
await require('esbuild').build({ entryPoints: [join(root, 'apps/desktop/src/main/privacy/browserPrivacy.ts')], outfile: bundle, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', alias: { '@multizen/types': join(root, 'packages/types/src/index.ts') } });
const privacy = await import(pathToFileURL(bundle).href);
let requests = 0;
const server = createServer(async (request, response) => {
  if (request.url === '/arimo.ttf') { requests++; response.setHeader('content-type', 'font/ttf'); response.end(await readFile(join(process.env.CAMOUFOX_INSTALL_DIR, 'fonts/Arimo-Regular.ttf'))); }
  else { response.setHeader('content-type', 'text/html'); response.end('<!doctype html><meta charset="utf-8"><title>Font origin acceptance</title><style>@font-face{font-family:StaticLocalArimo;src:local("Arimo Regular"),local("Arimo-Regular")}@font-face{font-family:StaticHostAlias;src:local("MultiZenHostOnly Regular"),local("MultiZenHostOnly-Regular")}@font-face{font-family:StaticLocalThenUrl;src:local("MultiZenHostOnly Regular"),url(/arimo.ttf)}</style><body>字体来源验收</body>'); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;
const sample = 'iiiiWWWmmm123';
const measure = (sample) => {
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
  const span = document.createElement('span'); span.textContent = sample; span.style.cssText = 'font-size:40px;display:inline-block;white-space:nowrap'; document.body.append(span);
  const result = {};
  for (const family of ['serif', 'Arimo', 'BundleReference', 'LocalArimoAlias', 'LocalHostAlias', 'StaticLocalArimo', 'StaticHostAlias', 'StaticLocalThenUrl', 'LocalThenUrl', 'MultiZenHostOnly', 'system-ui']) {
    const css = family === 'serif' || family === 'system-ui' ? family : `"${family}",serif`;
    ctx.font = '40px ' + css; span.style.fontFamily = css;
    result[family] = { canvas: ctx.measureText(sample).width, dom: span.getBoundingClientRect().width };
  }
  span.remove(); return result;
};
const result = { platform: process.platform, arch: process.arch };
let control, context;
try {
  control = await chromium.launch({ executablePath: process.env.MULTIZEN_FONT_CONTROL_BROWSER, headless: true });
  const stockPage = await control.newPage(); await stockPage.goto(url);
  await stockPage.evaluate(async () => {
    for (const [name, source] of [['LocalArimoAlias', 'local("Arimo Regular"),local("Arimo-Regular")'], ['LocalHostAlias', 'local("MultiZenHostOnly Regular"),local("MultiZenHostOnly-Regular")']]) {
      try { const face = new FontFace(name, source); await face.load(); document.fonts.add(face); } catch { /* The baseline has no temporary fonts. */ }
    }
  });
  result.control = await stockPage.evaluate(measure, sample);
  await control.close(); control = undefined;
  const plan = privacy.resolvePrivacyLaunch({ id: 'font-origin-stable', fingerprint: { device: 'windows-desktop-intel', seed: 'font-origin-stable', privacy: { schemaVersion: 1, fonts: { mode: 'region-preset', regionSource: 'fixed', country: 'US', presetRevision: 'camoufox-win-v1' } } } }, 'camoufox');
  const opts = await launchOptions({ os: 'windows', headless: true, locale: 'en-US' });
  opts.env = privacy.camoufoxPrivacyEnvironment(opts.env, plan);
  opts.firefoxUserPrefs = { ...opts.firefoxUserPrefs, ...privacy.camoufoxPrivacyPrefs(plan) };
  result.engineIdentity = await privacy.verifyPrivacyKernel(opts.executablePath, plan);
  context = await firefox.launchPersistentContext(join(output, 'profile'), opts);
  const page = await context.newPage(); await page.goto(url);
  // Script element runs in the page world, the same path as website fonts.
  await page.addScriptTag({ content: `window.acceptance = (async () => {
    const faces = [['BundleReference','url(/arimo.ttf)'], ['LocalArimoAlias','local("Arimo Regular"),local("Arimo-Regular")'], ['LocalHostAlias','local("MultiZenHostOnly Regular"),local("MultiZenHostOnly-Regular")'], ['LocalThenUrl','local("MultiZenHostOnly Regular"),url(/arimo.ttf)']];
    const loads = {};
    for (const [name, source] of faces) { try { const f=new FontFace(name,source); await f.load(); document.fonts.add(f); loads[name]=f.status; } catch(e) { loads[name]=String(e); } }
    const measure = ${measure.toString()};
    let metrics;
    for(let i=0;i<50;i++){ metrics=measure(${JSON.stringify(sample)}); if(Math.abs(metrics.BundleReference.dom-metrics.serif.dom)>0.1&&Math.abs(metrics.LocalThenUrl.dom-metrics.serif.dom)>0.1&&Math.abs(metrics.StaticLocalThenUrl.dom-metrics.serif.dom)>0.1)break; await new Promise(r=>setTimeout(r,50)); }
    const iframe=document.createElement('iframe'); document.body.append(iframe);
    const iframeCtx=iframe.contentDocument.createElement('canvas').getContext('2d');
    const iframeWidths={}; for(const f of ['serif','Arimo','MultiZenHostOnly','SimSun','system-ui']){iframeCtx.font='40px '+(f==='serif'||f==='system-ui'?f:'"'+f+'",serif');iframeWidths[f]=iframeCtx.measureText(${JSON.stringify(sample)}).width;}
    const worker=await new Promise(resolve=>{ const src='onmessage=()=>{const c=new OffscreenCanvas(1,1).getContext("2d"),r={};for(const f of ["serif","Arimo","MultiZenHostOnly","SimSun","system-ui"]){c.font="40px "+(f==="serif"||f==="system-ui"?f:JSON.stringify(f)+",serif");r[f]=c.measureText(${JSON.stringify(sample)}).width;}postMessage(r)}';const u=URL.createObjectURL(new Blob([src],{type:'text/javascript'}));const w=new Worker(u);const end=r=>{clearTimeout(t);w.terminate();URL.revokeObjectURL(u);resolve(r)};const t=setTimeout(()=>end({error:'timeout'}),5000);w.onmessage=e=>end(e.data);w.onerror=e=>end({error:e.message});w.postMessage(null);});
    return {loads,metrics,iframeWidths,worker};
  })(); window.acceptance.then(value => {const out=document.createElement('pre');out.id='mz-font-origin-result';out.hidden=true;out.textContent=JSON.stringify(value);document.body.append(out)}).catch(error=>{const out=document.createElement('pre');out.id='mz-font-origin-result';out.hidden=true;out.textContent=JSON.stringify({probeError:String(error)});document.body.append(out)});` });
  await page.locator('#mz-font-origin-result').waitFor({ state: 'attached', timeout: 20000 });
  result.camoufox = JSON.parse(await page.locator('#mz-font-origin-result').textContent());
  result.fontRequests = requests;
} catch (error) { result.error = String(error); process.exitCode = 1; }
finally {
  await control?.close(); await context?.close(); await new Promise(resolve => server.close(resolve));
  await writeFile(join(output, 'report.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ output, error: result.error }));
}
