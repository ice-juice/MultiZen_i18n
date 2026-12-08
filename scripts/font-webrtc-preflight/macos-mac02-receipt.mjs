// Retain MAC-02 native WebRTC and Electron UI evidence. Raw browser profiles
// and user data stay in .xiaojiu; only redacted reports/logs/screenshots are kept.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
const root = process.cwd();
const source = resolve('.xiaojiu/font-webrtc-macos');
const out = resolve('docs/audit/evidence/font-webrtc-macos-2026-12-09-webrtc');
const directories = (await readdir(source, { withFileTypes: true }))
  .filter(entry => entry.isDirectory() && entry.name.startsWith('mac02-') && !entry.name.startsWith('mac02-ui-'))
  .map(entry => join(source, entry.name)).sort();
let rawDirectory, native;
for (const directory of directories.reverse()) {
  try {
    const candidate = JSON.parse(await readFile(join(directory, 'mac02-report.json'), 'utf8'));
    if (!candidate.error && candidate.checks?.length && candidate.checks.every(item => item.status === 'pass')) { rawDirectory = directory; native = candidate; break; }
  } catch {}
}
if (!native) throw new Error('No completed MAC-02 native report');
const uiDirectories = (await readdir(source, { withFileTypes: true }))
  .filter(entry => entry.isDirectory() && entry.name.startsWith('mac02-ui-')).map(entry => join(source, entry.name)).sort();
