/** The fixture CA is trusted only by this test child, never by the application. */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
const env = { ...process.env, NODE_EXTRA_CA_CERTS: resolve(root, 'tests/fixtures/network-test-cert.pem') };
const child = spawn(process.execPath, [resolve(root, 'node_modules/vitest/vitest.mjs'), 'run', '--config', 'vitest.network.config.ts', ...process.argv.slice(2)], { cwd: root, env, stdio: 'inherit', windowsHide: true });
child.once('error', error => { console.error(error); process.exitCode = 1; });
child.once('exit', code => { process.exitCode = code ?? 1; });
