import { createRequire } from 'node:module';

const dependencies = process.env.JEV_VALIDATION_DEPENDENCIES;
if (!dependencies) throw new Error('Set JEV_VALIDATION_DEPENDENCIES to the desktop package.json');
const require = createRequire(dependencies);
const runtime = require('playwright-core');
const executablePath = process.env.JEV_VALIDATION_BROWSER;
if (!executablePath) throw new Error('Set JEV_VALIDATION_BROWSER to an isolated-test browser executable');

const nativeLaunch = runtime.chromium.launch.bind(runtime.chromium);
const nativePersistent = runtime.chromium.launchPersistentContext.bind(runtime.chromium);
runtime.chromium.launch = (options = {}) => nativeLaunch({
  ...(!options.channel && !options.executablePath ? { executablePath } : {}),
  headless: true,
  ...options,
});
runtime.chromium.launchPersistentContext = (directory, options = {}) => nativePersistent(directory, {
  ...(!options.channel && !options.executablePath ? { executablePath } : {}),
  headless: true,
  ...options,
});

export const chromium = runtime.chromium;
export const firefox = runtime.firefox;
export const webkit = runtime.webkit;
export const devices = runtime.devices;
