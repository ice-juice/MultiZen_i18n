/** Pure launch-evidence tests; does not launch Electron or change host policy. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { captureLinuxElectronLaunch, assertLinuxElectronLaunch, linuxForbiddenElectronSwitches, projectRoot } from './support.mjs';

const actors = [{ kind: 'product-main', pid: 1234, start: '500' }];
function fake({ args = [projectRoot + '/product', '--inspect=0', '--remote-debugging-port=0'], observation = {}, evaluate } = {}) {
  return { process: () => ({ pid: 1234, spawnargs: args }), evaluate: evaluate ?? (async (_fn, switches) => ({
    pid: 1234, platform: 'linux', executable: projectRoot + '/product',
    switches: Object.fromEntries(switches.map(name => [name, false])), ...observation,
  })) };
}
test('captures complete original spawn-vector and a separate fixed Electron CommandLine probe', async () => {
  const app = fake(), result = await captureLinuxElectronLaunch(app, actors);
  assert.equal(result.spawn.originalSha256, createHash('sha256').update(JSON.stringify(app.process().spawnargs)).digest('hex'));
  assert.equal(result.spawn.args[0], '<repo>/product');
  assert.equal(result.commandLine.executable, '<repo>/product');
  assert.equal(assertLinuxElectronLaunch(result).status, 'PASS_LINUX_ELECTRON_LAUNCH');
});
test('rejects every injected disable switch even when the independent runtime probe reports false', async () => {
  for (const name of linuxForbiddenElectronSwitches) for (const value of ['--' + name, '--' + name + '=false', '-' + name]) {
    const result = await captureLinuxElectronLaunch(fake({ args: ['product', '--inspect=0', '--remote-debugging-port=0', value] }), actors);
    assert.throws(() => assertLinuxElectronLaunch(result), /LINUX_SPAWN_SANDBOX_DISABLED/);
    assert.equal(result.status, 'FAIL_LINUX_ELECTRON_LAUNCH');
    assert.equal(result.spawn.args.at(-1), value);
  }
});
test('rejects missing, truncated, oversized or corrupt original arguments without discarding the independent probe', async () => {
  for (const args of [[], ['product'], ['product', 'a', 'b'], ['product', '--inspect=0', 'x'.repeat(8193)], Array(257).fill('a')]) {
    const result = await captureLinuxElectronLaunch(fake({ args }), actors);
    assert.equal(result.commandLine.status, 'OBSERVED');
    assert.throws(() => assertLinuxElectronLaunch(result), /LINUX_SPAWN_ARGS/);
  }
  const result = await captureLinuxElectronLaunch(fake(), actors); result.spawn.args[0] += 'changed';
  assert.throws(() => assertLinuxElectronLaunch(result), /LINUX_SPAWN_ARGS/);
});
test('rejects runtime disable switches, incomplete switch dictionaries, and PID/platform disagreement', async () => {
  const safe = Object.fromEntries(linuxForbiddenElectronSwitches.map(name => [name, false]));
  for (const observation of [{ pid: 1235 }, { platform: 'darwin' }, { switches: {} },
    { switches: { ...safe, 'no-sandbox': true } }, { switches: { ...safe, 'no-sandbox': 'false' } }]) {
    const result = await captureLinuxElectronLaunch(fake({ observation }), actors);
    assert.throws(() => assertLinuxElectronLaunch(result), /LINUX_COMMAND_LINE_UNOBSERVABLE_OR_DISABLED/);
    assert.equal(result.spawn.status, 'OBSERVED');
  }
});
test('timeout and evaluation errors retain owned identity and original spawn evidence for cleanup', async () => {
  for (const evaluate of [() => new Promise(() => {}), async () => { throw Error('closed'); }]) {
    const result = await captureLinuxElectronLaunch(fake({ evaluate }), actors, { timeoutMs: 10 });
    assert.equal(result.actor.pid, 1234); assert.equal(result.spawn.complete, true);
    assert.equal(result.commandLine.status, 'FAIL'); assert.throws(() => assertLinuxElectronLaunch(result));
  }
});
test('saved actor identity is required, not inferred from either command probe', async () => {
  for (const saved of [[], [{ ...actors[0], start: '' }], [{ ...actors[0], pid: 99 }]]) {
    const result = await captureLinuxElectronLaunch(fake(), saved);
    assert.throws(() => assertLinuxElectronLaunch(result));
  }
});
