import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  getManagedSearchProvider, getSearchProviderDefinition, isSearchProviderId,
  type SearchApplicationResult, type SearchProviderId, type StoredSearchConfig,
} from "@multizen/types";
import {
  buildCamoufoxPatchedResources, camoufoxSearchRecipeHash, CAMOUFOX_SEARCH_ADAPTER_VERSION, CAMOUFOX_SEARCH_ADOPTION_FILE,
  CAMOUFOX_SEARCH_NONCE_PREF, CAMOUFOX_SEARCH_PATCH_ID, CAMOUFOX_SEARCH_PROVIDER_PREF,
  CAMOUFOX_SEARCH_NONCE_ENV,
  CAMOUFOX_SEARCH_SOURCE_HASHES, CAMOUFOX_SEARCH_STATUS_FILE, sha256,
} from "./camoufoxSearchPatch";

interface CandidateManifest {
  schemaVersion: 2;
  patchId: string;
  candidateId: string;
  baseVersion: string;
  recipeHash: string;
  sourceFiles: Record<string, string>;
  candidateFiles: Record<string, string>;
  modifiedSourceEntries: Record<string, string>;
}
export interface CamoufoxSearchCandidate {
  executablePath: string;
  candidateId: string;
  manifest: CandidateManifest;
  manifestHash: string;
}
export interface PreparedCamoufoxSearch {
  executablePath?: string;
  firefoxUserPrefs?: Record<string, string>;
  browserEnv?: Record<string, string>;
  result: SearchApplicationResult;
  finish(options?: { signal?: AbortSignal }): Promise<SearchApplicationResult>;
}
const prepared = new Map<string, Promise<CamoufoxSearchCandidate>>();
const validatedTrees = new Map<string, string>();
const MANIFEST_FILE = "multizen-search-candidate.json";
const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
function trace(stage: string, details?: unknown): void {
  if (process.env.MULTIZEN_SEARCH_DIAGNOSTICS === "1") console.info(`[multizen-search] ${stage}`, details ?? "");
}
const errorCode = (error: unknown, fallback = "SEARCH_CANDIDATE_PREPARE_FAILED"): string =>
  error instanceof Error && /^SEARCH_[A-Z_]+$/.test(error.message) ? error.message : fallback;
const hashFile = async (file: string): Promise<string> => {
  const hash = createHash("sha256");
  const started = Date.now();
  // Larger reads keep a full-tree integrity check from spending most of its
  // time scheduling thousands of 64 KiB filesystem completions on Windows.
  for await (const chunk of createReadStream(file, { highWaterMark: 4 * 1024 * 1024 })) hash.update(chunk);
  if (Date.now() - started > 1000) trace("slow-file-hash", { file: file.split(/[\\/]/).pop(), elapsedMs: Date.now() - started });
  return hash.digest("hex");
};
const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === "ENOENT";
function ownedChild(root: string, path: string): void {
  const child = relative(resolve(root), resolve(path));
  if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) throw new Error("SEARCH_CANDIDATE_PATH_INVALID");
}

async function directoryEntries(directory: string, prefix = ""): Promise<Array<{ file: string; size: number; mtimeMs: number; ctimeMs: number }>> {
  const result: Array<{ file: string; size: number; mtimeMs: number; ctimeMs: number }> = [];
  for (const entry of await readdir(join(directory, prefix), { withFileTypes: true })) {
    const file = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error("SEARCH_CANDIDATE_LINK_UNSUPPORTED");
    if (entry.isDirectory()) result.push(...await directoryEntries(directory, file));
    else if (entry.isFile()) {
      const info = await stat(join(directory, file));
      result.push({ file, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs });
    } else throw new Error("SEARCH_CANDIDATE_FILE_UNSUPPORTED");
  }
  return result.sort((a, b) => a.file.localeCompare(b.file, "en"));
}
async function directoryHashes(directory: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const files = await directoryEntries(directory);
  trace("source-hash-start", { files: files.length });
  let completed = 0;
  for (const { file } of files) {
    result[file] = await hashFile(join(directory, file));
    if (++completed % 50 === 0) trace("source-hash-progress", { completed, total: files.length });
  }
  trace("source-hash-done", { files: files.length });
  return result;
}
const manifestText = (manifest: CandidateManifest): string => JSON.stringify(manifest, null, 2) + "\n";
function candidateIdentity(files: Record<string, string>, recipeHash: string): string {
  return `${CAMOUFOX_SEARCH_PATCH_ID}-${sha256(JSON.stringify([recipeHash, files]))}`;
}
function validCandidateId(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(CAMOUFOX_SEARCH_PATCH_ID + "-") &&
    /^[a-f0-9]{64}$/.test(value.slice(CAMOUFOX_SEARCH_PATCH_ID.length + 1));
}

