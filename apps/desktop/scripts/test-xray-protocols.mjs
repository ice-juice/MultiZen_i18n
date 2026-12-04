/** M3 native protocols through the production runtime/adapter, using owned local peers. */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { createSecureServer } from 'node:http2';
import { readFile, mkdir, writeFile, realpath } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { build } from 'esbuild';
import { ownedServer, allocateFixturePort, startOwnedCorePeer, within } from './fixtures/xray-app-peers.mjs';

const { values } = parseArgs({ strict: true, options: { 'runtime-directory': { type: 'string' }, output: { type: 'string' } } });
if (!values['runtime-directory'] || !values.output) throw Error('Required: --runtime-directory <prepared-schema2> --output <report.json>');
const desktop = resolve(fileURLToPath(new URL('../', import.meta.url))), root = resolve(desktop, '../..');
const runtimeDirectory = await realpath(resolve(values['runtime-directory'])), output = resolve(values.output);
const stage = join(root, 'scripts/xray-cross-platform/m3/protocols/.runtime', randomUUID());
await mkdir(stage, { recursive: true });
const hash = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const sourceFiles = { runtime: 'src/main/xray/VlessRuntimeService.ts', adapter: 'src/main/xray/XrayProcessAdapter.ts',
  config: 'src/main/xray/config.ts', verifier: 'src/main/xray/XrayAssetVerifier.ts', tunnel: 'src/main/network/openTunnel.ts',
  peers: 'tests/fixtures/networkServers.ts', fixture: 'scripts/fixtures/xray-app-peers.mjs', harness: 'scripts/test-xray-protocols.mjs' };
const modules = {};
await Promise.all(['runtime', 'adapter', 'verifier', 'tunnel', 'peers'].map(async name => {
  const source = join(desktop, sourceFiles[name]), bundle = join(stage, name + '.cjs');
  await build({ entryPoints: [source], bundle: true, platform: 'node', format: 'cjs', outfile: bundle,
    define: { 'import.meta.url': JSON.stringify(pathToFileURL(source).href) } });
  modules[name] = await import(pathToFileURL(bundle));
}));
const { VlessRuntimeService } = modules.runtime, { XrayProcessAdapter } = modules.adapter;
const { verifyXrayAssets } = modules.verifier, { openTunnel } = modules.tunnel, { proxyFixture } = modules.peers;
const assets = await verifyXrayAssets(runtimeDirectory);
assert.equal(assets.manifestSchemaVersion, 2, 'M3 requires an explicitly finalized schema2 runtime');
assert.equal(assets.platformKey, process.platform + '-' + process.arch);
const runtimeManifest = JSON.parse(await readFile(join(runtimeDirectory, 'manifest.runtime.json'), 'utf8'));
const sourceManifest = JSON.parse(await readFile(join(desktop, 'resources/xray/manifest.json'), 'utf8'));
assert.equal(runtimeManifest.core.upstreamSha256, sourceManifest.assets[assets.platformKey].upstreamExecutableSha256);
assert.equal(assets.version, sourceManifest.version);

const managed = [], peerRecords = [], processRecords = [], checks = [], secrets = [];
const variants = ['tls', 'ws', 'reality', 'tls-vision', 'reality-vision'];
const required = variants.flatMap(variant => [variant + ':handshake_payload',
  ...['http', 'socks5'].flatMap(type => [variant + ':chain_' + type + '_plain', variant + ':chain_' + type + '_auth', variant + ':chain_' + type + '_wrong_password']),
  variant + ':wrong_uuid', ...(!variant.includes('-') ? (variant === 'reality' ? ['key', 'short_id', 'sni'] : ['certificate', 'sni']).map(name => variant + ':wrong_' + name) : [])]);
required.push('shared_three_instances_six_consumers', 'protected_stop_restart', 'pending_revision_immutable',
  'zero_reference_retention', 'restart_generation_revision', 'core_death_invalidates_lease', 'crash_other_instance_preserved', 'credential_and_cleanup_boundary');
