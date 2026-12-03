/** Actual Playwright Electron argument builder; spawn is intercepted before OS execution. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const require = createRequire(join(root, 'apps/desktop/package.json'));
const childProcess = require('node:child_process');
const { _electron } = require('playwright-core');
assert.equal(require('playwright-core/package.json').version, '1.60.0');

for (const explicitSandbox of [false, true]) {
  test(`real Electron.launch on Linux: ${explicitSandbox ? 'explicit sandbox prevents injection' : 'omitted sandbox injects no-sandbox'}`,
    { skip: process.platform !== 'linux', timeout: 15000 }, async () => {
      const stage = await mkdtemp(join(tmpdir(), 'multizen-playwright-argv-'));
      const executable = join(stage, 'nonexistent-AppRun'), original = childProcess.spawn;
      let captured, calls = 0;
      childProcess.spawn = (command, args, options) => {
        calls++; captured = { command, args: [...args], shell: options.shell, detached: options.detached };
        // No process, GUI, executable fixture, filesystem policy or OS setting
        // is invoked by this regression. A missing path also fails closed if
        // a future implementation bypasses this hook.
        throw new Error('CONTROLLED_ELECTRON_SPAWN_INTERCEPT');
      };
      syncBuiltinESMExports();
      try {
        await assert.rejects(_electron.launch({ executablePath: executable, args: ['--', 'https://appimage.invalid/argv-proof'],
          artifactsDir: stage, env: { PATH: '/usr/bin:/bin' }, timeout: 5000,
          ...(explicitSandbox ? { chromiumSandbox: true } : {}) }), /CONTROLLED_ELECTRON_SPAWN_INTERCEPT/);
        assert.equal(calls, 1); assert.equal(captured.command, executable);
        assert.equal(captured.shell, false); assert.equal(captured.detached, true);
        assert.equal(captured.args.includes('--no-sandbox'), !explicitSandbox);
        assert.equal(captured.args.filter(value => value === '--').length, 1);
        assert.equal(captured.args.filter(value => value === 'https://appimage.invalid/argv-proof').length, 1);
        assert.ok(captured.args.includes('--inspect=0')); assert.ok(captured.args.includes('--remote-debugging-port=0'));
      } finally {
        childProcess.spawn = original; syncBuiltinESMExports();
        const suffix = relative(resolve(tmpdir()), resolve(stage));
        assert.ok(suffix.startsWith('multizen-playwright-argv-') && !suffix.includes('..'));
        await rm(stage, { recursive: true, force: true });
      }
    });
}