/** The Windows XPCOM glue uses a 260-byte UTF-8 dependentlibs.list buffer,
 * including its terminating NUL. A Unicode path shorter than MAX_PATH in
 * characters can still exceed this byte limit before the DLL loader runs. */
export function assertCamoufoxSearchLaunchPath(executablePath: string): void {
  if (process.platform === "win32" && Buffer.byteLength(join(dirname(resolve(executablePath)), "dependentlibs.list"), "utf8") >= 260) {
    throw Object.assign(new Error("SEARCH_CANDIDATE_PATH_TOO_LONG"), { errorCode: "SEARCH_CANDIDATE_PATH_TOO_LONG" });
  }
}

/** Keep the complete content digest; the full human/version ID lives in the
 * authenticated manifest and adoption marker rather than the directory name. */
export function camoufoxSearchCandidateDirectory(root: string, candidateId: string): string {
  if (!validCandidateId(candidateId)) throw new Error("SEARCH_ADOPTION_INVALID");
  const directory = join(resolve(root), candidateId.slice(CAMOUFOX_SEARCH_PATCH_ID.length + 1));
  ownedChild(root, directory);
  return directory;
}
async function validateCandidate(directory: string, candidateId: string, expectedManifestHash?: string): Promise<CamoufoxSearchCandidate> {
  trace("candidate-validation-start", { candidateId });
  const text = await readFile(join(directory, MANIFEST_FILE), "utf8");
  const actual = JSON.parse(text) as CandidateManifest;
  const manifestHash = sha256(text);
  if ((expectedManifestHash && manifestHash !== expectedManifestHash) || actual.schemaVersion !== 2 ||
      !validCandidateId(candidateId) || actual.candidateId !== candidateId || actual.patchId !== CAMOUFOX_SEARCH_PATCH_ID ||
      actual.recipeHash !== camoufoxSearchRecipeHash() || !actual.sourceFiles || !actual.candidateFiles ||
      candidateIdentity(actual.candidateFiles, actual.recipeHash) !== candidateId) throw new Error("SEARCH_CANDIDATE_MANIFEST_INVALID");
  for (const [file, expected] of Object.entries(CAMOUFOX_SEARCH_SOURCE_HASHES)) {
    if (actual.sourceFiles[file] !== expected) throw new Error("SEARCH_CANDIDATE_SOURCE_UNVERIFIED");
  }
  const expectedFiles = Object.keys(actual.candidateFiles);
  if (JSON.stringify(Object.keys(actual.sourceFiles)) !== JSON.stringify(expectedFiles)) throw new Error("SEARCH_CANDIDATE_MANIFEST_INVALID");
  for (const file of expectedFiles) {
    ownedChild(directory, join(directory, file));
    if (!/^[a-f0-9]{64}$/.test(actual.candidateFiles[file] ?? "")) throw new Error("SEARCH_CANDIDATE_MANIFEST_INVALID");
    if (!["omni.ja", "distribution/policies.json"].includes(file) && actual.sourceFiles[file] !== actual.candidateFiles[file]) throw new Error("SEARCH_CANDIDATE_MANIFEST_INVALID");
  }
  const entries = await directoryEntries(directory);
  if (JSON.stringify(entries.map(entry => entry.file).filter(file => file !== MANIFEST_FILE)) !== JSON.stringify(expectedFiles)) throw new Error("SEARCH_CANDIDATE_FILESET_MISMATCH");
  const stamp = JSON.stringify([manifestHash, entries]);
  if (validatedTrees.get(directory) !== stamp) {
    let completed = 0;
    for (const file of expectedFiles) {
      if (await hashFile(join(directory, file)) !== actual.candidateFiles[file]) throw new Error("SEARCH_CANDIDATE_HASH_MISMATCH");
      if (++completed % 50 === 0) trace("candidate-hash-progress", { completed, total: expectedFiles.length });
    }
    validatedTrees.set(directory, stamp);
  }
  trace("candidate-validation-done", { candidateId, files: expectedFiles.length });
  return { executablePath: join(directory, "camoufox.exe"), candidateId, manifest: actual, manifestHash };
}