const report = { schemaVersion: 1, status: 'RUNNING', scope: 'M3 native protocol/runtime integration only; no packaged Electron or real-browser acceptance',
  platformKey: assets.platformKey, node: process.version, version: assets.version, entryProtocol: assets.entryProtocol,
  manifestSha256: await hash(join(runtimeDirectory, 'manifest.runtime.json')), coreSha256: assets.coreSha256, hostSha256: assets.hostSha256,
  sourceSha256: Object.fromEntries(await Promise.all(Object.entries(sourceFiles).map(async ([name, file]) => [name, await hash(join(desktop, file))]))),
  requiredChecks: required, checks, fixtureProcesses: peerRecords, productionProcesses: processRecords,
  trustBoundary: { tlsFixtureCaOnly: true, allowInsecure: false, systemCaModified: false, realityUsesUnmodifiedProductionBuilder: true,
    capabilitiesOverridden: false, directlySpawnedCoresAreTestPeersOnly: true }, cleanupErrors: [] };
const key = await readFile(join(desktop, 'tests/fixtures/network-test-key.pem'), 'utf8');
const cert = await readFile(join(desktop, 'tests/fixtures/network-test-cert.pem'), 'utf8');
const wrongCert = await readFile(join(desktop, 'tests/fixtures/network-untrusted-cert.pem'), 'utf8');
const certificate = { certificate: cert.trim().split(/\r?\n/), key: key.trim().split(/\r?\n/) };
const payload = Buffer.concat(Array.from({ length: 513 }, () => Buffer.from(Array.from({ length: 251 }, (_value, index) => index))));
const payloadHash = createHash('sha256').update(payload).digest('hex');
const safeCode = error => /^[A-Z][A-Z0-9_]+$/.test(error?.errorCode ?? '') ? error.errorCode : error?.name ?? 'Error';
async function check(name, action) {
  const started = performance.now();
  try { const evidence = await action(); checks.push({ name, passed: true, durationMs: Math.round(performance.now() - started), ...(evidence ? { evidence } : {}) }); }
  catch (error) { checks.push({ name, passed: false, errorCode: safeCode(error), durationMs: Math.round(performance.now() - started) }); throw error; }
  console.log('PASS ' + name);
}

