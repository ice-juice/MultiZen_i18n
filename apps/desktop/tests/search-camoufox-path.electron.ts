import { app } from "electron";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { cp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { randomUUID } from "node:crypto";
import type { Profile } from "@multizen/types";
import { defaultFingerprint } from "../../../packages/profile-manager/src/fingerprint";
import { EngineRouter } from "../src/main/engineRouter";
import { assertCamoufoxSearchLaunchPath, camoufoxSearchCandidateDirectory, resolveAdoptedCamoufoxSearchCandidate } from "../src/main/search/camoufoxSearch";

const config = JSON.parse(readFileSync(process.env.MULTIZEN_SEARCH_PATH_CONFIG!, "utf8"));
app.setPath("userData", join(config.data, "electron")); app.setPath("sessionData", join(config.data, "session"));
const report: any = { startedAt: new Date().toISOString(), checks: [], failures: [], boundary: "Actual EngineRouter/FirefoxBrowserDriver with owned legacy long-path candidate copies. Existing fixed candidate bypasses unavailable upstream bootstrap. No user profile, original installation, native toolbar or external result page is modified/tested." };
const check = (name: string, detail: unknown = true) => { report.checks.push({ name, detail }); console.log(`PASS ${name}`); };
let router: EngineRouter | undefined;
app.whenReady().then(async () => {
  const manifest = JSON.parse(await readFile(join(config.sourceCandidate, "multizen-search-candidate.json"), "utf8"));
  const id = randomUUID(), now = new Date().toISOString(), dataDir = join(config.data, "profiles", id);
  const browserDir = join(dataDir, "engines/camoufox"), legacy = join(config.candidatesRoot, manifest.candidateId);
  await mkdir(browserDir, { recursive: true });
  const marker = JSON.parse(await readFile(join(config.sourceProfile, "engines/camoufox/multizen-search-adoption.json"), "utf8"));
  assert.equal(marker.candidateId, manifest.candidateId);
  const markerText = JSON.stringify(marker) + "\n";
  await writeFile(join(browserDir, "multizen-search-adoption.json"), markerText);
  const profile: Profile = { id, name: "Owned long-path adopted search", engine: "camoufox", tags: [], fingerprint: defaultFingerprint(id), dataDir, startUrl: "about:blank", searchProvider: "google", searchProviderManaged: true, createdAt: now, updatedAt: now };
  const profiles = new Map([[id, profile]]);
  let ensureCalls = 0;
  const registry: any = { get: () => ({ ensure: async () => { ensureCalls++; throw Error("UPSTREAM_UNAVAILABLE_FOR_FIXED_CANDIDATE"); },
    getSearchCandidateRoot: () => config.candidatesRoot,
    resolveAdoptedSearchCandidate: (dir: string) => resolveAdoptedCamoufoxSearchCandidate(dir, config.candidatesRoot, { allowMissing: true }),
  }) };
  router = new EngineRouter({ profileManager: { get: (key: string) => profiles.get(key), markOpened: () => {} } as any,
    engineRegistry: registry, getDefaultEngine: () => "camoufox", chromiumDriver: Object.assign(new EventEmitter(), { closeAll: async () => {} }) as any });
  console.log("STAGE copy exact legacy candidate into owned overlong layout");
  await cp(config.sourceCandidate, legacy, { recursive: true, force: false, errorOnExist: true });
  const legacyBytes = Buffer.byteLength(join(legacy, "dependentlibs.list"), "utf8");
  assert.ok(legacyBytes >= 260, `Legacy fixture must reproduce failure length: ${legacyBytes}`);
  assert.throws(() => assertCamoufoxSearchLaunchPath(join(legacy, "camoufox.exe")), /SEARCH_CANDIDATE_PATH_TOO_LONG/);
  check("owned legacy layout crosses the measured XPCOM UTF-8 limit", { dependentListBytes: legacyBytes, characters: join(legacy, "dependentlibs.list").length });
  for (const provider of ["google", "bing", "duckduckgo"] as const) {
    profiles.set(id, { ...profile, searchProvider: provider });
    console.log(`STAGE actual adopted driver launch ${provider}`);
    await router.launch(id);
    assert.equal(router.getSearchState(id)?.state, "applied"); assert.equal(router.getSearchState(id)?.actualProvider, provider);
    check(`real driver applies ${provider} from the same adopted identity at a safe path`, router.getSearchState(id));
    await router.close(id); assert.equal(router.isRunning(id), false);
  }
  const compact = camoufoxSearchCandidateDirectory(config.candidatesRoot, manifest.candidateId);
  const resolved = await resolveAdoptedCamoufoxSearchCandidate(browserDir, config.candidatesRoot);
  assert.ok(resolved); assert.equal(resolved.executablePath, join(compact, "camoufox.exe"));
  assert.equal(resolved.candidateId, marker.candidateId); assert.equal(resolved.manifestHash, marker.manifestHash);
  assert.equal(basename(compact).length, 64); assert.equal(ensureCalls, 0);
  assert.equal((await stat(legacy)).isDirectory(), true);
  assert.equal(await readFile(join(legacy, "multizen-search-candidate.json"), "utf8"), await readFile(join(compact, "multizen-search-candidate.json"), "utf8"));
  assert.deepEqual(JSON.parse(await readFile(join(browserDir, "multizen-search-adoption.json"), "utf8")), marker);
  check("old directory remains and full candidate/adoption/manifest identities are unchanged", { candidateId: resolved.candidateId, manifestHash: resolved.manifestHash, legacy: relative(config.data, legacy), compact: relative(config.data, compact), compactDependentListBytes: Buffer.byteLength(join(compact, "dependentlibs.list"), "utf8"), ensureCalls });
  profiles.set(id, { ...profile, searchProvider: undefined, searchProviderManaged: false });
  await router.launch(id); assert.equal(router.getSearchState(id)?.state, "unmanaged"); assert.equal(router.getSearchState(id)?.actualProvider, "duckduckgo");
  await router.close(id); check("cancel management keeps DuckDuckGo and relaunches the compact adopted candidate");
}).catch(error => { report.failures.push(String(error?.stack ?? error)); console.error(error); }).finally(async () => {
  await router?.closeAll().catch(error => report.failures.push(`cleanup:${String(error)}`));
  report.result = report.failures.length ? "FAIL" : "PASS"; report.finishedAt = new Date().toISOString();
  await writeFile(join(config.data, "report.json"), JSON.stringify(report, null, 2)); app.exit(report.failures.length ? 1 : 0);
});