async function publishCandidate(staging: string, destination: string, candidateId: string, manifestHash: string): Promise<CamoufoxSearchCandidate> {
  try {
    await rename(staging, destination);
    // A same-filesystem rename preserves the tree already verified in staging.
    const verifiedStamp = validatedTrees.get(staging);
    if (verifiedStamp) validatedTrees.set(destination, verifiedStamp);
  } catch (error) {
    // A concurrent process may have published the same immutable generation.
    try { await validateCandidate(destination, candidateId, manifestHash); } catch { throw error; }
  }
  return validateCandidate(destination, candidateId, manifestHash);
}

async function launchableCandidate(root: string, candidate: CamoufoxSearchCandidate): Promise<CamoufoxSearchCandidate> {
  try { assertCamoufoxSearchLaunchPath(candidate.executablePath); return candidate; }
  catch (error) { if (!(error instanceof Error) || error.message !== "SEARCH_CANDIDATE_PATH_TOO_LONG") throw error; }
  const destination = camoufoxSearchCandidateDirectory(root, candidate.candidateId);
  assertCamoufoxSearchLaunchPath(join(destination, "camoufox.exe"));
  const staging = join(resolve(root), `.staging-${randomUUID()}`);
  ownedChild(root, staging);
  try {
    // Keep old candidates and all profiles in place. The same full manifest
    // and candidate identity are verified before publishing this shorter copy.
    await cp(dirname(candidate.executablePath), staging, { recursive: true, force: false, errorOnExist: true });
    await validateCandidate(staging, candidate.candidateId, candidate.manifestHash);
    return await publishCandidate(staging, destination, candidate.candidateId, candidate.manifestHash);
  } finally { ownedChild(root, staging); await rm(staging, { recursive: true, force: true }); }
}

async function existingCandidate(root: string, candidateId: string, manifestHash: string): Promise<CamoufoxSearchCandidate | undefined> {
  const compact = camoufoxSearchCandidateDirectory(root, candidateId), legacy = join(resolve(root), candidateId);
  ownedChild(root, legacy);
  for (const directory of [compact, legacy]) {
    try { await stat(directory); }
    catch (error) { if (isMissing(error)) continue; throw error; }
    // An existing corrupt generation is never overwritten or silently skipped.
    return launchableCandidate(root, await validateCandidate(directory, candidateId, manifestHash));
  }
  return undefined;
}