function makeRuntime(nodes, definitions, trust = 'fixture') {
  const realAdapter = new XrayProcessAdapter();
  const transform = builder => async context => {
    const config = structuredClone(await builder(context));
    const settings = config.outbounds[0].streamSettings;
    if (settings.security === 'tls') {
      assert.notEqual(settings.tlsSettings.allowInsecure, true);
      settings.tlsSettings.certificates = [{ certificate: (trust === 'wrong' ? wrongCert : cert).trim().split(/\r?\n/), usage: 'verify' }];
    }
    assert.equal(config.inbounds[0].protocol, context.entryProtocol === 'http' ? 'http' : 'socks');
    return config;
  };
  const adapter = {
    checkConfiguration: (selected, builder, options) => realAdapter.checkConfiguration(selected, transform(builder), options),
    startOwned: async (selected, builder, options) => {
      const handle = await realAdapter.startOwned(selected, transform(builder), options);
      assert.equal(handle.endpoint.type, assets.entryProtocol);
      assert.equal(handle.endpoint.host, '127.0.0.1');
      const record = { role: 'production-supervised-client', generation: handle.generation, corePid: handle.corePid, roles: handle.roles,
        endpoint: handle.endpoint, cleanupConfirmed: false, stopped: false };
      processRecords.push(record);
      void handle.closed.then(completion => { record.stopped = true; record.cleanupConfirmed = completion.cleanupConfirmed; record.reason = completion.reason; });
      return handle;
    },
    stopOwned: (handle, options) => realAdapter.stopOwned(handle, options),
  };
  const profiles = { proxies: { vless: { checkEncryption() {}, get: id => nodes.get(id), resolve: id => structuredClone(nodes.get(id)) } },
    xrayInstances: { list: () => [...definitions.values()], get: id => definitions.get(id), setEnabled: (id, enabled) => { definitions.get(id).enabled = enabled; } } };
  const runtime = new VlessRuntimeService(profiles, runtimeDirectory, () => {}, { adapter });
  managed.push({ close: () => within(runtime.closeAll(), 6000, 'FIXTURE_RUNTIME_CLOSE_TIMEOUT') });
  return runtime;
}
function definition(id, proxyId) { return { id, proxyId, name: id, revision: 1, enabled: false }; }
async function withNode(node, trust, action) {
  const runtime = makeRuntime(new Map([[node.id, node]]), new Map([['probe', definition('probe', node.id)]]), trust);
  try { await runtime.enable('probe'); return await action(runtime.inspect('probe').endpoint); }
  finally { await runtime.closeAll(); }
}
async function exchange(hops, target) {
  const socket = await openTunnel(hops, target, { timeoutMs: 5000 });
  try {
    return await within(new Promise((yes, no) => {
      const chunks = []; let length = 0;
      socket.once('error', no);
      socket.once('end', () => { if (length !== payload.length) no(Object.assign(Error('FIXTURE_EARLY_EOF'), { errorCode: 'FIXTURE_EARLY_EOF' })); });
      socket.on('data', bytes => {
        chunks.push(bytes);length += bytes.length;
        if (length > payload.length) no(Object.assign(Error('FIXTURE_EXTRA_PAYLOAD'), { errorCode: 'FIXTURE_EXTRA_PAYLOAD' }));
        if (length === payload.length) {
          if (!Buffer.concat(chunks).equals(payload)) no(Object.assign(Error('FIXTURE_PAYLOAD_MISMATCH'), { errorCode: 'FIXTURE_PAYLOAD_MISMATCH' }));
          else yes({ bytes: length, sha256: payloadHash });
        }
      });
      socket.resume();socket.write(payload);
    }), 5000, 'FIXTURE_PAYLOAD_TIMEOUT');
  } finally { socket.destroy(); }
}
async function rejectedExchange(hops, target, counter) {
  const before = counter.bytes;
  let rejection;
  try { await exchange(hops, target); }
  catch (error) { rejection = safeCode(error); }
  assert.ok(rejection, 'Invalid credential unexpectedly transferred payload');
  assert.equal(counter.bytes, before, 'Rejected route reached controlled target');
  return { rejected: true, errorCode: rejection, targetPayloadBytes: 0 };
}

let coverPort, target;
const counter = { bytes: 0 };
async function peer(variant) {
  const mode = variant.split('-')[0], flow = variant.endsWith('-vision') ? 'xtls-rprx-vision' : '';
  const uuid = randomUUID(), keys = generateKeyPairSync('x25519');
  const publicKey = keys.publicKey.export({ format: 'jwk' }).x, privateKey = keys.privateKey.export({ format: 'jwk' }).d;
  secrets.push(uuid, privateKey);
  const port = await allocateFixturePort();
  const streamSettings = { network: mode === 'ws' ? 'ws' : 'raw', security: mode === 'reality' ? 'reality' : 'tls',
    ...(mode === 'reality' ? { realitySettings: { target: `127.0.0.1:${coverPort}`, serverNames: ['localhost'], privateKey, shortIds: ['abcd'] } }
      : { tlsSettings: { certificates: [certificate], alpn: mode === 'ws' ? ['http/1.1'] : ['h2', 'http/1.1'] } }),
    ...(mode === 'ws' ? { wsSettings: { host: 'localhost', path: '/vless' } } : {}) };
  const server = await startOwnedCorePeer({ corePath: assets.corePath, port, managed, records: peerRecords, secrets: [uuid, privateKey],
    config: { log: { loglevel: 'none', access: 'none', error: 'none' },
      inbounds: [{ listen: '127.0.0.1', port, protocol: 'vless', settings: { clients: [{ id: uuid, flow }], decryption: 'none' }, streamSettings }],
      outbounds: [{ protocol: 'freedom', settings: { domainStrategy: 'UseIP', finalRules: [{ action: 'allow', ip: ['127.0.0.0/8'] }] } }],
      dns: { hosts: { 'target.invalid': '127.0.0.1', 'exit.invalid': '127.0.0.1' } } } });
  return { server, node: { id: 'node_' + variant, revision: 1, type: 'vless', name: 'Controlled ' + variant, host: '127.0.0.1', port, uuid,
    vless: { version: 1, transport: mode === 'ws' ? 'ws' : 'tcp', security: mode === 'reality' ? 'reality' : 'tls',
      serverName: 'localhost', fingerprint: 'chrome', alpn: mode === 'ws' ? ['http/1.1'] : ['h2', 'http/1.1'], flow,
      ...(mode === 'ws' ? { wsHost: 'localhost', wsPath: '/vless' } : {}), ...(mode === 'reality' ? { publicKey, shortId: 'abcd' } : {}) }, createdAt: '', updatedAt: '' } };
}

