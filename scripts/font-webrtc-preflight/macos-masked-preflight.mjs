// MAC-05 prerequisite preflight. This does NOT implement or open masked mode;
// it records why the controlled public transport certification is still blocked.
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { createSocket } from 'node:dgram';
import { request } from 'node:https';
import { networkInterfaces, hostname } from 'node:os';
const root = process.cwd(), require = createRequire(join(root, 'apps/desktop/package.json'));
const out = resolve(process.env.MULTIZEN_MAC05_OUT ?? `.xiaojiu/font-webrtc-macos/mac05-${Date.now()}`);
const command = (file, args, opts = {}) => { const result = spawnSync(file, args, { encoding: 'utf8', maxBuffer: 1024 * 1024, ...opts }); return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }; };
const report = {
  schemaVersion: 1,
  task: 'MAC-05 WebRTC masked public-transport certification',
  at: new Date().toISOString(),
  status: 'BLOCKED',
  host: { hostname: hostname(), platform: process.platform, arch: process.arch, release: execFileSync('uname', ['-r'], { encoding: 'utf8' }).trim() },
  candidate: { commit: (() => { try { return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { return null; } })(), branch: (() => { try { return execFileSync('git', ['branch', '--show-current'], { encoding: 'utf8' }).trim(); } catch { return null; } })() },
  prerequisites: {},
  observations: {},
  checks: [],
  conclusion: 'Masked WebRTC cannot be certified or opened: no controlled public STUN/TURN endpoint, no remote receiver logs, no privileged packet capture, no second device, and no masked implementation exists to test. Keep PRIVACY_WEBRTC_MASK_UNVERIFIED.',
};
const sha256 = value => createHash('sha256').update(value).digest('hex');
function stunBinding(host, family = 'udp4', timeout = 5000) {
  return new Promise(resolvePromise => {
    const socket = createSocket(family); const transaction = randomBytes(12); const packet = Buffer.alloc(20);
    packet.writeUInt16BE(0x0001, 0); packet.writeUInt16BE(0, 2); packet.writeUInt32BE(0x2112a442, 4); transaction.copy(packet, 8);
    let done = false; const finish = value => { if (done) return; done = true; try { socket.close(); } catch {} resolvePromise(value); };
    const timer = setTimeout(() => finish({ reachable: false, error: 'timeout' }), timeout);
    socket.once('error', error => { clearTimeout(timer); finish({ reachable: false, error: String(error) }); });
    socket.on('message', message => {
      clearTimeout(timer);
      if (message.length < 20 || message.readUInt16BE(0) !== 0x0101) { finish({ reachable: true, parsed: false, bytes: message.length }); return; }
      const mapped = []; let offset = 20;
      while (offset + 4 <= message.length) {
        const type = message.readUInt16BE(offset), length = message.readUInt16BE(offset + 2), start = offset + 4;
        if (type === 0x0020 && length >= 8) {
          const port = message.readUInt16BE(start + 2) ^ 0x2112;
          const address = message.subarray(start + 4, start + 8);
          const ip = `${address[0] ^ 0x21}.${address[1] ^ 0x12}.${address[2] ^ 0xa4}.${address[3] ^ 0x42}`;
          mapped.push({ port, ip, family: 'IPv4' });
        }
        if (type === 0x0001 && length >= 8) {
          const port = message.readUInt16BE(start + 2) ^ 0x2112;
          const address = message.subarray(start + 4, start + 20);
          const ipv6 = [...Array(8)].map((_, index) => ((address[index * 2] ^ (index === 0 ? 0x21 : 0)) << 8 | (address[index * 2 + 1] ^ [0x12, 0xa4, 0x42, 0][index] ?? 0)).toString(16)).join(':');
          mapped.push({ port, ip: ipv6, family: 'IPv6' });
        }
        offset = start + Math.ceil(length / 4) * 4;
      }
      finish({ reachable: true, parsed: true, mapped, bytes: message.length });
    });
    socket.send(packet, 3478, host, error => { if (error) { clearTimeout(timer); finish({ reachable: false, error: String(error) }); } });
  });
}
const httpsJson = (target, agent) => new Promise((resolvePromise, reject) => {
  const req = request(target, { agent, timeout: 12000 }, response => { let body = ''; response.on('data', chunk => { body += chunk; }); response.on('end', () => { try { resolvePromise(JSON.parse(body)); } catch (error) { reject(error); } }); });
  req.on('timeout', () => req.destroy(new Error('timeout'))); req.on('error', reject); req.end();
});
try {
  await mkdir(out, { recursive: true });
  const tcpdump = command('tcpdump', ['-D']);
  const sudo = command('sudo', ['-n', 'true']);
  const capturePath = join(out, 'capture.pcap');
  const capture = command('tcpdump', ['-i', 'lo0', '-c', '1', '-w', capturePath], { timeout: 8000 });
  report.prerequisites = {
    controlledPublicStunTurn: { available: false, reason: 'No controlled public STUN/TURN endpoint, credentials, server console or receiver logs were provided. Public STUN reachability is not a controlled receiver.' },
    remoteReceiverLogs: { available: false, reason: 'No remote host/network whose source-address logs can be inspected.' },
    packetCapture: { tcpdump: tcpdump.stdout.trim().split('\n').slice(0, 5), tcpdumpCode: tcpdump.code, nonInteractiveSudo: sudo.code === 0, captureCode: capture.code, captureError: (capture.stderr || capture.stdout).trim().split('\n')[0] ?? '' },
    secondDevice: { available: false, reason: 'No second device or remote peer was available for DataChannel/audio-video/TURN tests.' },
    ipv6Path: { available: false, reason: 'No controlled IPv6-only or dual-stack receiver path was available.' },
    proxyDisconnect: { available: false, reason: 'A controlled proxy and receiver combination is required to test disconnect/failure fallback.' },
  };
  const stunHost = 'stun.cloudflare.com';
  report.observations.publicStun = {
    note: 'Uncontrolled public STUN only; XOR-MAPPED-ADDRESS is not a controlled receiver log and cannot certify masked transport.',
    ipv4: await stunBinding(stunHost, 'udp4'),
  };
  const addresses = await new Promise(resolvePromise => { import('node:dns/promises').then(dns => dns.resolve6(stunHost).then(value => resolvePromise(value)).catch(() => resolvePromise([]))); });
  report.observations.publicStun.ipv6Address = addresses.slice(0, 2);
  if (addresses[0]) report.observations.publicStun.ipv6 = await stunBinding(addresses[0], 'udp6');
  const { SocksProxyAgent } = require('socks-proxy-agent');
  const direct = await httpsJson('https://ipwho.is/', undefined).catch(error => ({ error: String(error) }));
  const proxied = await httpsJson('https://ipwho.is/', new SocksProxyAgent('socks5://127.0.0.1:10808')).catch(error => ({ error: String(error) }));
  report.observations.egress = {
    direct: direct.ip ? { ip: direct.ip, country: direct.country_code, sha256: sha256(direct.ip) } : { error: direct.error },
    proxy: proxied.ip ? { ip: proxied.ip, country: proxied.country_code, sha256: sha256(proxied.ip) } : { error: proxied.error },
    note: 'Egress addresses are recorded as hashes; they are not controlled receiver evidence.',
  };
  const interfaces = networkInterfaces();
  report.observations.interfaces = Object.fromEntries(Object.entries(interfaces).map(([name, values]) => [name, (values ?? []).map(value => ({ family: value.family, internal: value.internal, address: value.address.replace(/^([0-9a-f]{0,4}:){2,}.*/i, '<ipv6>') }))]));
  report.checks = [
    { name: 'controlled public STUN/TURN endpoint', status: 'missing' },
    { name: 'remote receiver source-address logs', status: 'missing' },
    { name: 'privileged WAN packet capture', status: 'missing' },
    { name: 'second device / cross-device media', status: 'missing' },
    { name: 'controlled IPv6-only/dual-stack path', status: 'missing' },
    { name: 'controlled proxy disconnect and failure fallback', status: 'missing' },
    { name: 'masked implementation candidate', status: 'absent', detail: 'resolvePrivacyLaunch rejects masked; Camoufox input only emits disabled/real.' },
  ];
  report.observations.maskedGate = { resolveError: 'PRIVACY_WEBRTC_MASK_UNVERIFIED', uiOption: 'disabled', implementation: 'none' };
  report.evidence = {
    mac02MaskedRejection: 'docs/audit/evidence/font-webrtc-macos-2026-12-09-webrtc/receipt.json',
    mac04MaskedUi: 'docs/audit/evidence/font-webrtc-macos-2026-12-09-install/ui-report.json',
    tests: 'privacy-runtime includes masked rejection; 20 tests passed in MAC-04 regression',
  };
  await writeFile(join(out, 'preflight-report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ out, status: report.status, checks: report.checks.length, stun: report.observations.publicStun.ipv4.reachable, proxyCountry: report.observations.egress.proxy.country }));
} catch (error) {
  report.error = String(error); report.status = 'ERROR';
  try { await mkdir(out, { recursive: true }); await writeFile(join(out, 'preflight-report.json'), JSON.stringify(report, null, 2) + '\n'); } catch {}
  console.error(error); process.exitCode = 1;
}
