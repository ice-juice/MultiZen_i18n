/** Owned loopback peers for tests. Direct core spawn here is not a production supervisor. */
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createServer, connect } from 'node:net';
import { createSecureServer } from 'node:http2';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { targetContract } from '../../src/shared/xray/asset-contract.mjs';

const fail = code => Object.assign(new Error(code), { errorCode: code });
const delay = milliseconds => new Promise(yes => setTimeout(yes, milliseconds));
export async function within(promise, milliseconds, code) {
  let timer;
  try { return await Promise.race([promise, new Promise((_yes, no) => { timer = setTimeout(() => no(fail(code)), milliseconds); })]); }
  finally { clearTimeout(timer); }
}

export async function ownedServer(server, managed) {
  const sockets = new Set();
  server.on('connection', socket => { sockets.add(socket); socket.on('error', () => {}); socket.once('close', () => sockets.delete(socket)); });
  await within(new Promise((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); }), 2000, 'FIXTURE_LISTEN_TIMEOUT');
  let closing;
  const close = () => closing ??= (async () => {
    for (const socket of sockets) socket.destroy();
    await within(new Promise((yes, no) => server.close(error => error ? no(error) : yes())), 2000, 'FIXTURE_SERVER_CLOSE_TIMEOUT');
  })();
  const result = { port: server.address().port, server, sockets, close };
  managed.push(result);
  return result;
}

export async function allocateFixturePort() {
  const server = createServer();
  await within(new Promise((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); }), 2000, 'FIXTURE_PORT_TIMEOUT');
  const port = server.address().port;
  await new Promise(yes => server.close(yes));
  return port;
}

async function reachable(port) {
  return new Promise(yes => {
    const socket = connect({ host: '127.0.0.1', port });
    let done = false;
    const finish = result => { if (!done) { done = true; socket.destroy(); yes(result); } };
    socket.setTimeout(250, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export async function startOwnedCorePeer({ corePath, config, port, managed, records = [], secrets = [] }) {
  if (!corePath || !Number.isInteger(port)) throw fail('FIXTURE_ARGUMENT_INVALID');
  const env = process.platform === 'win32'
    ? Object.fromEntries(['SystemRoot', 'WINDIR', 'TEMP', 'TMP'].filter(name => process.env[name]).map(name => [name, process.env[name]])) : {};
  const argv = ['run', '-format=json', '-c', 'stdin:'];
  const started = performance.now();
  const child = spawn(corePath, argv, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env });
  const record = { role: 'test-peer-direct-core', pid: child.pid ?? null, stopped: false, stdoutBytes: 0, stderrBytes: 0,
    credentialInArgvOrEnv: secrets.some(secret => secret && JSON.stringify([corePath, argv, env]).includes(secret)), credentialInOutput: false };
  records.push(record);
  let outputTail = '', spawnError;
  const observe = (bytes, field) => {
    record[field] += bytes.length;
    const output = outputTail + bytes.toString();
    if (secrets.some(secret => secret && output.includes(secret))) record.credentialInOutput = true;
    outputTail = output.slice(-8192);
  };
  child.stdout.on('data', bytes => observe(bytes, 'stdoutBytes'));
  child.stderr.on('data', bytes => observe(bytes, 'stderrBytes'));
  child.stdin.on('error', () => {});
  child.once('error', error => { spawnError = error.code ?? 'SPAWN_ERROR'; });
  const exited = new Promise(yes => child.once('close', (code, signal) => {
    record.stopped = true; record.exitCode = code; record.signal = signal; outputTail = ''; yes();
  }));
  let closing;
  const close = () => closing ??= (async () => {
    const stopAt = performance.now();
    if (!record.stopped) {
      child.kill('SIGTERM');
      try { await within(exited, 2000, 'FIXTURE_PEER_TERM_TIMEOUT'); }
      catch { if (!record.stopped) child.kill('SIGKILL'); await within(exited, 3000, 'FIXTURE_PEER_KILL_TIMEOUT'); }
    }
    record.cleanupMs = Math.round(performance.now() - stopAt);
    if (!record.stopped || record.credentialInArgvOrEnv || record.credentialInOutput) throw fail('FIXTURE_PEER_CLEANUP_OR_CREDENTIAL_BOUNDARY');
  })();
  const peer = { child, port, record, close };
  managed.push(peer);
  child.stdin.end(JSON.stringify(config));
  try {
    const deadline = performance.now() + 7000;
    while (performance.now() < deadline) {
      if (spawnError || record.stopped) throw fail('FIXTURE_PEER_START_FAILED');
      if (await reachable(port)) { record.readyMs = Math.round(performance.now() - started); return peer; }
      await delay(20);
    }
    throw fail('FIXTURE_PEER_READY_TIMEOUT');
  } catch (error) { await close(); throw error; }
}

export async function xrayAppPeer({ root, runtimeDirectory, corePath, frontPort, key, cert, managed, records = [] }) {
  const selectedCore = corePath ?? resolve(runtimeDirectory ?? resolve(root, 'resources/xray'), targetContract(`${process.platform}-${process.arch}`).coreFile);
  const cover = createSecureServer({ key, cert, minVersion: 'TLSv1.3', allowHTTP1: true });
  cover.on('request', (_request, response) => response.end('cover'));
  const coverPeer = await ownedServer(cover, managed);
  const port = await allocateFixturePort();
  const keys = generateKeyPairSync('x25519'), uuid = randomUUID();
  const publicKey = keys.publicKey.export({ format: 'jwk' }).x;
  const privateKey = keys.privateKey.export({ format: 'jwk' }).d;
  const config = { log: { loglevel: 'none', access: 'none', error: 'none' }, inbounds: [{ listen: '127.0.0.1', port,
    protocol: 'vless', settings: { clients: [{ id: uuid }], decryption: 'none' },
    streamSettings: { network: 'raw', security: 'reality', realitySettings: { target: `127.0.0.1:${coverPeer.port}`,
      serverNames: ['localhost'], privateKey, shortIds: ['abcd'] } } }],
    outbounds: [{ protocol: 'http', settings: { servers: [{ address: '127.0.0.1', port: frontPort }] } }] };
  await startOwnedCorePeer({ corePath: selectedCore, config, port, managed, records, secrets: [uuid, privateKey] });
  return { uri: `vless://${uuid}@127.0.0.1:${port}?type=tcp&security=reality&sni=localhost&fp=chrome&pbk=${publicKey}&sid=abcd#Shared%20VLESS`, uuid };
}
