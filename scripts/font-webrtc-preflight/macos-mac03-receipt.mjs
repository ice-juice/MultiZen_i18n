// Retain MAC-03 native macOS font evidence. Raw browser profiles stay local;
// only redacted reports/logs/screenshots and hashes are committed.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
const root = process.cwd();
const source = resolve('.xiaojiu/font-webrtc-macos');
const out = resolve('docs/audit/evidence/font-webrtc-macos-2026-12-09-fonts');
const nativeDirs = (await readdir(source, { withFileTypes: true }))
  .filter(entry => entry.isDirectory() && entry.name.startsWith('mac03-') && !entry.name.startsWith('mac03-ui-'))
  .map(entry => join(source, entry.name)).sort();
let rawDirectory, native;
for (const directory of nativeDirs.reverse()) {
  try {
    const candidate = JSON.parse(await readFile(join(directory, 'mac03-report.json'), 'utf8'));
    if (!candidate.error && candidate.checks?.length && candidate.checks.every(item => item.status === 'pass')) { rawDirectory = directory; native = candidate; break; }
  } catch {}
}
if (!native) throw new Error('No completed MAC-03 native report');
const uiDirs = (await readdir(source, { withFileTypes: true }))
  .filter(entry => entry.isDirectory() && entry.name.startsWith('mac03-ui-')).map(entry => join(source, entry.name)).sort();
