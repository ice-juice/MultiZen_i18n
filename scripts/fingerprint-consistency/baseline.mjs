import { createRequire } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { resolve, join } from 'node:path';

// Run with a real Node executable. The child uses Electron's SQLite ABI and
// builds launch options only: no browser, user database, or remote site opens.
const root = process.cwd();
const baseline = resolve(process.argv[2] ?? '.xiaojiu/fingerprint-consistency/2026-12-09-baseline');
const require = createRequire(join(root, 'apps/desktop/package.json'));
const manifest = JSON.parse(await readFile(join(baseline, 'manifest.json'), 'utf8'));
const childSource = String.raw`
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
const require = createRequire(resolve('apps/desktop/package.json'));
const baseline = process.env.MULTIZEN_FINGERPRINT_BASELINE;
async function source(relative) {
  const result = await require('esbuild').build({ entryPoints: [join(baseline, 'source', relative)],
    bundle: true, platform: 'node', format: 'cjs', write: false,
    alias: { '@multizen/types': resolve('packages/types/src/index.ts') }, logLevel: 'silent' });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, module, module.exports);
  return module.exports;
}
const { generateFingerprint, reconcileFingerprint } = await source('packages/profile-manager/src/fingerprint.ts');
const { camoufoxConfigForProfile } = await source('apps/desktop/src/main/firefoxFingerprint.ts');
const fingerprint = { ...reconcileFingerprint(generateFingerprint('baseline-identity'), {
  device: 'windows-laptop-intel', localeId: 'en-US', screen: { width: 1280, height: 720 }, hardwareConcurrency: 8,
}), seed: 'baseline-identity' };
const profile = { id: 'baseline-profile', fingerprint };
const { launchOptions } = await import(pathToFileURL(require.resolve('camoufox-js')).href);
const keys = ['navigator.hardwareConcurrency', 'screen.width', 'screen.height', 'screen.availWidth',
  'screen.availHeight', 'window.outerWidth', 'window.outerHeight', 'fonts:spacing_seed', 'audio:seed',
  'canvas:seed', 'canvas:aaOffset', 'webGl:vendor', 'webGl:renderer'];
const runs = [];
for (let i = 0; i < 10; i++) {
  const options = await launchOptions({ ...camoufoxConfigForProfile(profile), headless: false,
    exclude_addons: ['UBO'], env: {}, ff_version: 152,
    executable_path: resolve('apps/desktop/release/network-acceptance/engines/camoufox/camoufox.exe') });
  const chunks = Object.entries(options.env).filter(([key]) => /^CAMOU_CONFIG_\d+$/.test(key))
    .sort(([a], [b]) => Number(a.slice(13)) - Number(b.slice(13)));
  const config = JSON.parse(chunks.map(([, value]) => value).join(''));
  runs.push({ values: Object.fromEntries(keys.filter(key => key in config).map(key => [key, config[key]])),
    availableExceedsScreen: config['screen.availWidth'] > config['screen.width'] || config['screen.availHeight'] > config['screen.height'],
    viewportOmitted: options.viewport === undefined });
}
const nativeSeed = fp => 10000 + parseInt(createHash('sha256').update(fp.seed ?? profile.id).digest('hex').slice(0, 8), 16) % 90000;
const generated = generateFingerprint();
console.log(JSON.stringify({ boundary: 'Frozen pre-fix source; actual installed launchOptions; no browser started',
  runs, findings: { seedNotSaved: generated.seed === undefined,
    regenerationKeepsNativeSeed: nativeSeed(fingerprint) === nativeSeed({ ...fingerprint, ...generated }),
    noiseDrifts: new Set(runs.map(run => run.values['canvas:seed'])).size > 1,
    invalidScreenCount: runs.filter(run => run.availableExceedsScreen).length } }));
`;
const output = execFileSync(require('electron'), ['--input-type=module'], {
  cwd: root, input: childSource, encoding: 'utf8', windowsHide: true, timeout: 60000,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', MULTIZEN_FINGERPRINT_BASELINE: baseline },
});
const result = JSON.parse(output.trim());
const dependency = require.resolve('camoufox-js');
const bytes = await readFile(dependency);
const report = { ...result, at: new Date().toISOString(), sourceManifest: manifest,
  dependency: { version: '0.12.0', entrySha256: createHash('sha256').update(bytes).digest('hex') } };
await writeFile(join(baseline, 'baseline-report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ report: join(baseline, 'baseline-report.json'), runs: result.runs.length, findings: result.findings }));
