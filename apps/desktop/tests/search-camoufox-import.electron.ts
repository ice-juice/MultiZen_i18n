import { app } from "electron";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { readFile, writeFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Profile } from "@multizen/types";
import { defaultFingerprint } from "../../../packages/profile-manager/src/fingerprint";
import { exportProfile, importProfile } from "../../../packages/profile-manager/src/archive";
import { EngineRouter } from "../src/main/engineRouter";
import { resolveAdoptedCamoufoxSearchCandidate } from "../src/main/search/camoufoxSearch";

const config = JSON.parse(readFileSync(process.env.MULTIZEN_SEARCH_IMPORT_CONFIG!, "utf8"));
app.setPath("userData", join(config.data, "electron"));
app.setPath("sessionData", join(config.data, "session"));
const report: any = {
  startedAt: new Date().toISOString(), checks: [], failures: [], observations: {},
  boundary: "Actual MZAR export/import and EngineRouter/FirefoxBrowserDriver, native readback, fresh candidate cache. Bootstrap ensure uses the already cached exact original engine; no download, external results-page or cross-device execution claim.",
};
const check = (name: string, detail: unknown = true) => { report.checks.push({ name, detail }); console.log(`PASS ${name}`); };
const markerPath = (root: string) => join(root, "engines/camoufox/multizen-search-adoption.json");
let router: EngineRouter | undefined;

app.whenReady().then(async () => {
  const id = basename(config.sourceProfile), now = new Date().toISOString();
  const source: Profile = {
    id, name: "Camoufox missing-cache import", engine: "camoufox", tags: [],
    fingerprint: defaultFingerprint(id), dataDir: config.sourceProfile, startUrl: "about:blank",
    createdAt: now, updatedAt: now, searchProvider: "bing", searchProviderManaged: true,
  };
  const sourceMarker = JSON.parse(await readFile(markerPath(source.dataDir), "utf8"));
  const passphrase = "synthetic-search-import-fixture-only";
  const archive = join(config.data, "import-fixture.mzar");
  console.log("STAGE export and import actual profile archive");
  await exportProfile(source, passphrase, archive);
  const imported = await importProfile(archive, passphrase, join(config.data, "profiles"), { idTaken: () => true });
  assert.notEqual(imported.id, source.id);
  assert.equal(imported.searchProvider, "bing");
  assert.equal(imported.searchProviderManaged, true);
  assert.deepEqual(JSON.parse(await readFile(markerPath(imported.dataDir), "utf8")), sourceMarker);
  check("MZAR round trip preserves managed choice and exact adoption marker with a new profile ID", {
    sourceId: source.id, importedId: imported.id, sourceMarker, archiveBytes: (await stat(archive)).size,
  });
  await assert.rejects(stat(config.candidatesRoot), { code: "ENOENT" });
  assert.equal(await resolveAdoptedCamoufoxSearchCandidate(join(imported.dataDir, "engines/camoufox"), config.candidatesRoot, { allowMissing: true }), undefined);
  check("import starts with the entire candidate cache absent");

  const profiles = new Map([[imported.id, imported]]);
  const manager: any = { get: (profileId: string) => profiles.get(profileId), markOpened: () => {} };
  let ensureCalls = 0, upstreamAvailable = true;
  const cachedBootstrap: any = { get: () => ({
    ensure: async () => {
      ensureCalls++;
      if (!upstreamAvailable) throw new Error("TEST_UPSTREAM_UNAVAILABLE");
      return { kind: "ready" };
    },
    resolveBinaryPath: () => join(config.originalRoot, "camoufox.exe"),
    getSearchCandidateRoot: () => config.candidatesRoot,
    resolveAdoptedSearchCandidate: (directory: string) => resolveAdoptedCamoufoxSearchCandidate(directory, config.candidatesRoot, { allowMissing: true }),
  }) };
  const chromiumStub: any = Object.assign(new EventEmitter(), { closeAll: async () => {} });
  router = new EngineRouter({ profileManager: manager, engineRegistry: cachedBootstrap, getDefaultEngine: () => "camoufox", chromiumDriver: chromiumStub });
  router.on("search-changed", event => console.log(`STATE ${JSON.stringify(event.result)}`));
  console.log("STAGE actual router launch rebuilds imported generation");
  const started = Date.now();
  const firstLaunch = await router.launch(imported.id);
  report.observations.rebuildLaunchMs = Date.now() - started;
  report.observations.firstPid = firstLaunch.pid;
  assert.equal(ensureCalls, 1);
  assert.equal(router.isRunning(imported.id), true);
  assert.equal(router.getSearchState(imported.id)?.state, "applied");
  assert.equal(router.getSearchState(imported.id)?.actualProvider, "bing");
  const rebuilt = await resolveAdoptedCamoufoxSearchCandidate(join(imported.dataDir, "engines/camoufox"), config.candidatesRoot);
  assert.ok(rebuilt);
  assert.equal(rebuilt.candidateId, sourceMarker.candidateId);
  assert.equal(rebuilt.manifestHash, sourceMarker.manifestHash);
  assert.deepEqual(JSON.parse(await readFile(markerPath(imported.dataDir), "utf8")), sourceMarker);
  check("router reconstructs identical candidate ID and manifest and applies imported Bing choice", {
    ensureCalls, candidateId: rebuilt.candidateId, manifestHash: rebuilt.manifestHash,
    fileCount: Object.keys(rebuilt.manifest.candidateFiles).length, state: router.getSearchState(imported.id),
  });
  await router.close(imported.id);
  assert.equal(router.isRunning(imported.id), false);

  upstreamAvailable = false;
  console.log("STAGE restart with upstream bootstrap unavailable");
  const restarted = Date.now();
  await router.launch(imported.id);
  report.observations.fixedCandidateRestartMs = Date.now() - restarted;
  assert.equal(ensureCalls, 1);
  assert.equal(router.getSearchState(imported.id)?.state, "applied");
  assert.equal(router.getSearchState(imported.id)?.actualProvider, "bing");
  check("restarted imported profile reuses rebuilt candidate without upstream bootstrap", { ensureCalls, state: router.getSearchState(imported.id) });
  await router.close(imported.id);
  assert.equal(router.isRunning(imported.id), false);
  check("both owned browser sessions close cleanly");
}).catch(error => {
  report.failures.push(String(error?.stack ?? error)); console.error(error);
}).finally(async () => {
  await router?.closeAll().catch(error => report.failures.push(`cleanup: ${String(error)}`));
  report.finishedAt = new Date().toISOString();
  report.result = report.failures.length ? "FAIL" : "PASS";
  await writeFile(join(config.data, "report.json"), JSON.stringify(report, null, 2));
  app.exit(report.failures.length ? 1 : 0);
});