/** Original files stay untouched; a derived identity is selected per adopted profile. */
export async function ensureCamoufoxSearchCandidate(
  sourceDirectory: string,
  candidatesDirectory = join(dirname(sourceDirectory), "camoufox-search-candidates"),
): Promise<CamoufoxSearchCandidate> {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("SEARCH_CANDIDATE_PLATFORM_UNVERIFIED");
  const source = resolve(sourceDirectory), destinationRoot = resolve(candidatesDirectory);
  if (source === destinationRoot || destinationRoot.startsWith(source + sep)) throw new Error("SEARCH_CANDIDATE_PATH_INVALID");
  const identity = JSON.parse(await readFile(join(source, "version.json"), "utf8"));
  if (identity.version !== "152.0.4" || identity.release !== "beta.30") throw new Error("SEARCH_CANDIDATE_VERSION_UNVERIFIED");
  const stamps = await directoryEntries(source);
  const key = JSON.stringify([source, destinationRoot, stamps]);
  const existing = prepared.get(key);
  if (existing) {
    const candidate = await existing;
    // Each launch checks the selected derived files, not just an untrusted marker.
    return launchableCandidate(destinationRoot, await validateCandidate(dirname(candidate.executablePath), candidate.candidateId, candidate.manifestHash));
  }
  const operation = (async (): Promise<CamoufoxSearchCandidate> => {
    const sourceFiles = await directoryHashes(source);
    for (const [file, expected] of Object.entries(CAMOUFOX_SEARCH_SOURCE_HASHES)) {
      if (sourceFiles[file] !== expected) throw new Error("SEARCH_CANDIDATE_SOURCE_UNVERIFIED");
    }
    trace("resource-patch-start");
    const resources = buildCamoufoxPatchedResources(await readFile(join(source, "omni.ja")), await readFile(join(source, "distribution/policies.json"), "utf8"));
    trace("resource-patch-done");
    if (sourceFiles[MANIFEST_FILE]) throw new Error("SEARCH_CANDIDATE_SOURCE_UNVERIFIED");
    const candidateFiles = { ...sourceFiles,
      "omni.ja": sha256(resources.omni), "distribution/policies.json": sha256(resources.policies) };
    const recipeHash = camoufoxSearchRecipeHash();
    const candidateId = candidateIdentity(candidateFiles, recipeHash);
    const destination = camoufoxSearchCandidateDirectory(destinationRoot, candidateId);
    const manifest: CandidateManifest = { schemaVersion: 2, patchId: CAMOUFOX_SEARCH_PATCH_ID, candidateId,
      baseVersion: "152.0.4-beta.30", recipeHash, sourceFiles, candidateFiles,
      modifiedSourceEntries: resources.entryHashes };
    const expectedManifestHash = sha256(manifestText(manifest));
    const cached = await existingCandidate(destinationRoot, candidateId, expectedManifestHash);
    if (cached) return cached;
    assertCamoufoxSearchLaunchPath(join(destination, "camoufox.exe"));
    const staging = join(destinationRoot, `.staging-${randomUUID()}`);
    ownedChild(destinationRoot, staging);
    await mkdir(destinationRoot, { recursive: true });
    try {
      trace("candidate-copy-start");
      await cp(source, staging, { recursive: true, force: false, errorOnExist: true });
      trace("candidate-copy-done");
      await writeFile(join(staging, "omni.ja"), resources.omni);
      await writeFile(join(staging, "distribution/policies.json"), resources.policies, "utf8");
      await writeFile(join(staging, MANIFEST_FILE), manifestText(manifest), "utf8");
      await validateCandidate(staging, candidateId, expectedManifestHash);
      return await publishCandidate(staging, destination, candidateId, expectedManifestHash);
    } finally {
      ownedChild(destinationRoot, staging);
      await rm(staging, { recursive: true, force: true });
    }
  })();
  prepared.set(key, operation);
  void operation.catch(() => prepared.delete(key));
  return operation;
}

interface NativeStatus {
  schemaVersion: number; patchId: string; nonce: string; requested: string;
  state: string; initialized: boolean; actualProvider?: string; actualName?: string;
  actualUrl?: string; reasonCode?: string;
}
export function interpretCamoufoxSearchStatus(raw: unknown, nonce: string, requested: SearchProviderId | undefined): SearchApplicationResult | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const data = raw as NativeStatus;
  if (data.schemaVersion !== 1 || data.patchId !== CAMOUFOX_SEARCH_PATCH_ID || data.nonce !== nonce || data.requested !== (requested ?? "")) return undefined;
  const actualProvider = isSearchProviderId(data.actualProvider) ? data.actualProvider : undefined;
  const actualMatches = actualProvider && data.actualUrl === getSearchProviderDefinition(actualProvider).searchUrl;
  const base: SearchApplicationResult = { requestedProvider: requested, actualProvider: actualMatches ? actualProvider : undefined,
    actualName: typeof data.actualName === "string" ? data.actualName : undefined,
    actualSearchUrl: typeof data.actualUrl === "string" ? data.actualUrl : undefined,
    state: "failed", adapterVersion: CAMOUFOX_SEARCH_ADAPTER_VERSION, engineVersion: "152.0.4-beta.30",
    capability: "configuration-proven", checkedAt: new Date().toISOString() };
  if (data.initialized !== true) return { ...base, reasonCode: "SEARCH_NATIVE_INITIALIZATION_FAILED" };
  if (data.state === "failed") return { ...base, reasonCode: /^SEARCH_[A-Z_]+$/.test(data.reasonCode ?? "") ? data.reasonCode : "SEARCH_NATIVE_APPLY_FAILED" };
  if (requested && data.state === "applied" && actualMatches && actualProvider === requested) return { ...base, state: "applied" };
  if (!requested && data.state === "unmanaged") return { ...base, state: "unmanaged" };
  return { ...base, reasonCode: "SEARCH_NATIVE_READBACK_MISMATCH" };
}

