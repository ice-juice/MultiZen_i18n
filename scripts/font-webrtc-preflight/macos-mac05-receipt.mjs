// Retain MAC-05 prerequisite evidence. This does NOT open masked mode.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
const root = process.cwd();
const source = resolve('.xiaojiu/font-webrtc-macos/mac05-1796752900369');
const out = resolve('docs/audit/evidence/font-webrtc-macos-2026-12-09-masked');
const raw = JSON.parse(await readFile(join(source, 'preflight-report.json'), 'utf8'));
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
const clean = redact(raw);
await mkdir(out, { recursive: true });
await writeFile(join(out, 'preflight-report.json'), JSON.stringify(clean, null, 2) + '\n');
const matrix = {
  schemaVersion: 1,
  task: 'MAC-05 masked WebRTC public-transport certification',
  at: new Date().toISOString(),
  candidate: clean.candidate,
  status: 'BLOCKED',
  rows: [
    { platform: 'darwin', arch: 'arm64', simulatedDevice: 'macos', masked: 'blocked', reason: 'no controlled public STUN/TURN receiver, capture, second device or IPv6 path' },
    { platform: 'darwin', arch: 'arm64', simulatedDevice: 'windows', masked: 'blocked', reason: 'same prerequisites absent' },
    { platform: 'darwin', arch: 'x64', simulatedDevice: 'macos/windows', masked: 'blocked', reason: 'no native x64 candidate' },
    { platform: 'win32', arch: 'x64', simulatedDevice: 'windows', masked: 'blocked', reason: 'public transport not certified (2026-12-08 local-only)' },
    { platform: 'win32', arch: 'x64', simulatedDevice: 'macos', masked: 'blocked', reason: 'public transport not certified' },
    { platform: 'win32', arch: 'arm64', simulatedDevice: 'windows', masked: 'blocked', reason: 'untested' },
    { platform: 'linux', arch: 'x64', simulatedDevice: 'linux', masked: 'blocked', reason: 'untested' },
  ],
};
await writeFile(join(out, 'capability-matrix.json'), JSON.stringify(matrix, null, 2) + '\n');
const receipt = {
  at: new Date().toISOString(),
  task: 'MAC-05 WebRTC masked public-transport certification',
  status: 'BLOCKED',
  candidate: clean.candidate,
  host: clean.host,
  conclusion: clean.conclusion,
  prerequisites: clean.prerequisites,
  observations: clean.observations,
  checks: clean.checks,
  maskedGate: {
    resolveError: 'PRIVACY_WEBRTC_MASK_UNVERIFIED',
    uiOptionDisabled: true,
    implementation: 'none',
    evidence: [
      'MAC-02 native driver rejected masked before launch',
      'MAC-04 UI keeps the masked option disabled',
      'privacy-runtime contract test rejects masked on both engines',
    ],
  },
  requirementsToUnblock: [
    'Provide a controlled public STUN/TURN endpoint with credentials, server console and receiver source-address logs.',
    'Capture WAN traffic with a privileged position (root/BPF/controlled network) and compare direct, HTTP/SOCKS and Xray paths.',
    'Verify IPv4, IPv6, mDNS, candidate/SDP/stat paths and actual remote source address; public candidate display alone is insufficient.',
    'Provide a second device/remote peer for cross-device DataChannel, audio/video and TURN/TCP/TLS.',
    'Exercise proxy disconnect, route change, address expiry and failure fallback without silently falling back to real.',
    'Implement a masked candidate only after the above design; then repeat on macOS arm64/x64 and Windows before opening the capability.',
  ],
  noCapabilityOpened: true,
  evidence: {
    mac02Masked: 'docs/audit/evidence/font-webrtc-macos-2026-12-09-webrtc/receipt.json',
    mac04Ui: 'docs/audit/evidence/font-webrtc-macos-2026-12-09-install/ui-report.json',
    contractTest: 'privacy-runtime.test.ts: rejects masked requests on both engines',
  },
  sourceHashes: Object.fromEntries(await Promise.all([
    'packages/types/src/privacy.ts',
    'apps/desktop/src/main/privacy/browserPrivacy.ts',
    'apps/desktop/src/renderer/src/components/profile/BrowserPrivacyFields.tsx',
    'apps/desktop/tests/privacy-runtime.test.ts',
    'scripts/font-webrtc-preflight/macos-masked-preflight.mjs',
    'scripts/font-webrtc-preflight/macos-mac05-receipt.mjs',
  ].map(async file => [file, await sha256(resolve(file))]))),
  redactions: 'Committed copies replace /Users/<operator> with $HOME and public IPv4/IPv6 with documentation ranges; observed egress hashes remain non-reversible identifiers.',
};
await writeFile(join(out, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
const retained = ['receipt.json', 'capability-matrix.json', 'preflight-report.json'];
const index = {
  schemaVersion: 1,
  at: new Date().toISOString(),
  retained: await Promise.all(retained.map(async name => ({ path: name, bytes: await bytes(join(out, name)), sha256: await sha256(join(out, name)) }))),
  raw: [{ path: '.xiaojiu/font-webrtc-macos/mac05-1796752900369/preflight-report.json', bytes: await bytes(join(source, 'preflight-report.json')), sha256: await sha256(join(source, 'preflight-report.json')) }],
  commands: [
    { command: 'node scripts/font-webrtc-preflight/macos-masked-preflight.mjs', exitCode: 0, note: 'prerequisite inventory; status BLOCKED' },
    { command: 'yarn vitest run --config vitest.privacy-runtime.config.ts -t "rejects masked"', exitCode: 0, note: '1 passed / 19 skipped' },
  ],
  redactions: receipt.redactions,
};
await writeFile(join(out, 'evidence-index.json'), JSON.stringify(index, null, 2) + '\n');
console.log(JSON.stringify({ out: 'docs/audit/evidence/font-webrtc-macos-2026-12-09-masked', status: receipt.status, prerequisitesMissing: receipt.checks.filter(item => item.status === 'missing').length }));