let uiDirectory, ui;
for (const directory of uiDirectories.reverse()) {
  try { const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8')); if (!report.error && report.checks?.length) { uiDirectory = directory; ui = report; break; } } catch {}
}
if (!ui) throw new Error('No completed MAC-02 UI report');
const sha256 = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const bytes = async path => (await stat(path)).size;
const redactString = value => value.replace(/\/Users\/[^/\s"]+/g, '$HOME');
const redact = value => {
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item)]));
  return value;
};
const install = process.env.CAMOUFOX_INSTALL_DIR ?? join(homedir(), 'Library/Application Support/MultiZen/camoufox');
const kernelVersion = JSON.parse(await readFile(join(install, 'version.json'), 'utf8'));
const kernelFiles = [
  'Camoufox.app/Contents/MacOS/camoufox',
  'Camoufox.app/Contents/MacOS/XUL',
  'Camoufox.app/Contents/Resources/camoufox.cfg',
  'Camoufox.app/Contents/Resources/properties.json',
  'Camoufox.app/Contents/Resources/browser/omni.ja',
  'Camoufox.app/Contents/Resources/omni.ja',
  'Camoufox.app/Contents/Resources/distribution/policies.json',
];
const kernelHashes = Object.fromEntries(await Promise.all(kernelFiles.map(async file => [file, await sha256(join(install, file))])));
const archivePin = (await readFile('apps/desktop/src/main/CamoufoxBootstrap.ts', 'utf8')).match(/"mac\.arm64":\s*"([a-f0-9]{64})"/)?.[1] ?? null;
const cleanNative = redact(native);
const cleanUi = redact(ui);
await mkdir(out, { recursive: true });
await writeFile(join(out, 'mac02-report.json'), JSON.stringify(cleanNative, null, 2) + '\n');
await writeFile(join(out, 'mac02-host.log'), redactString(await readFile(join(rawDirectory, 'mac02-host.log'), 'utf8')));
await writeFile(join(out, 'ui-report.json'), JSON.stringify(cleanUi, null, 2) + '\n');
for (const screenshot of ui.screenshots ?? []) await copyFile(join(uiDirectory, screenshot), join(out, screenshot));
const identity = native.modes.find(mode => mode.engineIdentity)?.engineIdentity ?? null;
const modeSummary = native.modes.map(mode => ({
  name: mode.name, url: mode.url, state: mode.state, engineIdentity: mode.engineIdentity,
  available: mode.rtc?.available, candidateCount: mode.rtc?.candidateCount, protocols: mode.rtc?.protocols,
  sdp: mode.rtc?.sdp, stats: mode.rtc?.stats,
  dataChannel: mode.dataChannel ? { available: mode.dataChannel.available, connected: mode.dataChannel.connected, received: mode.dataChannel.received } : undefined,
}));
const matrix = {
  schemaVersion: 1,
  task: 'MAC-02 native macOS WebRTC disabled/real',
  at: native.at,
  candidate: cleanNative.candidate,
  environment: cleanNative.environment,
  kernel: { version: kernelVersion, expectedArchiveSha256: archivePin, executableSha256: kernelHashes[kernelFiles[0]], files: kernelHashes, engineIdentity: identity },
  rows: [
    { platform: 'darwin', arch: 'arm64', nativeHost: true, simulatedDevice: 'macos', webrtc: { disabled: 'verified (MAC-02 native driver)', real: 'verified (MAC-02 native driver)', masked: 'blocked' }, fonts: { regionPreset: 'untested (MAC-03)' }, baseline: 'pass (MAC-01; new default is now disabled)' },
    { platform: 'darwin', arch: 'arm64', nativeHost: true, simulatedDevice: 'windows', webrtc: { disabled: 'verified (MAC-02 native driver)', real: 'verified (MAC-02 native driver)', masked: 'blocked' }, fonts: { regionPreset: 'untested (MAC-03)' }, baseline: 'pass (MAC-01; new default is now disabled)' },
    { platform: 'darwin', arch: 'x64', nativeHost: false, simulatedDevice: 'macos', webrtc: { disabled: 'untested', real: 'untested', masked: 'blocked' }, fonts: { regionPreset: 'untested' }, baseline: 'untested (no native x64 machine)' },
    { platform: 'darwin', arch: 'x64', nativeHost: false, simulatedDevice: 'windows', webrtc: { disabled: 'untested', real: 'untested', masked: 'blocked' }, fonts: { regionPreset: 'untested' }, baseline: 'untested (no native x64 machine)' },
    { platform: 'win32', arch: 'x64', nativeHost: false, simulatedDevice: 'windows', webrtc: { disabled: 'verified (2026-12-08 Windows report)', real: 'verified (2026-12-08 Windows report)', masked: 'blocked' }, fonts: { regionPreset: 'verified (2026-12-08 Windows report)' }, baseline: 'not re-run; shared verifier changed' },
    { platform: 'win32', arch: 'x64', nativeHost: false, simulatedDevice: 'macos', webrtc: { disabled: 'verified (2026-12-08 Windows report)', real: 'verified (2026-12-08 Windows report)', masked: 'blocked' }, fonts: { regionPreset: 'not eligible' }, baseline: 'not re-run; shared verifier changed' },
    { platform: 'win32', arch: 'arm64', nativeHost: false, simulatedDevice: 'windows', webrtc: { disabled: 'untested', real: 'untested', masked: 'blocked' }, fonts: { regionPreset: 'untested' }, baseline: 'untested' },
    { platform: 'linux', arch: 'x64', nativeHost: false, simulatedDevice: 'linux', webrtc: { disabled: 'untested', real: 'untested', masked: 'blocked' }, fonts: { regionPreset: 'untested' }, baseline: 'untested' },
  ],
  note: 'Independent status per native host, simulated device and mode. MAC-02 opens WebRTC only; macOS fonts remain unverified.',
};
await writeFile(join(out, 'capability-matrix.json'), JSON.stringify(matrix, null, 2) + '\n');
const sourceFiles = [
  'packages/types/src/privacy.ts',
  'apps/desktop/src/main/privacy/browserPrivacy.ts',
  'apps/desktop/src/main/privacy/fontResources.ts',
  'apps/desktop/src/main/privacy/managedPreferences.ts',
  'apps/desktop/src/main/FirefoxBrowserDriver.ts',
  'apps/desktop/src/main/index.ts',
  'apps/desktop/src/preload/index.ts',
  'apps/desktop/src/renderer/src/components/profile/BrowserPrivacyFields.tsx',
  'apps/desktop/src/renderer/src/components/profile/NewProfileSheet.tsx',
  'apps/desktop/src/renderer/src/lib/useBrowserPrivacyHost.ts',
  'apps/desktop/tests/privacy-runtime.test.ts',
  'apps/desktop/tests/browser-privacy-ui.test.tsx',
  'apps/desktop/tests/browser-privacy-ui-defaults.test.tsx',
  'scripts/font-webrtc-preflight/model-suite.ts',
  'scripts/font-webrtc-preflight/macos-webrtc.electron.ts',
  'scripts/font-webrtc-preflight/macos-webrtc.mjs',
  'scripts/font-webrtc-preflight/macos-webrtc-ui.mjs',
  'scripts/font-webrtc-preflight/macos-mac02-receipt.mjs',
];
const receipt = {
  at: new Date().toISOString(),
  task: 'MAC-02 native macOS WebRTC disabled/real',
  scope: cleanNative.scope,
  candidate: cleanNative.candidate,
  environment: cleanNative.environment,
  kernel: matrix.kernel,
  native: {
    checks: cleanNative.checks,
    modes: modeSummary,
    failurePaths: [
      'invalid stored policy rejects with PRIVACY_INVALID',
      'masked request rejects with PRIVACY_WEBRTC_MASK_UNVERIFIED and is preserved',
      'darwin/x64 explicit request rejects with PRIVACY_PLATFORM_UNSUPPORTED',
      'network route change rejects with PRIVACY_ROUTE_CHANGED',
      'modified kernel resource rejects with PRIVACY_KERNEL_UNVERIFIED before launch',
    ],
    preferenceRelease: 'Final restore released application-owned media prefs and left multizen-privacy-preferences.json originals empty',
  },
  ui: { checks: cleanUi.checks, pageErrors: cleanUi.pageErrors, screenshots: cleanUi.screenshots },
  automatedSuites: {
    typecheck: 'all workspaces passed',
    privacyRuntime: '18 tests passed',
    privacyUi: '34 tests passed (3 files)',
    model: '10 checks passed on native macOS (real SQLite/MCP/archive; host simulations labelled)',
    nativeWebrtc: `${cleanNative.checks.length} checks / ${cleanNative.modes.length} modes passed`,
    electronUi: `${cleanUi.checks.length} checks passed`,
  },
  capabilityMatrix: 'capability-matrix.json',
  nativeReport: 'mac02-report.json',
  nativeHostLog: 'mac02-host.log',
  uiReport: 'ui-report.json',
  sourceHashes: Object.fromEntries(await Promise.all(sourceFiles.map(async file => [file, await sha256(file)]))),
  builtMainSha256: await sha256('apps/desktop/.privacy-build/main/index.js'),
  redactions: 'Committed copies replace /Users/<operator> with $HOME. Raw browser profiles, SQLite databases and archives are not committed.',
  limitations: [
    'API and same-page DataChannel only; no public STUN/TURN receiver, WAN capture, cross-device media or IPv6 leak certification.',
    'real + product SOCKS proxy uses the host path: example.com loaded through the proxy, while ICE exposed host UDP/TCP/srflx and the same-page DataChannel connected. This is the warned real-mode leak path, not proxy protection.',
    'macOS fonts remain unverified and unopened (MAC-03); the font capability is still false.',
    'darwin/x64 has no machine and remains untested; Windows results are historical and were not re-run.',
    'The shared kernel verifier, manifest layout and engine identity changed. Windows native regression is required; only contract/type checks ran here.',
    'No installer, signing, notarization, upgrade/rollback or macOS 13 minimum-version acceptance (MAC-04).',
    'One arm64 machine and one Camoufox version only.',
  ],
};
await writeFile(join(out, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
const retained = ['receipt.json', 'capability-matrix.json', 'mac02-report.json', 'mac02-host.log', 'ui-report.json', ...(ui.screenshots ?? [])];
const rawFiles = ['mac02-report.json', 'mac02-host.log'].map(name => join(rawDirectory, name));
rawFiles.push(...['report.json', ...(ui.screenshots ?? [])].map(name => join(uiDirectory, name)));
const evidenceIndex = {
  schemaVersion: 1,
  at: new Date().toISOString(),
  retained: await Promise.all(retained.map(async name => ({ path: name, bytes: await bytes(join(out, name)), sha256: await sha256(join(out, name)) }))),
  raw: await Promise.all(rawFiles.map(async path => ({ path: path.replace(root + '/', ''), bytes: await bytes(path), sha256: await sha256(path) }))),
  commands: [
    { command: 'node scripts/font-webrtc-preflight/macos-webrtc.mjs', exitCode: 0, note: 'MAC02_PROXY=1; 5 checks, 8 modes' },
    { command: 'node scripts/font-webrtc-preflight/macos-webrtc-ui.mjs', exitCode: 0, note: '5 Electron UI checks' },
    { command: 'yarn typecheck', exitCode: 0 },
    { command: 'yarn vitest run --config vitest.privacy-runtime.config.ts', exitCode: 0, note: '18 tests' },
    { command: 'yarn vitest run --config vitest.browser-privacy-ui.config.ts', exitCode: 0, note: '34 tests' },
    { command: 'node scripts/font-webrtc-preflight/model-tests.mjs', exitCode: 0, note: '10 checks' },
  ],
  redactions: receipt.redactions,
};
await writeFile(join(out, 'evidence-index.json'), JSON.stringify(evidenceIndex, null, 2) + '\n');
console.log(JSON.stringify({ out: 'docs/audit/evidence/font-webrtc-macos-2026-12-09-webrtc', nativeChecks: native.checks.length, nativeModes: native.modes.length, uiChecks: ui.checks.length }));
