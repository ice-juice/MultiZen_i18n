/** Explicit-target Xray assets. No publishing or global tool installation. */
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { prepareAssets, finalizeRuntimeManifest, verifyDirectory } from './xray/assets.mjs';
import { prepareRuntime } from './xray/runtime-preparation.mjs';

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, strict: true, options: {
    target: { type: 'string' }, stage: { type: 'string' }, cache: { type: 'string' }, manifest: { type: 'string' },
    offline: { type: 'boolean', default: false }, 'assets-only': { type: 'boolean', default: false },
    'source-commit': { type: 'string' }, directory: { type: 'string' }, host: { type: 'string' },
    'host-protocol': { type: 'string' }, 'entry-protocol': { type: 'string' }, 'signing-mode': { type: 'string', default: 'none' },
    'allow-legacy-windows': { type: 'boolean', default: false },
  } });
  const [command] = positionals;
  const usage = () => { throw Object.assign(new Error('Use prepare/runtime --target --stage, finalize --stage --host-protocol --entry-protocol, or verify --directory --target'), { errorCode: 'XRAY_ARGUMENT_INVALID' }); };
  if (positionals.length !== 1) usage();
  let result;
  if (command === 'runtime') {
    if (!values.target || !values.stage) usage();
    result = await prepareRuntime({ target: values.target, stage: resolve(values.stage), offline: values.offline, sourceCommit: values['source-commit'] });
  } else if (command === 'prepare') {
    if (!values.target || !values.stage) usage();
    result = await prepareAssets({ target: values.target, stage: resolve(values.stage),
      ...(values.cache ? { cache: resolve(values.cache) } : {}), ...(values.manifest ? { manifest: resolve(values.manifest) } : {}),
      offline: values.offline, sourceCommit: values['source-commit'], buildWindowsHost: !values['assets-only'] });
  } else if (command === 'finalize') {
    if (!values.stage || !values['host-protocol'] || !values['entry-protocol'] || !/^[12]$/.test(values['host-protocol'])) usage();
    result = await finalizeRuntimeManifest({ stage: resolve(values.stage),
      ...(values.directory ? { directory: resolve(values.directory) } : {}), ...(values.host ? { host: resolve(values.host) } : {}),
      hostProtocol: Number(values['host-protocol']), entryProtocol: values['entry-protocol'], signingMode: values['signing-mode'] });
  } else if (command === 'verify') {
    if (!values.directory || !values.target) usage();
    result = await verifyDirectory(resolve(values.directory), values.target, { allowLegacyWindows: values['allow-legacy-windows'] });
  } else usage();
  console.log(JSON.stringify({ status: 'PASS', operation: command, result }));
} catch (e) {
  console.error(JSON.stringify({ status: 'FAIL', errorCode: e.errorCode ?? 'XRAY_ASSET_OPERATION_FAILED',
    errorType: e.name, statusCode: e.statusCode ?? null }));
  process.exitCode = 1;
}