/** Pure decision exported for compatibility tests: cancellation does not downgrade a profile. */
export function needsCamoufoxSearchCandidate(config: StoredSearchConfig, adopted: boolean): boolean {
  return config.searchProviderManaged === true || adopted;
}

interface SearchAdoption { schemaVersion: number; patchId: string; candidateId: string; manifestHash: string }
async function readSearchAdoption(browserProfileDirectory: string): Promise<SearchAdoption | undefined> {
  try {
    const adoption = JSON.parse(await readFile(join(browserProfileDirectory, CAMOUFOX_SEARCH_ADOPTION_FILE), "utf8"));
    if (!adoption || adoption.schemaVersion !== 2 || adoption.patchId !== CAMOUFOX_SEARCH_PATCH_ID || !validCandidateId(adoption.candidateId) || !/^[a-f0-9]{64}$/.test(adoption.manifestHash)) throw new Error("SEARCH_ADOPTION_INVALID");
    return adoption;
  } catch (error) { if (isMissing(error)) return undefined; throw new Error("SEARCH_ADOPTION_INVALID"); }
}

/** Used before upstream bootstrap: a verified adopted candidate is self-contained. */
export async function resolveAdoptedCamoufoxSearchCandidate(browserProfileDirectory: string, candidatesDirectory: string, options: { allowMissing?: boolean } = {}): Promise<CamoufoxSearchCandidate | undefined> {
  const adoption = await readSearchAdoption(browserProfileDirectory);
  if (!adoption) return undefined;
  try {
    if (process.platform !== "win32" || process.arch !== "x64") throw new Error("SEARCH_CANDIDATE_PLATFORM_UNVERIFIED");
    const candidate = await existingCandidate(resolve(candidatesDirectory), adoption.candidateId, adoption.manifestHash);
    if (!candidate && !options.allowMissing) throw new Error("SEARCH_ADOPTED_CANDIDATE_UNAVAILABLE");
    return candidate;
  } catch (error) {
    if (error instanceof Error && error.message === "SEARCH_CANDIDATE_PATH_TOO_LONG") throw error;
    throw Object.assign(new Error("SEARCH_ADOPTED_CANDIDATE_UNAVAILABLE"), { errorCode: "SEARCH_ADOPTED_CANDIDATE_UNAVAILABLE", cause: error });
  }
}

