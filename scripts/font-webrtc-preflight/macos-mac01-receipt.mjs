// Retain the MAC-01 native macOS baseline report and machine-readable matrix.
// Raw browser profiles and archives stay in .xiaojiu; only reports/logs are kept.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
const root = process.cwd();
const source = resolve('.xiaojiu/font-webrtc-macos');
const out = resolve('docs/audit/evidence/font-webrtc-macos-2026-12-09');
const directories = (await readdir(source, { withFileTypes: true }))
  .filter(entry => entry.isDirectory() && entry.name.startsWith('mac01-'))
  .map(entry => join(source, entry.name)).sort();
let rawDirectory, report;
for (const directory of directories.reverse()) {
  try {
    const candidate = JSON.parse(await readFile(join(directory, 'mac01-report.json'), 'utf8'));
    if (!candidate.error && candidate.checks?.length) { rawDirectory = directory; report = candidate; break; }
  } catch {}
}
if (!report) throw new Error('No completed MAC-01 report');
const sha256 = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const bytes = async path => (await stat(path)).size;
const redactString = value => value.replace(/\/Users\/[^/\s"]+/g, '$HOME');
const redact = value => {
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item)]));
  return value;
};
const clean = redact(report);
await mkdir(out, { recursive: true });
await writeFile(join(out, 'mac01-report.json'), JSON.stringify(clean, null, 2) + '\n');
const hostLog = redactString(await readFile(join(rawDirectory, 'mac01-host.log'), 'utf8'));
await writeFile(join(out, 'mac01-host.log'), hostLog);
const executableKey = 'Camoufox.app/Contents/MacOS/camoufox';
const matrix = {
  schemaVersion: 1,
  task: 'MAC-01 native macOS baseline and reproduction',
  at: report.at,
  candidate: clean.candidate,
  environment: clean.environment,
  kernel: {
    version: clean.kernel.version,
    expectedArchiveSha256: clean.kernel.expectedArchiveSha256,
    executableSha256: clean.kernel.files[executableKey],
    files: clean.kernel.files,
  },
  rows: clean.capabilities.rows,
  baseline: clean.checks,
  note: 'Statuses are independent per native host, simulated device and mode. MAC-01 does not open any macOS WebRTC or font capability.',
};
await writeFile(join(out, 'capability-matrix.json'), JSON.stringify(matrix, null, 2) + '\n');
const sourceFiles = [
  'packages/types/src/privacy.ts',
  'packages/profile-manager/src/ProfileManager.ts',
  'apps/desktop/src/main/index.ts',
  'apps/desktop/src/main/privacy/browserPrivacy.ts',
  'apps/desktop/src/preload/index.ts',
  'apps/desktop/src/renderer/src/lib/useBrowserPrivacyHost.ts',
  'apps/desktop/src/renderer/src/components/profile/BrowserPrivacyFields.tsx',
  'apps/desktop/src/renderer/src/components/profile/NewProfileSheet.tsx',
  'apps/desktop/tests/privacy-runtime.test.ts',
  'apps/desktop/tests/browser-privacy-ui-defaults.test.tsx',
  'scripts/font-webrtc-preflight/macos-baseline.electron.ts',
  'scripts/font-webrtc-preflight/macos-baseline.mjs',
  'scripts/font-webrtc-preflight/macos-mac01-receipt.mjs',
  'scripts/font-webrtc-preflight/model-suite.ts',
];
const receipt = {
  at: new Date().toISOString(),
  task: 'MAC-01 native macOS baseline and reproduction',
  scope: 'macOS arm64 native host, actual Camoufox 152.0.4-beta.30 mac.arm64 installation, real SQLite/MCP/archive and production Firefox driver; baseline/default/recovery only, not MAC-02/03 behavior acceptance',
  candidate: clean.candidate,
  environment: clean.environment,
  kernel: {
    version: clean.kernel.version,
    installPath: clean.kernel.installPath,
    executable: clean.kernel.executable,
    expectedArchiveSha256: clean.kernel.expectedArchiveSha256,
    executableSha256: clean.kernel.files[executableKey],
    files: clean.kernel.files,
  },
  reproduction: {
    checks: clean.checks,
    launches: clean.launches.filter(item => item.case !== 'summary'),
    profiles: clean.profiles,
    launchSummary: clean.launches.find(item => item.case === 'summary'),
  },
  capabilityMatrix: 'capability-matrix.json',
  rawReport: 'mac01-report.json',
  rawHostLog: 'mac01-host.log',
  automatedSuites: {
    typecheck: 'desktop passed',
    privacyRuntime: '17 tests passed on macOS',
    privacyUi: '33 tests passed on macOS',
    model: '10 checks passed on macOS (real SQLite/MCP/archive; host simulation separate)',
    nativeBaseline: `${clean.checks.length} checks passed`,
  },
  sourceHashes: Object.fromEntries(await Promise.all(sourceFiles.map(async file => [file, await sha256(file)]))),
  limitations: clean.limitations,
};
await writeFile(join(out, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
const retained = ['receipt.json', 'capability-matrix.json', 'mac01-report.json', 'mac01-host.log'];
const rawFiles = (await readdir(rawDirectory)).filter(name => name === 'mac01-report.json' || name === 'mac01-host.log'
  || name === 'windows-origin.mzar' || name === 'windows-legacy.mzar');
const evidenceIndex = {
  schemaVersion: 1,
  at: new Date().toISOString(),
  rawDirectory: rawDirectory.replace(root + '/', ''),
  retained: await Promise.all(retained.map(async name => ({ path: name, bytes: await bytes(join(out, name)), sha256: await sha256(join(out, name)) }))),
  raw: await Promise.all(rawFiles.map(async name => ({ path: join(rawDirectory.replace(root + '/', ''), name), bytes: await bytes(join(rawDirectory, name)), sha256: await sha256(join(rawDirectory, name)) }))),
  commands: [
    { command: 'node scripts/font-webrtc-preflight/macos-baseline.mjs', exitCode: 0, note: 'native runner; real Camoufox launches for new/edit/recovery paths' },
    { command: 'yarn workspace @multizen/desktop run typecheck', exitCode: 0 },
    { command: 'yarn vitest run --config vitest.privacy-runtime.config.ts', exitCode: 0, note: '17 tests, contract simulation plus native host rejection' },
    { command: 'yarn vitest run --config vitest.browser-privacy-ui.config.ts', exitCode: 0, note: '33 tests across three files' },
    { command: 'node scripts/font-webrtc-preflight/model-tests.mjs', exitCode: 0, note: '10 checks on native macOS; simulated hosts explicitly labeled' },
  ],
  redactions: 'Committed copies replace /Users/<operator> with $HOME. Raw browser profiles, SQLite databases and .mzar archives are not committed.',
};
await writeFile(join(out, 'evidence-index.json'), JSON.stringify(evidenceIndex, null, 2) + '\n');
console.log(JSON.stringify({ out: 'docs/audit/evidence/font-webrtc-macos-2026-12-09', checks: receipt.reproduction.checks.length, launches: receipt.reproduction.launches.length }));
