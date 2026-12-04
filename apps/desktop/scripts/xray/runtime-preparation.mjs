import { constants } from 'node:fs';
import { chmod, copyFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { platformKey, targetContract } from '../../src/shared/xray/asset-contract.mjs';
import { DESKTOP_ROOT, PROJECT_ROOT, finalizeRuntimeManifest, prepareAssets, safePath, verifyDirectory } from './assets.mjs';
import { executeBounded } from './build-support.mjs';

export const buildFailure = code => Object.assign(new Error(code), { errorCode: code });
export function nativeTarget(target, expectedPlatform) {
  const actual = platformKey(process.platform, process.arch);
  const selected = target === 'native' ? actual : target;
  targetContract(selected);
  if (expectedPlatform && selected.split('-')[0] !== expectedPlatform) throw buildFailure('XRAY_BUILD_TARGET_MISMATCH');
  if (selected !== actual) throw buildFailure('XRAY_NATIVE_BUILD_REQUIRED');
  return selected;
}

export async function checkedCommand(command, args, options = {}) {
  const result = await executeBounded(command, args, { cwd: PROJECT_ROOT, ...options });
  if (result.code !== 0 || result.timedOut || result.overflow || !result.closeConfirmed) {
    throw Object.assign(buildFailure('XRAY_BUILD_COMMAND_FAILED'), { toolExitCode: result.code, timedOut: result.timedOut });
  }
  return result;
}

export async function signXrayInner(directory, target) {
  if (!target.startsWith('darwin-') || process.platform !== 'darwin') throw buildFailure('XRAY_SIGNING_PLATFORM_MISMATCH');
  await safePath(PROJECT_ROOT, directory);
  const contract = targetContract(target);
  for (const [role, name] of [['core', contract.coreFile], ['host', contract.hostFile]]) {
    const path = join(directory, name); await safePath(directory, path); await chmod(path, 0o755);
    await checkedCommand('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', '--identifier', `com.multizen.xray.${role}`, path],
      { env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, timeout: 60000 });
    await checkedCommand('/usr/bin/codesign', ['--verify', '--strict', path], { env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, timeout: 15000 });
  }
}

/** Every call creates one fresh stage. Package-mode macOS finalizes in the actual app. */
export async function prepareRuntime({ target, stage, offline = false, purpose = 'development', sourceCommit }) {
  nativeTarget(target);
  if (!['development', 'package'].includes(purpose)) throw buildFailure('XRAY_ARGUMENT_INVALID');
  const prepared = await prepareAssets({ target, stage: resolve(stage), offline, sourceCommit });
  const contract = targetContract(target), directory = join(resolve(stage), 'package/xray');
  if (!target.startsWith('win32-')) {
    const host = join(resolve(stage), 'host-build', contract.hostFile);
    await checkedCommand(process.execPath, [join(DESKTOP_ROOT, 'scripts/build-xray-host.mjs'), '--platform', target.split('-')[0], '--arch', target.split('-')[1], '--output', host],
      { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: process.env.TMPDIR }, timeout: 180000 });
    await copyFile(host, join(directory, contract.hostFile), constants.COPYFILE_EXCL);
    await chmod(join(directory, contract.hostFile), 0o755);
  }
  const defer = purpose === 'package' && target.startsWith('darwin-');
  if (!defer) {
    if (target.startsWith('darwin-')) await signXrayInner(directory, target);
    await finalizeRuntimeManifest({ stage, directory, hostProtocol: contract.hostProtocolVersion, entryProtocol: contract.entryProtocol,
      signingMode: target.startsWith('darwin-') ? 'ad-hoc' : 'none' });
    await verifyDirectory(directory, target);
  }
  return { target, stage: resolve(stage), directory, prepared, status: defer ? 'PREPARED_FOR_SIGNING' : 'VERIFIED_RUNTIME' };
}

export async function runtimeManifest(directory) { return JSON.parse(await readFile(join(directory, 'manifest.runtime.json'), 'utf8')); }
