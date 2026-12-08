// Retain MAC-04 full-app and artifact evidence. Raw user data, installed app
// copies and DMG mounts stay local; only redacted reports/screenshots/hashes are kept.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
const root = process.cwd();
const source = resolve('.xiaojiu/font-webrtc-macos');
const out = resolve('docs/audit/evidence/font-webrtc-macos-2026-12-09-install');
const uiDir = join(source, 'mac04-installed'), artifactDir = join(source, 'mac04-artifact');
const ui = JSON.parse(await readFile(join(uiDir, 'report.json'), 'utf8'));
const artifact = JSON.parse(await readFile(join(artifactDir, 'artifact-report.json'), 'utf8'));
const productSmoke = JSON.parse(await readFile(join(source, 'mac04-product-smoke.json'), 'utf8'));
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
const cleanUi = redact(ui), cleanArtifact = redact(artifact), cleanProductSmoke = redact(productSmoke);
await mkdir(out, { recursive: true });
await writeFile(join(out, 'ui-report.json'), JSON.stringify(cleanUi, null, 2) + '\n');
await writeFile(join(out, 'artifact-report.json'), JSON.stringify(cleanArtifact, null, 2) + '\n');
for (const screenshot of ui.screenshots ?? []) await copyFile(join(uiDir, screenshot), join(out, screenshot));
const kernelDir = join(uiDir, 'user-data/camoufox');
const kernelFiles = [
  'Camoufox.app/Contents/MacOS/camoufox', 'Camoufox.app/Contents/MacOS/XUL',
  'Camoufox.app/Contents/Resources/camoufox.cfg', 'Camoufox.app/Contents/Resources/properties.json',
  'Camoufox.app/Contents/Resources/browser/omni.ja', 'Camoufox.app/Contents/Resources/omni.ja',
  'Camoufox.app/Contents/Resources/distribution/policies.json',
];
const kernel = { path: '$HOME/.xiaojiu/font-webrtc-macos/mac04-installed/user-data/camoufox', version: JSON.parse(await readFile(join(kernelDir, 'version.json'), 'utf8')), files: {} };
for (const file of kernelFiles) kernel.files[file] = await sha256(join(kernelDir, file));
kernel.executableSha256 = kernel.files[kernelFiles[0]];
kernel.engineIdentity = ui.created?.privacyState?.engineIdentity;
const matrix = {
  schemaVersion: 1,
  task: 'MAC-04 macOS full application and package acceptance',
  at: new Date().toISOString(),
  candidate: cleanUi.candidate,
  packageSource: { commit: artifact.packageReceipt?.sourceCommit, signingMode: artifact.packageReceipt?.signingMode },
  rows: [
    { platform: 'darwin', arch: 'arm64', nativeHost: true, simulatedDevice: 'macos', webrtc: { disabled: 'verified (MAC-02 + packaged UI/driver)', real: 'verified (MAC-02 + packaged UI/driver)', masked: 'blocked' }, fonts: { regionPreset: 'verified (MAC-03 + packaged UI/driver)', presetRevision: 'camoufox-mac-v1' }, artifact: 'DMG+ZIP installed, ad-hoc signed, Gatekeeper rejected' },
    { platform: 'darwin', arch: 'arm64', nativeHost: true, simulatedDevice: 'windows', webrtc: { disabled: 'verified (MAC-02 + packaged UI/driver)', real: 'verified (MAC-02 + packaged UI/driver)', masked: 'blocked' }, fonts: { regionPreset: 'verified (MAC-03 + packaged UI/driver)', presetRevision: 'camoufox-mac-v1' }, artifact: 'DMG+ZIP installed, ad-hoc signed, Gatekeeper rejected' },
    { platform: 'darwin', arch: 'x64', nativeHost: false, simulatedDevice: 'macos', webrtc: { disabled: 'untested', real: 'untested', masked: 'blocked' }, fonts: { regionPreset: 'untested', presetRevision: 'untested' }, artifact: 'no native x64 build/machine' },
    { platform: 'darwin', arch: 'x64', nativeHost: false, simulatedDevice: 'windows', webrtc: { disabled: 'untested', real: 'untested', masked: 'blocked' }, fonts: { regionPreset: 'untested', presetRevision: 'untested' }, artifact: 'no native x64 build/machine' },
    { platform: 'win32', arch: 'x64', nativeHost: false, simulatedDevice: 'windows', webrtc: { disabled: 'verified (2026-12-08 Windows report)', real: 'verified (2026-12-08 Windows report)', masked: 'blocked' }, fonts: { regionPreset: 'verified (2026-12-08 Windows report)', presetRevision: 'camoufox-win-v1' }, artifact: 'not re-run; shared code changed' },
    { platform: 'win32', arch: 'x64', nativeHost: false, simulatedDevice: 'macos', webrtc: { disabled: 'verified (2026-12-08 Windows report)', real: 'verified (2026-12-08 Windows report)', masked: 'blocked' }, fonts: { regionPreset: 'not eligible', presetRevision: 'camoufox-win-v1' }, artifact: 'not re-run' },
    { platform: 'win32', arch: 'arm64', nativeHost: false, simulatedDevice: 'windows', webrtc: { disabled: 'untested', real: 'untested', masked: 'blocked' }, fonts: { regionPreset: 'untested', presetRevision: 'untested' }, artifact: 'untested' },
    { platform: 'linux', arch: 'x64', nativeHost: false, simulatedDevice: 'linux', webrtc: { disabled: 'untested', real: 'untested', masked: 'blocked' }, fonts: { regionPreset: 'untested', presetRevision: 'untested' }, artifact: 'untested' },
  ],
};
await writeFile(join(out, 'capability-matrix.json'), JSON.stringify(matrix, null, 2) + '\n');
const sourceFiles = [
  'packages/types/src/privacy.ts', 'packages/mcp-server/src/server.ts',
  'apps/desktop/src/main/privacy/browserPrivacy.ts', 'apps/desktop/src/main/privacy/fontResources.ts',
  'apps/desktop/src/main/FirefoxBrowserDriver.ts', 'apps/desktop/src/main/index.ts',
  'apps/desktop/src/renderer/src/components/profile/BrowserPrivacyFields.tsx',
  'apps/desktop/src/renderer/src/components/profile/ProfileEditSheet.tsx',
  'apps/desktop/tests/privacy-runtime.test.ts', 'apps/desktop/tests/browser-privacy-ui.test.tsx',
  'scripts/font-webrtc-preflight/macos-mac04.mjs', 'scripts/font-webrtc-preflight/macos-mac04-artifact.mjs',
  'scripts/font-webrtc-preflight/macos-mac04-receipt.mjs',
];
const receipt = {
  at: new Date().toISOString(),
  task: 'MAC-04 macOS full application and package acceptance',
  status: 'PASS_WITH_FINDINGS',
  scope: 'macOS 26.7 arm64; current source commit 3183e012; actual DMG/ZIP, ad-hoc signed .app installed from DMG, isolated user data, cloned measured Camoufox kernel; full UI→IPC→SQLite→production driver flows; no Developer ID/notarization, no upgrade/rollback, no macOS 13 machine',
  candidate: cleanUi.candidate,
  packageSource: { commit: artifact.packageReceipt?.sourceCommit, signingMode: artifact.packageReceipt?.signingMode },
  environment: { os: '26.7', build: '25G229', arch: 'arm64', rosetta: '0', electron: '33.4.11', node: '20.18.3', chrome: '130.0.6723.191' },
  artifacts: cleanArtifact.artifacts,
  package: {
    installed: { binary: '$HOME/.xiaojiu/font-webrtc-macos/mac04-artifact/Applications/MultiZen.app/Contents/MacOS/MultiZen', executableSha256: cleanArtifact.installedExecutableSha256, infoPlist: cleanArtifact.infoPlist, file: cleanArtifact.binaryFile },
    signature: cleanArtifact.signature, gatekeeper: cleanArtifact.gatekeeper, notarization: cleanArtifact.notarization,
    xray: cleanArtifact.xray, receipt: cleanArtifact.packageReceipt,
  },
  kernel,
  ui: { checks: cleanUi.checks, flows: cleanUi.flows, findings: cleanUi.findings, screenshots: cleanUi.screenshots, mcp: cleanUi.mcp, created: cleanUi.created },
  productSmoke: cleanProductSmoke,
  checks: { ui: cleanUi.checks.length, artifact: cleanArtifact.checks.length, statuses: { ui: cleanUi.status, artifact: cleanArtifact.status } },
  capabilityMatrix: 'capability-matrix.json',
  sourceHashes: Object.fromEntries(await Promise.all(sourceFiles.map(async file => [file, await sha256(file)]))),
  redactions: 'Committed copies replace /Users/<operator> with $HOME and measured public IPv4/IPv6 with documentation ranges. Raw user data, installed app copies, DMG mount and archives are not committed.',
  findings: [
    ...(cleanUi.findings ?? []),
    { id: 'xray-preflight', detail: 'Packaged startup/product smoke reached the UI but failed XRAY_PREFLIGHT_FAILED in this environment; Xray transport/resource behavior is outside this font/WebRTC acceptance and remains unverified.' },
    { id: 'signing', detail: 'Ad-hoc signed, no Developer ID/TeamIdentifier, not notarized; Gatekeeper spctl rejects. Not a distributable signed release.' },
    { id: 'upgrade-rollback', detail: 'No upgrade/rollback or auto-update acceptance was performed.' },
    { id: 'macos13', detail: 'Tested on macOS 26.7 only; LSMinimumSystemVersion 11.0, macOS 13 remains pending.' },
    { id: 'proxy-ui', detail: 'Proxy facts were verified through a separate profile and shared IPC; an existing network-managed profile was not mutated by the UI match action.' },
  ],
  limitations: [
    'Actual DMG/ZIP installation was verified; no Developer ID, notarization or stapling.',
    'Xray preflight failed in the packaged smoke; font/WebRTC UI and driver flows still passed.',
    'macOS 13 minimum-system and macOS x64 are untested.',
    'No upgrade/rollback, auto-update or full public release acceptance.',
    'Font/WebRTC leak behavior was verified in MAC-02/MAC-03 native runners; MAC-04 verifies app persistence and production-driver launch, not a second leak test.',
  ],
};
await writeFile(join(out, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
const retained = ['receipt.json', 'capability-matrix.json', 'ui-report.json', 'artifact-report.json', ...(ui.screenshots ?? [])];
const raw = [
  '.xiaojiu/font-webrtc-macos/mac04-installed/report.json',
  '.xiaojiu/font-webrtc-macos/mac04-artifact/artifact-report.json',
  '.xiaojiu/font-webrtc-macos/mac04-product-smoke.json',
  ...(ui.screenshots ?? []).map(name => `.xiaojiu/font-webrtc-macos/mac04-installed/${name}`),
];
const evidenceIndex = {
  schemaVersion: 1,
  at: new Date().toISOString(),
  retained: await Promise.all(retained.map(async name => ({ path: name, bytes: await bytes(join(out, name)), sha256: await sha256(join(out, name)) }))),
  raw: await Promise.all(raw.map(async path => ({ path, bytes: await bytes(resolve(path)), sha256: await sha256(resolve(path)) }))),
  commands: [
    { command: 'yarn workspace @multizen/desktop build:mac:arm64', exitCode: 0, note: 'official Xray staging + electron-builder; package receipt sourceCommit 3183e012' },
    { command: 'node scripts/font-webrtc-preflight/macos-mac04.mjs (packaged build)', exitCode: 0, note: '11 checks' },
    { command: 'node scripts/font-webrtc-preflight/macos-mac04-artifact.mjs', exitCode: 0, note: '8 artifact checks' },
    { command: 'node scripts/font-webrtc-preflight/macos-mac04.mjs (DMG-installed copy)', exitCode: 0, note: '11 checks' },
    { command: 'node apps/desktop/scripts/xray/tests/product-package-smoke.mjs', exitCode: 0, note: 'smoke FAIL XRAY_PREFLIGHT_FAILED; retained as finding' },
  ],
  redactions: receipt.redactions,
};
await writeFile(join(out, 'evidence-index.json'), JSON.stringify(evidenceIndex, null, 2) + '\n');
console.log(JSON.stringify({ out: 'docs/audit/evidence/font-webrtc-macos-2026-12-09-install', uiChecks: ui.checks.length, artifactChecks: artifact.checks.length, status: receipt.status }));
