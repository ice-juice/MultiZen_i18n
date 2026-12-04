/* Standalone Electron main process probe. No BrowserWindow or real profile is opened. */
const { app, safeStorage } = require('electron');
const { mkdirSync, writeFileSync } = require('node:fs');
const { resolve, join } = require('node:path');
const { randomUUID } = require('node:crypto');
const os = require('node:os');

function option(name) {
  const i = process.argv.indexOf(name);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`Missing ${name}`);
  return process.argv[i + 1];
}
const directory = resolve(option('--probe-directory'));
const output = resolve(option('--probe-output'));
const sqliteIndex = process.argv.indexOf('--sqlite-module');
const sqliteModule = sqliteIndex < 0 ? undefined : process.argv[sqliteIndex + 1];
mkdirSync(directory, { recursive: true });
app.setName('MultiZen Xray M0 synthetic storage probe');
app.setPath('userData', join(directory, 'user-data'));
app.setPath('sessionData', join(directory, 'session-data'));
app.setAppLogsPath(join(directory, 'logs'));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-background-networking');

const report = {
  schemaVersion: 1,
  startedAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  osRelease: os.release(),
  runtime: { electron: process.versions.electron, node: process.versions.node, modules: process.versions.modules, chrome: process.versions.chrome },
  isolation: { syntheticValueOnly: true, newUserData: true, browserWindowCreated: false, userProfilesOpened: false, nativeModulesRebuilt: false },
  safeStorage: { result: 'NOT_RUN' },
  nativeSqlite: { result: 'NOT_RUN' },
};
function finish(code) {
  report.finishedAt = new Date().toISOString();
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  app.exit(code);
}
const watchdog = setTimeout(() => {
  report.result = 'BLOCKED';
  report.reasonCode = 'APP_READY_OR_STORAGE_TIMEOUT';
  finish(2);
}, 20000);
app.whenReady().then(() => {
  const available = safeStorage.isEncryptionAvailable();
  const backend = process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : 'os-protected';
  const acceptable = available && !(process.platform === 'linux' && backend === 'basic_text');
  report.safeStorage = { available, backend, acceptable, result: 'BLOCKED', roundTrip: false };
  if (acceptable) {
    const value = 'multizen-m0-synthetic-' + randomUUID();
    const ciphertext = safeStorage.encryptString(value);
    const roundTrip = safeStorage.decryptString(ciphertext) === value;
    report.safeStorage = { ...report.safeStorage, roundTrip, ciphertextBytes: ciphertext.length, result: roundTrip && ciphertext.length > 0 ? 'PASS' : 'FAIL' };
    ciphertext.fill(0);
  } else {
    report.safeStorage.reasonCode = backend === 'basic_text' ? 'BASIC_TEXT_REJECTED' : 'OS_ENCRYPTION_UNAVAILABLE';
  }
  if (sqliteModule) {
    try {
      const Database = require(resolve(sqliteModule));
      const database = new Database(':memory:');
      try {
        const row = database.prepare('SELECT 41 + 1 AS result').get();
        report.nativeSqlite = { result: row.result === 42 ? 'PASS' : 'FAIL', inMemoryOnly: true, valueMatches: row.result === 42 };
      } finally { database.close(); }
    } catch (error) {
      report.nativeSqlite = { result: 'FAIL', reasonCode: error.code || 'NATIVE_MODULE_LOAD_FAILED', errorClass: error.name, inMemoryOnly: true };
    }
  }
  report.result = report.safeStorage.result === 'PASS' && report.nativeSqlite.result !== 'FAIL' ? 'PASS' : 'BLOCKED';
  clearTimeout(watchdog);
  finish(report.result === 'PASS' ? 0 : 2);
}).catch(error => {
  clearTimeout(watchdog);
  report.result = 'FAIL';
  report.reasonCode = error.code || 'STORAGE_PROBE_FAILED';
  report.errorClass = error.name;
  finish(1);
});
