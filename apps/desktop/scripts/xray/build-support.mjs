import { spawn } from 'node:child_process';
import { link, lstat, open, unlink } from 'node:fs/promises';

const failure = code => Object.assign(new Error(code), { errorCode: code });
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

/** Reserve one receipt inode, and never reopen a pathname for a later write. */
export async function reserveReceipt(path) {
  let handle;
  try { handle = await open(path, 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') throw failure('XRAY_BUILD_OUTPUT_EXISTS'); throw error; }
  let identity;
  try { identity = await handle.stat({ bigint: true }); } catch (error) { await handle.close(); throw error; }
  return {
    async assertOwned() {
      let current;
      try { current = await lstat(path, { bigint: true }); }
      catch { throw failure('XRAY_BUILD_RECEIPT_REPLACED'); }
      if (!current.isFile() || !sameFile(current, identity) || current.nlink !== 1n) throw failure('XRAY_BUILD_RECEIPT_REPLACED');
    },
    async write(value, { compact = false, maxBytes } = {}) {
      await this.assertOwned();
      const bytes = Buffer.from(`${JSON.stringify(value, null, compact ? undefined : 2)}\n`);
      if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || bytes.length > maxBytes)) {
        throw failure('XRAY_BUILD_RECEIPT_SIZE_LIMIT');
      }
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset);
        if (!bytesWritten) throw failure('XRAY_BUILD_RECEIPT_WRITE_FAILED');
        offset += bytesWritten;
      }
      await handle.truncate(bytes.length); await handle.sync();
      // If a concurrent actor replaced the path, only our held inode was written.
      await this.assertOwned();
    },
    async close() { await handle.close(); },
  };
}

/** link(2) publishes without replacing any existing destination name. */
export async function publishNoReplace(temporary, destination) {
  const owned = await lstat(temporary, { bigint: true });
  if (!owned.isFile()) throw failure('XRAY_BUILD_TEMPORARY_INVALID');
  try {
    await link(temporary, destination);
  } catch (error) {
    if (error.code === 'EEXIST') throw failure('XRAY_BUILD_OUTPUT_EXISTS');
    throw error;
  } finally {
    // Never unlink a different file that appeared at our temporary pathname.
    try { if (sameFile(await lstat(temporary, { bigint: true }), owned)) await unlink(temporary); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

/** A fresh POSIX session scopes termination to this command's process group. */
export async function executeBounded(command, args, { timeout = 120_000, closeGrace = 250, env, cwd, maxOutputBytes = 128 * 1024 } = {}) {
  return new Promise((resolveResult, reject) => {
    const grouped = process.platform !== 'win32';
    const child = spawn(command, args, { shell: false, detached: grouped, cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '', stderr = '', size = 0, timedOut = false, overflow = false, settled = false, terminated = false, code = null, hardTimer;
    function finish(closeConfirmed) {
      if (settled) return;
      settled = true; clearTimeout(timer); clearTimeout(hardTimer);
      child.stdout.destroy(); child.stderr.destroy(); child.unref();
      resolveResult({ code, stdout, stderr, timedOut, overflow, closeConfirmed });
    }
    function terminate() {
      if (terminated || settled) return;
      terminated = true;
      try {
        if (grouped && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch (error) { if (error.code !== 'ESRCH') stderr += `\nBUILD_GROUP_STOP_${error.code ?? 'FAILED'}`; }
      // A descendant could retain an inherited pipe (or leave the group). Never
      // wait indefinitely for close and never pursue an unowned process group.
      hardTimer = setTimeout(() => finish(false), closeGrace);
    }
    const timer = setTimeout(() => { timedOut = true; terminate(); }, timeout);
    function output(chunk, isError) {
      size += chunk.length;
      if (size > maxOutputBytes) { overflow = true; terminate(); return; }
      if (isError) stderr += chunk; else stdout += chunk;
    }
    child.stdout.on('data', bytes => output(bytes, false)); child.stderr.on('data', bytes => output(bytes, true));
    child.once('exit', value => { code = value; });
    child.once('error', error => {
      if (settled) return;
      settled = true; clearTimeout(timer); clearTimeout(hardTimer);
      child.stdout.destroy(); child.stderr.destroy(); child.unref(); reject(error);
    });
    child.once('close', value => { code = value; finish(true); });
  });
}