try {
  target = await ownedServer(createServer(socket => { socket.on('data', bytes => { counter.bytes += bytes.length; });socket.pipe(socket); }), managed);
  const cover = createSecureServer({ key, cert, minVersion: 'TLSv1.3', allowHTTP1: true });
  cover.on('request', (_request, response) => response.end('cover'));
  coverPort = (await ownedServer(cover, managed)).port;
  const targetAddress = { host: 'target.invalid', port: target.port };
  for (const variant of variants) {
    const current = await peer(variant), node = current.node;
    const runtime = makeRuntime(new Map([[node.id, node]]), new Map([['healthy', definition('healthy', node.id)]]));
    await runtime.preflight();await runtime.enable('healthy');
    const endpoint = runtime.inspect('healthy').endpoint;
    await check(variant + ':handshake_payload', () => exchange([endpoint], targetAddress));
    for (const type of ['http', 'socks5']) for (const auth of [false, true]) {
      const username = 'test-user', password = 'fixture-' + randomUUID();secrets.push(password);
      const second = await proxyFixture(type, { auth: auth ? { username, password } : undefined,
        route: address => address.host === 'target.invalid' && address.port === target.port ? { host: '127.0.0.1', port: target.port } : null });
      managed.push(second);
      const hop = { type, host: 'exit.invalid', port: second.port, ...(auth ? { username, password } : {}) };
      await check(variant + ':chain_' + type + (auth ? '_auth' : '_plain'), async () => {
        const result = await exchange([endpoint, hop], targetAddress);
        assert.ok(second.attempts.some(address => address.host === 'target.invalid' && address.port === target.port));
        return { ...result, remoteHostnamePreserved: true };
      });
      if (auth) await check(variant + ':chain_' + type + '_wrong_password', () => rejectedExchange([endpoint, { ...hop, password: 'wrong-' + password }], targetAddress, counter));
      await second.close();
    }
    const badUuid = structuredClone(node);badUuid.uuid = randomUUID();secrets.push(badUuid.uuid);
    await check(variant + ':wrong_uuid', () => withNode(badUuid, 'fixture', entry => rejectedExchange([entry], targetAddress, counter)));
    if (!variant.includes('-')) for (const field of variant === 'reality' ? ['key', 'short_id', 'sni'] : ['certificate', 'sni']) {
      const bad = structuredClone(node);
      if (field === 'key') bad.vless.publicKey = generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }).x;
      if (field === 'short_id') bad.vless.shortId = '1234';
      if (field === 'sni') bad.vless.serverName = 'wrong.invalid';
      await check(variant + ':wrong_' + field, () => withNode(bad, field === 'certificate' ? 'wrong' : 'fixture', entry => rejectedExchange([entry], targetAddress, counter)));
    }
    assert.deepEqual(await exchange([endpoint], targetAddress), { bytes: payload.length, sha256: payloadHash });
    await runtime.closeAll();await current.server.close();
  }

  const shared = await peer('reality'), node = shared.node;
  const nodes = new Map([[node.id, node]]), definitions = new Map(['i1', 'i2', 'i3'].map(id => [id, definition(id, node.id)]));
  const runtime = makeRuntime(nodes, definitions);
  await Promise.all([runtime.enable('i1'), runtime.enable('i1'), runtime.enable('i2'), runtime.enable('i3')]);
  const leases = [];
  await check('shared_three_instances_six_consumers', async () => {
    assert.equal(new Set(runtime.states().map(state => state.port)).size, 3);
    for (let index = 0; index < 6; index++) leases.push(runtime.acquire('i' + (index % 3 + 1), { id: 'p' + index, name: 'p' + index, kind: 'environment' }));
    assert.equal(runtime.states().reduce((count, state) => count + state.consumers.length, 0), 6);
    for (const lease of leases) await exchange([lease.endpoint], targetAddress);
    return { instances: 3, consumers: 6, entryProtocol: assets.entryProtocol };
  });
  await check('protected_stop_restart', async () => { await assert.rejects(() => runtime.disable('i1'), /XRAY_IN_USE/);await assert.rejects(() => runtime.restart('i1'), /XRAY_IN_USE/); });
  const original = runtime.inspect('i1');node.revision = 2;
  await check('pending_revision_immutable', async () => { assert.equal(runtime.states().find(state => state.id === 'i1').pending, true);assert.equal(runtime.inspect('i1').node.revision, 1); });
  leases.forEach(lease => lease.release());
  await check('zero_reference_retention', async () => { assert.equal(runtime.states().filter(state => state.status === 'ready').length, 3); });
  await check('restart_generation_revision', async () => { await runtime.restart('i1');assert.notEqual(runtime.inspect('i1').generation, original.generation);assert.equal(runtime.inspect('i1').node.revision, 2); });
  const lease = runtime.acquire('i2', { id: 'crash', name: 'crash', kind: 'test' });
  await check('core_death_invalidates_lease', async () => {
    const current = processRecords.find(record => record.generation === lease.generation && !record.stopped);
    assert.ok(current?.roles?.core);process.kill(current.roles.core.pid, 'SIGKILL');
    await within(new Promise(yes => { if (lease.signal.aborted) yes();else lease.signal.addEventListener('abort', yes, { once: true }); }), 5000, 'FIXTURE_LEASE_INVALIDATION_TIMEOUT');
    assert.throws(() => lease.assert(), /XRAY_GENERATION_EXPIRED/);lease.release();
    return { generationInvalidated: true };
  });
  await check('crash_other_instance_preserved', () => exchange([runtime.inspect('i3').endpoint], targetAddress));
  await runtime.closeAll();await shared.server.close();
} catch (error) {
  report.failure = { errorCode: safeCode(error) };
} finally {
  for (const resource of [...managed].reverse()) {
    try { await within(resource.close(), 6500, 'FIXTURE_CLEANUP_TIMEOUT'); }
    catch (error) { report.cleanupErrors.push({ errorCode: safeCode(error) }); }
  }
}
try {
  await check('credential_and_cleanup_boundary', async () => {
    assert.ok(peerRecords.every(record => record.stopped && !record.credentialInArgvOrEnv && !record.credentialInOutput));
    assert.ok(processRecords.every(record => record.stopped && record.cleanupConfirmed));
    assert.equal(report.cleanupErrors.length, 0);
    assert.ok(!secrets.some(secret => secret && JSON.stringify(report).includes(secret)));
    return { fixturePeersStopped: peerRecords.length, supervisedClientsStopped: processRecords.length, credentialAbsentFromReport: true };
  });
} catch (error) { report.failure ??= { errorCode: safeCode(error) }; }
report.status = !report.failure && checks.length === required.length && checks.every(item => item.passed)
  && required.every(name => checks.some(item => item.name === name)) ? 'PASS_M3_NATIVE_PROTOCOLS' : 'FAIL';
await mkdir(dirname(output), { recursive: true });
await writeFile(output, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ status: report.status, passed: checks.filter(item => item.passed).length, expected: required.length,
  failed: checks.filter(item => !item.passed).map(item => ({ name: item.name, errorCode: item.errorCode })), failure: report.failure }));
if (report.status !== 'PASS_M3_NATIVE_PROTOCOLS') process.exitCode = 1;
