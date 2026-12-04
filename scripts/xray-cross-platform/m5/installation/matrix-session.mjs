/** Narrow mounted launch/checkpoint adapter over one inherited parent channel. */
import assert from 'node:assert/strict';
import { Socket } from 'node:net';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve, relative } from 'node:path';
import { hashFile, inside, projectRoot } from '../../m4/product/support.mjs';

export function createMountedChannel(socket, token, timeout = 90000) {
  let seq = 0, waiter, failure, buffer = Buffer.alloc(0);
  const fail = error => { failure ??= error; if (waiter) { clearTimeout(waiter.timer); waiter.reject(failure); waiter = undefined; } };
  socket.on('error', fail);
  socket.on('end', () => fail(Error('MOUNTED_MATRIX_CHANNEL_EOF')));
  socket.on('close', () => fail(Error('MOUNTED_MATRIX_CHANNEL_CLOSED')));
  socket.on('data', chunk => {
    if (failure) return;
    try {
      buffer = Buffer.concat([buffer, chunk]);
      // Bound even a peer that never sends a newline.
      assert.ok(buffer.length <= 65537, 'MOUNTED_MATRIX_MESSAGE_TOO_LARGE');
      const end = buffer.indexOf(10);
      if (end === -1) { assert.ok(buffer.length <= 65536); return; }
      assert.ok(waiter && end <= 65536 && end === buffer.length - 1, 'MOUNTED_MATRIX_UNSOLICITED_REPLY');
      const value = JSON.parse(buffer.subarray(0, end).toString('utf8')); buffer = Buffer.alloc(0);
      assert.equal(value.seq, seq); assert.equal(value.token, token);
      const pending = waiter; waiter = undefined; clearTimeout(pending.timer);
      if (value.error) pending.reject(Error(value.error)); else pending.resolve(value.result);
    } catch (error) { fail(error); }
  });
  return {
    async call(op, values = {}) {
      if (failure) throw failure;
      assert.ok(!waiter, 'MOUNTED_MATRIX_CONCURRENT_CALL'); assert.ok(++seq <= 256);
      const payload = JSON.stringify({ ...values, seq, token, op }) + '\n';
      assert.ok(Buffer.byteLength(payload) <= 65536);
      return await new Promise((resolve, reject) => {
        waiter = { resolve, reject, timer: setTimeout(() => fail(Error('MOUNTED_MATRIX_CHANNEL_TIMEOUT')), timeout) };
        try { socket.write(payload, error => { if (error) fail(error); }); }
        catch (error) { fail(error); }
      });
    },
    dispose() { fail(Error('MOUNTED_MATRIX_CHANNEL_DISPOSED')); socket.destroy(); },
  };
}

export async function openMountedMatrixSession(path, candidate, shared) {
  assert.equal(process.platform, 'linux'); assert.equal(process.env.PRODUCT_PHASE, 'm5');
  assert.equal(process.env.GITHUB_ACTIONS, 'true'); assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
  path = resolve(path); assert.ok(inside(join(projectRoot, 'scripts/xray-cross-platform/evidence/m5'), path));
  const receipt = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(receipt.schemaVersion, 1); assert.equal(receipt.suite, shared ? 'shared' : 'product');
  for (const [key, name] of [['sourceCommit','GITHUB_SHA'],['runId','GITHUB_RUN_ID'],['runAttempt','GITHUB_RUN_ATTEMPT'],['sessionId','XRAY_M5_SESSION_ID']])
    assert.equal(receipt[key], process.env[name]);
  assert.equal(receipt.platformKey, process.platform + '-' + process.arch);
  assert.equal(receipt.controller.pid, process.ppid); assert.match(receipt.token, /^[a-f0-9-]{36}$/);
  const stat = await readFile('/proc/' + process.ppid + '/stat', 'utf8');
  assert.equal(stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19], receipt.controller.start);
  assert.equal(candidate.executable, await realpath(join(projectRoot, receipt.executable)));
  assert.equal(receipt.executable, relative(projectRoot, candidate.executable).split('\\').join('/'));
  const mount = dirname(candidate.executable), appRun = join(mount, 'AppRun');
  assert.equal(receipt.appRun, relative(projectRoot, appRun).split('\\').join('/'));
  assert.equal(await hashFile(appRun), receipt.appRunSha256);
  const fd = Number(process.env.XRAY_MOUNTED_MATRIX_FD); delete process.env.XRAY_MOUNTED_MATRIX_FD;
  assert.ok(Number.isInteger(fd) && fd >= 3 && fd < 4096);
  const channel = createMountedChannel(new Socket({ fd, readable: true, writable: true }), receipt.token);
  const { call } = channel;
  const evidence = { ...receipt, token: '<task channel token>', receiptSha256: await hashFile(path),
    adapterSha256: await hashFile(new URL(import.meta.url)) };
  return {
    evidence, call,
    async launch(electron, options) {
      assert.equal(options.executablePath, candidate.executable); assert.deepEqual(options.args, []);
      await call('before-launch'); assert.equal(await hashFile(appRun), receipt.appRunSha256);
      const env = { ...options.env, APPDIR: mount, APPIMAGE: join(projectRoot, receipt.image), ARGV0: join(projectRoot, receipt.image),
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LD_LIBRARY_PATH: '/usr/lib:/lib', XDG_DATA_DIRS: '/usr/local/share:/usr/share',
        GSETTINGS_SCHEMA_DIR: '/usr/share/glib-2.0/schemas' };
      for (const name of ['NODE_OPTIONS','NODE_PATH','ELECTRON_RUN_AS_NODE','CHROME_DEVEL_SANDBOX','DEBUG','APPIMAGE_EXTRACT_AND_RUN',
        'APPIMAGE_EXIT_AFTER_INSTALL','APPIMAGE_SILENT_INSTALL','ELECTRON_DISABLE_SANDBOX','XRAY_MOUNTED_MATRIX_FD']) delete env[name];
      const application = await electron.launch({ ...options, executablePath: appRun, args: ['--'], env, chromiumSandbox: true });
      try {
        const pid = application.process().pid, raw = await readFile('/proc/' + pid + '/stat', 'utf8');
        const start = raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/)[19];
        await call('register-app', { pid, start });
        return application;
      } catch (error) {
        let timer;
        try { await Promise.race([application.close(), new Promise((_, reject) => { timer = setTimeout(() => reject(Error('MOUNTED_LAUNCH_CLEANUP_TIMEOUT')), 15000); })]); }
        catch (cleanupError) { error.cleanupError = String(cleanupError); }
        finally { clearTimeout(timer); }
        throw error;
      }
    },
    dispose: channel.dispose,
  };
}