export async function prepareCamoufoxSearch(
  profile: StoredSearchConfig,
  browserProfileDirectory: string,
  originalExecutablePath: string,
  options: { timeoutMs?: number; candidatesDirectory?: string } = {},
): Promise<PreparedCamoufoxSearch> {
  const result = (state: SearchApplicationResult["state"], fields: Partial<SearchApplicationResult> = {}): SearchApplicationResult => ({
    state, adapterVersion: CAMOUFOX_SEARCH_ADAPTER_VERSION, checkedAt: new Date().toISOString(), ...fields,
  });
  const adoptionFile = join(browserProfileDirectory, CAMOUFOX_SEARCH_ADOPTION_FILE);
  const adoption = await readSearchAdoption(browserProfileDirectory);
  const adopted = !!adoption;
  let requested: SearchProviderId | undefined, invalidRequested = false;
  try { requested = getManagedSearchProvider(profile); }
  catch {
    invalidRequested = true;
    if (!adopted) {
      const failed = result("failed", { reasonCode: "SEARCH_PROVIDER_INVALID" });
      return { result: failed, finish: async () => failed };
    }
  }
  if (!needsCamoufoxSearchCandidate(profile, adopted)) {
    const unmanaged = result("unmanaged"); return { result: unmanaged, finish: async () => unmanaged };
  }
  let candidate: CamoufoxSearchCandidate;
  try {
    if (adoption) {
      const candidateRoot = resolve(options.candidatesDirectory ?? join(dirname(dirname(originalExecutablePath)), "camoufox-search-candidates"));
      const existingCandidate = await resolveAdoptedCamoufoxSearchCandidate(browserProfileDirectory, candidateRoot, { allowMissing: true });
      if (existingCandidate) candidate = existingCandidate;
      else {
        // Imported profiles may carry a marker without the external engine
        // cache. Rebuild only a missing generation, never overwrite corruption.
        candidate = await ensureCamoufoxSearchCandidate(dirname(originalExecutablePath), candidateRoot);
        if (candidate.candidateId !== adoption.candidateId || candidate.manifestHash !== adoption.manifestHash) throw new Error("SEARCH_ADOPTED_CANDIDATE_REBUILD_MISMATCH");
      }
    } else candidate = await ensureCamoufoxSearchCandidate(dirname(originalExecutablePath), options.candidatesDirectory);
  }
  catch (error) {
    if (error instanceof Error && error.message === "SEARCH_CANDIDATE_PATH_TOO_LONG") throw error;
    // Reverting an already adopted profile to the broken upstream service can
    // overwrite search metadata. Never perform that implicit downgrade.
    if (adopted) throw Object.assign(new Error("SEARCH_ADOPTED_CANDIDATE_UNAVAILABLE"), { errorCode: "SEARCH_ADOPTED_CANDIDATE_UNAVAILABLE", cause: error });
    const code = errorCode(error);
    const unsupported = result(code.endsWith("UNVERIFIED") ? "unverified" : "failed", { requestedProvider: requested, reasonCode: code, capability: "unknown" });
    return { result: unsupported, finish: async () => unsupported };
  }
  await mkdir(browserProfileDirectory, { recursive: true });
  // Persist adoption before any repaired process can modify this profile. This
  // also makes a failed launch retry keep the same resource schema.
  const temporary = `${adoptionFile}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ schemaVersion: 2, patchId: CAMOUFOX_SEARCH_PATCH_ID, candidateId: candidate.candidateId, manifestHash: candidate.manifestHash }) + "\n", { encoding: "utf8", flag: "wx" });
    await rename(temporary, adoptionFile);
  } finally { await rm(temporary, { force: true }); }
  const nonce = randomUUID();
  const pending = result(requested ? "pending" : "unmanaged", { requestedProvider: requested, engineVersion: "152.0.4-beta.30", capability: "configuration-proven" });
  return {
    executablePath: candidate.executablePath,
    firefoxUserPrefs: { [CAMOUFOX_SEARCH_PROVIDER_PREF]: requested ?? "", [CAMOUFOX_SEARCH_NONCE_PREF]: nonce },
    browserEnv: { [CAMOUFOX_SEARCH_NONCE_ENV]: nonce },
    result: pending,
    async finish(finishOptions = {}) {
      const end = Date.now() + (options.timeoutMs ?? 15000);
      while (Date.now() < end) {
        if (finishOptions.signal?.aborted) return result("failed", { ...pending, state: "failed", reasonCode: "SEARCH_BROWSER_CLOSED" });
        try {
          const raw = JSON.parse(await readFile(join(browserProfileDirectory, CAMOUFOX_SEARCH_STATUS_FILE), "utf8"));
          const interpreted = interpretCamoufoxSearchStatus(raw, nonce, requested);
          if (interpreted) return invalidRequested ? { ...interpreted, state: "failed", reasonCode: "SEARCH_PROVIDER_INVALID" } : interpreted;
        } catch (error) { if (!isMissing(error) && !(error instanceof SyntaxError)) return result("failed", { ...pending, state: "failed", reasonCode: "SEARCH_NATIVE_READBACK_FAILED" }); }
        await delay(100);
      }
      return result("failed", { ...pending, state: "failed", reasonCode: "SEARCH_NATIVE_READBACK_TIMEOUT" });
    },
  };
}