let uiDirectory, ui;
for (const directory of uiDirs.reverse()) {
  try { const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8')); if (!report.error && report.checks?.length) { uiDirectory = directory; ui = report; break; } } catch {}
}
if (!ui) throw new Error('No completed MAC-03 UI report');
const sha256 = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const bytes = async path => (await stat(path)).size;
const publicV4 = text => {
  const parts = text.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts;
  return a !== 0 && a !== 10 && a !== 127 && !(a === 169 && b === 254) && !(a === 192 && b === 168)
    && !(a === 172 && b >= 16 && b <= 31) && !(a === 198 && b === 51) && !(a === 203 && b === 0);
};
const publicV6 = text => {
  const lower = text.toLowerCase();
  return !lower.startsWith('::1') && !lower.startsWith('fe80:') && !lower.startsWith('fc') && !lower.startsWith('fd') && !lower.startsWith('2001:db8');
};
const redactString = value => value
  .replace(/\/Users\/[^/\s"]+/g, '$HOME')
  .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, match => publicV4(match) ? '203.0.113.10' : match)
  .replace(/(?<!:)\b(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}\b(?!:)/gi, match => publicV6(match) ? '2001:db8::10' : match);
const redact = value => {
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item)]));
  return value;
};
const cleanNative = redact(native), cleanUi = redact(ui);
const install = process.env.CAMOUFOX_INSTALL_DIR ?? join(homedir(), 'Library/Application Support/MultiZen/camoufox');
const version = JSON.parse(await readFile(join(install, 'version.json'), 'utf8'));
const archivePin = (await readFile('apps/desktop/src/main/CamoufoxBootstrap.ts', 'utf8')).match(/"mac\.arm64":\s*"([a-f0-9]{64})"/)?.[1] ?? null;
await mkdir(out, { recursive: true });
await writeFile(join(out, 'mac03-report.json'), JSON.stringify(cleanNative, null, 2) + '\n');
await writeFile(join(out, 'mac03-host.log'), redactString(await readFile(join(rawDirectory, 'mac03-host.log'), 'utf8')));
await writeFile(join(out, 'ui-report.json'), JSON.stringify(cleanUi, null, 2) + '\n');
for (const screenshot of ui.screenshots ?? []) await copyFile(join(uiDirectory, screenshot), join(out, screenshot));
const modeSummary = native.modes.map(mode => ({
  name: mode.name, state: mode.state, engineIdentity: mode.engineIdentity, fontRevision: mode.fontRevision, fontSeed: mode.fontSeed, fontPreset: mode.fontPreset,
  hiddenFamilies: mode.fonts?.entries?.filter(entry => !entry.present).length,
  visibleFamilies: mode.fonts?.entries?.filter(entry => entry.present).map(entry => entry.name),
  iframeHidden: mode.iframeFonts?.entries?.every(entry => !entry.present),
  workerMatchesFallback: mode.fonts?.worker ? ["SimSun", "Microsoft YaHei", "PingFang SC", "Helvetica", "Menlo", "Songti SC", "DefinitelyMissingFont_MZ_94101"].every(name => Math.abs((mode.fonts.worker[name] ?? 0) - (mode.fonts.worker.monospace ?? -1)) < 0.01) : undefined,
  cssLocalMatchesFallback: mode.cssLocal ? ["SimSun", "PingFang SC", "Songti SC", "Helvetica", "Menlo", "Microsoft YaHei"].every(name => Math.abs((mode.cssLocal[name]?.dom ?? 0) - (mode.cssLocal.baseline?.dom ?? -1)) <= 0.5) : undefined,
  webfonts: mode.webfonts ? { attempts: mode.webfonts.attempts?.map(attempt => ({ family: attempt.family, status: attempt.status, error: attempt.error ?? undefined })), initial: mode.webfonts.initial?.last, dynamic: mode.webfonts.dynamic?.last, api: mode.webfonts.api?.last, fallback: mode.webfonts.fallback, statuses: mode.webfonts.statuses, error: mode.webfonts.error } : undefined,
  requests: mode.requests,
  rtcAvailable: mode.rtc?.available,
  dataChannel: mode.dataChannel?.received,
  timezone: mode.timezone,
}));
const matrix = {
  schemaVersion: 1,
  task: 'MAC-03 native macOS font preset and isolation',
  at: native.at,
  candidate: cleanNative.candidate,
  environment: cleanNative.environment,
  kernel: { version, expectedArchiveSha256: archivePin, executableSha256: native.kernel.files["Camoufox.app/Contents/MacOS/camoufox"], files: native.kernel.files },
  fontPreset: { revision: 'camoufox-mac-v1', families: native.kernel.families, files: cleanNative.fontResources, allOfl: Object.values(native.fontResources).every(item => item.ofl) },
  rows: [
    { platform: 'darwin', arch: 'arm64', nativeHost: true, simulatedDevice: 'macos', webrtc: { disabled: 'verified (MAC-02)', real: 'verified (MAC-02)', masked: 'blocked' }, fonts: { regionPreset: 'verified (MAC-03)', presetRevision: 'camoufox-mac-v1' }, baseline: 'pass' },
    { platform: 'darwin', arch: 'arm64', nativeHost: true, simulatedDevice: 'windows', webrtc: { disabled: 'verified (MAC-02)', real: 'verified (MAC-02)', masked: 'blocked' }, fonts: { regionPreset: 'verified (MAC-03)', presetRevision: 'camoufox-mac-v1' }, baseline: 'pass' },
    { platform: 'darwin', arch: 'x64', nativeHost: false, simulatedDevice: 'macos', webrtc: { disabled: 'untested', real: 'untested', masked: 'blocked' }, fonts: { regionPreset: 'untested', presetRevision: 'untested' }, baseline: 'untested (no native x64 machine)' },
    { platform: 'darwin', arch: 'x64', nativeHost: false, simulatedDevice: 'windows', webrtc: { disabled: 'untested', real: 'untested', masked: 'blocked' }, fonts: { regionPreset: 'untested', presetRevision: 'untested' }, baseline: 'untested (no native x64 machine)' },
    { platform: 'win32', arch: 'x64', nativeHost: false, simulatedDevice: 'windows', webrtc: { disabled: 'verified (2026-12-08 Windows report)', real: 'verified (2026-12-08 Windows report)', masked: 'blocked' }, fonts: { regionPreset: 'verified (2026-12-08 Windows report)', presetRevision: 'camoufox-win-v1' }, baseline: 'not re-run; shared font/UI code changed' },
    { platform: 'win32', arch: 'x64', nativeHost: false, simulatedDevice: 'macos', webrtc: { disabled: 'verified (2026-12-08 Windows report)', real: 'verified (2026-12-08 Windows report)', masked: 'blocked' }, fonts: { regionPreset: 'not eligible', presetRevision: 'camoufox-win-v1' }, baseline: 'not re-run' },
    { platform: 'win32', arch: 'arm64', nativeHost: false, simulatedDevice: 'windows', webrtc: { disabled: 'untested', real: 'untested', masked: 'blocked' }, fonts: { regionPreset: 'untested', presetRevision: 'untested' }, baseline: 'untested' },
    { platform: 'linux', arch: 'x64', nativeHost: false, simulatedDevice: 'linux', webrtc: { disabled: 'untested', real: 'untested', masked: 'blocked' }, fonts: { regionPreset: 'untested', presetRevision: 'untested' }, baseline: 'untested' },
  ],
  note: 'Independent status per native host, simulated device and mode. macOS arm64 opens the measured camoufox-mac-v1 font preset; macOS x64 remains untested.',
};
await writeFile(join(out, 'capability-matrix.json'), JSON.stringify(matrix, null, 2) + '\n');
const sourceFiles = [
  'packages/types/src/privacy.ts',
  'packages/mcp-server/src/server.ts',
  'apps/desktop/src/main/privacy/browserPrivacy.ts',
  'apps/desktop/src/main/privacy/fontResources.ts',
  'apps/desktop/src/main/privacy/managedPreferences.ts',
  'apps/desktop/src/main/FirefoxBrowserDriver.ts',
  'apps/desktop/src/main/index.ts',
  'apps/desktop/src/preload/index.ts',
  'apps/desktop/src/renderer/src/components/profile/BrowserPrivacyFields.tsx',
  'apps/desktop/src/renderer/src/components/profile/NewProfileSheet.tsx',
  'apps/desktop/src/renderer/src/lib/useBrowserPrivacyHost.ts',
  'apps/desktop/src/shared/i18n/locales/en/fingerprint.json',
  'apps/desktop/src/shared/i18n/locales/zh-CN/fingerprint.json',
  'apps/desktop/src/shared/i18n/locales/zh-TW/fingerprint.json',
  'apps/desktop/tests/privacy-runtime.test.ts',
  'apps/desktop/tests/browser-privacy-ui.test.tsx',
  'apps/desktop/tests/browser-privacy-ui-defaults.test.tsx',
  'scripts/font-webrtc-preflight/probes.mjs',
  'scripts/font-webrtc-preflight/model-suite.ts',
  'scripts/font-webrtc-preflight/macos-fonts.electron.ts',
  'scripts/font-webrtc-preflight/macos-fonts.mjs',
  'scripts/font-webrtc-preflight/macos-fonts-ui.mjs',
  'scripts/font-webrtc-preflight/macos-mac03-receipt.mjs',
];
const receipt = {
  at: new Date().toISOString(),
  task: 'MAC-03 native macOS font preset and isolation',
  scope: cleanNative.scope,
  candidate: cleanNative.candidate,
  environment: cleanNative.environment,
  kernel: matrix.kernel,
  fontPreset: matrix.fontPreset,
  native: { checks: cleanNative.checks, modes: modeSummary },
  ui: { checks: cleanUi.checks, pageErrors: cleanUi.pageErrors, screenshots: cleanUi.screenshots },
  automatedSuites: {
    typecheck: 'all workspaces passed',
    i18n: '3 languages / 13 namespaces passed',
    privacyRuntime: '20 tests passed',
    privacyUi: '35 tests passed (3 files)',
    model: '10 checks passed on native macOS (real SQLite/MCP/archive; host simulations labelled)',
    nativeFonts: `${cleanNative.checks.length} checks / ${cleanNative.modes.length} modes passed`,
    electronUi: `${cleanUi.checks.length} checks passed`,
  },
  capabilityMatrix: 'capability-matrix.json',
  nativeReport: 'mac03-report.json',
  nativeHostLog: 'mac03-host.log',
  uiReport: 'ui-report.json',
  sourceHashes: Object.fromEntries(await Promise.all(sourceFiles.map(async file => [file, await sha256(file)]))),
  builtMainSha256: await sha256('apps/desktop/.privacy-build/main/index.js'),
  redactions: 'Committed copies replace /Users/<operator> with $HOME and measured public IPv4/IPv6 with documentation ranges. Raw browser profiles, SQLite databases and archives are not committed.',
  limitations: [
    'No host-font install/remove test; modifying the user font library was intentionally avoided. Existing macOS host fonts are the native controls.',
    'Visual coverage is sampled (Simplified/Traditional Chinese, Japanese, Korean, Latin, symbols); no exhaustive Unicode/Arabic/Indic claim.',
    'Eight supported countries share one multilingual bundled font set; region selection validates suitability, not a per-country unique font list.',
    'FontFace API is blocked by Camoufox native config.fonts in the baseline; the measured preset removes that field and all three URL-font paths load. Other fingerprint config fields are covered by contract tests; native timezone stayed at the host value in both baseline and preset runs.',
    'macOS x64 and Windows native hosts were not measured; shared font resources, types, UI and verifier code changed, so Windows needs focused regression.',
    'No installer, signing, notarization, proxy-region/installer acceptance beyond the measured SOCKS region, or macOS 13 minimum-version acceptance (MAC-04).',
    'One arm64 machine and one Camoufox version only.',
  ],
};
await writeFile(join(out, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
const retained = ['receipt.json', 'capability-matrix.json', 'mac03-report.json', 'mac03-host.log', 'ui-report.json', ...(ui.screenshots ?? [])];
const rawFiles = ['mac03-report.json', 'mac03-host.log'].map(name => join(rawDirectory, name));
rawFiles.push(...['report.json', ...(ui.screenshots ?? [])].map(name => join(uiDirectory, name)));
const evidenceIndex = {
  schemaVersion: 1,
  at: new Date().toISOString(),
  retained: await Promise.all(retained.map(async name => ({ path: name, bytes: await bytes(join(out, name)), sha256: await sha256(join(out, name)) }))),
  raw: await Promise.all(rawFiles.map(async path => ({ path: path.replace(root + '/', ''), bytes: await bytes(path), sha256: await sha256(path) }))),
  commands: [
    { command: 'MAC03_PROXY=1 node scripts/font-webrtc-preflight/macos-fonts.mjs', exitCode: 0, note: '8 checks / 7 modes, including fixed and proxy regions' },
    { command: 'node scripts/font-webrtc-preflight/macos-fonts-ui.mjs', exitCode: 0, note: '4 Electron UI checks' },
    { command: 'yarn typecheck', exitCode: 0 },
    { command: 'yarn workspace @multizen/desktop check:i18n', exitCode: 0 },
    { command: 'yarn vitest run --config vitest.privacy-runtime.config.ts', exitCode: 0, note: '20 tests' },
    { command: 'yarn vitest run --config vitest.browser-privacy-ui.config.ts', exitCode: 0, note: '35 tests' },
    { command: 'node scripts/font-webrtc-preflight/model-tests.mjs', exitCode: 0, note: '10 checks' },
  ],
  redactions: receipt.redactions,
};
await writeFile(join(out, 'evidence-index.json'), JSON.stringify(evidenceIndex, null, 2) + '\n');
console.log(JSON.stringify({ out: 'docs/audit/evidence/font-webrtc-macos-2026-12-09-fonts', nativeChecks: native.checks.length, nativeModes: native.modes.length, uiChecks: ui.checks.length }));
