import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionArtifactV2, ExtensionConfig, Profile } from "@multizen/types";
import { ExtensionRuntime, type PreparedExtensionLaunch } from "../src/main/extensions/ExtensionRuntime";

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const firefoxId = "recovery@fixture.invalid";
const chromiumId = "a".repeat(32);
const markerName = "multizen-managed-extensions.json";
let root: string;
let prepared: PreparedExtensionLaunch[];
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "multizen-extension-recovery-")); prepared = []; });
afterEach(async () => { await Promise.allSettled(prepared.map(launch => launch.close())); await rm(root, { recursive: true, force: true }); });

function artifact(bytes: string, family: "firefox" | "chromium" = "firefox"): ExtensionArtifactV2 {
  const digest = sha(bytes);
  return { schemaVersion: 2, artifactId: digest, digest, family, name: "Recovery fixture", version: "1.0.0", manifestVersion: family === "firefox" ? 2 : 3,
    browserExtensionId: family === "firefox" ? firefoxId : chromiumId, identityMode: "preserved", format: family === "firefox" ? "firefox-xpi" : "chromium-directory",
    normalizationVersion: 1, unpackedBytes: Buffer.byteLength(bytes), signature: family === "firefox" ? "unverified" : "not-applicable",
    pinnedInLibrary: false, requirements: { nativeMessaging: false }, source: { kind: "file", importedAt: new Date().toISOString() } };
}
function binding(a: ExtensionArtifactV2, enabled = true): ExtensionConfig {
  return { schemaVersion: 2, artifactId: a.artifactId, bindingId: "binding-" + a.family, family: a.family, browserExtensionId: a.browserExtensionId,
    id: a.browserExtensionId!, name: a.name, version: a.version, enabled, scope: "shared", dir: "", source: "file" };
}
function profile(extensions: ExtensionConfig[], engine: "camoufox" | "cloakbrowser" = "camoufox"): Profile {
  return { id: "test-profile", name: "Recovery", tags: [], fingerprint: {} as Profile["fingerprint"], extensions, engine,
    dataDir: join(root, "profile"), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
}
async function harness(p: Profile, artifacts: ExtensionArtifactV2[]) {
  const paths = new Map<string, string>();
  for (const a of artifacts) {
    const path = join(root, "library", a.artifactId, a.family === "firefox" ? "package.xpi" : "payload");
    await mkdir(a.family === "firefox" ? join(path, "..") : path, { recursive: true });
    if (a.family === "chromium") await writeFile(join(path, "manifest.json"), JSON.stringify({ manifest_version: 3, name: a.name, version: a.version }));
    paths.set(a.artifactId, path);
  }
  let retained = 0, released = 0;
  const library = {
    getArtifact: (id: string) => artifacts.find(a => a.artifactId === id),
    artifactPath: (id: string) => paths.get(id)!,
    verifyArtifact: async (id: string) => { const a = artifacts.find(a => a.artifactId === id)!; if (a.family === "firefox" && sha(await readFile(paths.get(id)!)) !== a.digest) throw Error("EXT_ARTIFACT_CORRUPT"); },
    retainArtifacts: () => { retained++; return () => { released++; }; },
    recordSignature: async () => {},
  };
  const events: Array<{ runSessionId?: string; state: string }> = [];
  const runtime = new ExtensionRuntime({ profileManager: { get: () => p } as never, library, storeRoot: join(root, "store"), getDefaultEngine: () => "cloakbrowser", verificationTimeoutMs: 35,
    onChanged: report => events.push({ runSessionId: report.runSessionId, state: report.state }) });
  const userData = join(p.dataDir, "engines", p.engine!);
  await mkdir(join(userData, "extensions"), { recursive: true });
  return { runtime, library, events, paths, userData, counts: () => ({ retained, released }), async start() { const launch = await runtime.prepare(p, p.engine!, userData); prepared.push(launch); return launch; } };
}
function marker(a?: ExtensionArtifactV2) { return { schemaVersion: 1, entries: a ? { [firefoxId]: { artifactId: a.artifactId, sha256: a.digest } } : {} }; }
async function seedJournal(userData: string, previous: ReturnType<typeof marker>, next: ReturnType<typeof marker>, oldBytes?: string, newBytes?: string, committed = false) {
  const stage = ".multizen-extension-stage-" + randomUUID(), directory = join(userData, stage);
  await mkdir(directory);
  if (oldBytes !== undefined) await writeFile(join(directory, firefoxId + ".old"), oldBytes);
  if (newBytes !== undefined) await writeFile(join(userData, "extensions", firefoxId + ".xpi"), newBytes);
  if (committed || Object.keys(previous.entries).length) await writeFile(join(userData, markerName), JSON.stringify(committed ? next : previous));
  await writeFile(join(userData, "multizen-extension-journal.json"), JSON.stringify({ schemaVersion: 1, stage, previous, next, operations: [{ id: firefoxId,
    ...(oldBytes !== undefined ? { previousHash: sha(oldBytes) } : {}), ...(newBytes !== undefined ? { nextHash: sha(newBytes) } : {}) }] }));
  return directory;
}
async function endpoint(launch: PreparedExtensionLaunch): Promise<string> {
  const script = await readFile(join(launch.observerDirectory!, "observer.js"), "utf8");
  const match = /const endpoint=("[^"]+")/.exec(script); expect(match).not.toBeNull(); return JSON.parse(match![1]!);
}
async function inventory(url: string, rows: unknown[]) { return fetch(url, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify(rows) }); }

describe("extension runtime durable deployment and evidence boundary", () => {
  it("rolls back replacement before marker commit to the previous program", async () => {
    const a = artifact("program-A"), b = artifact("program-B"), p = profile([binding(a)]), h = await harness(p, [a, b]);
    await writeFile(h.paths.get(a.artifactId)!, "program-A"); await writeFile(h.paths.get(b.artifactId)!, "program-B");
    const stage = await seedJournal(h.userData, marker(a), marker(b), "program-A", "program-B");
    await h.start(); expect(await readFile(join(h.userData, "extensions", firefoxId + ".xpi"), "utf8")).toBe("program-A");
    expect(existsSync(stage)).toBe(false); expect(existsSync(join(h.userData, "multizen-extension-journal.json"))).toBe(false);
  });
  it("completes a committed marker without replacing the committed program", async () => {
    const a = artifact("program-A"), b = artifact("program-B"), h = await harness(profile([binding(b)]), [a, b]);
    await writeFile(h.paths.get(a.artifactId)!, "program-A"); await writeFile(h.paths.get(b.artifactId)!, "program-B");
    const stage = await seedJournal(h.userData, marker(a), marker(b), "program-A", "program-B", true);
    await h.start(); expect(await readFile(join(h.userData, "extensions", firefoxId + ".xpi"), "utf8")).toBe("program-B"); expect(existsSync(stage)).toBe(false);
  });
  it("restores a removed program when the removal marker was not committed", async () => {
    const a = artifact("program-A"), h = await harness(profile([binding(a)]), [a]); await writeFile(h.paths.get(a.artifactId)!, "program-A");
    await seedJournal(h.userData, marker(a), marker(), "program-A"); await h.start();
    expect(await readFile(join(h.userData, "extensions", firefoxId + ".xpi"), "utf8")).toBe("program-A");
  });
  it("recovers an interrupted first install even if the binding was removed before relaunch", async () => {
    const a = artifact("program-A"), h = await harness(profile([]), [a]); await writeFile(h.paths.get(a.artifactId)!, "program-A");
    await seedJournal(h.userData, marker(), marker(a), undefined, "program-A"); await h.start();
    expect(existsSync(join(h.userData, "extensions", firefoxId + ".xpi"))).toBe(false);
    expect(existsSync(join(h.userData, "multizen-extension-journal.json"))).toBe(false);
  });
  it("refuses to overwrite a same-ID native install without an ownership marker", async () => {
    const a = artifact("program-A"), h = await harness(profile([binding(a)]), [a]); await writeFile(h.paths.get(a.artifactId)!, "program-A");
    const path = join(h.userData, "extensions", firefoxId + ".xpi"); await writeFile(path, "native-owned");
    await expect(h.start()).rejects.toThrow("EXT_NATIVE_INSTALL_CONFLICT"); expect(await readFile(path, "utf8")).toBe("native-owned"); expect(h.counts()).toEqual({ retained: 1, released: 1 });
  });
  it("refuses tampered owned files and leaves both target and backup unchanged", async () => {
    const a = artifact("program-A"), b = artifact("program-B"), h = await harness(profile([binding(a)]), [a, b]);
    await writeFile(h.paths.get(a.artifactId)!, "program-A"); await writeFile(h.paths.get(b.artifactId)!, "program-B");
    const stage = await seedJournal(h.userData, marker(a), marker(b), "program-A", "program-B"); const path = join(h.userData, "extensions", firefoxId + ".xpi"); await writeFile(path, "external-change");
    await expect(h.start()).rejects.toThrow("EXT_NATIVE_INSTALL_CONFLICT"); expect(await readFile(path, "utf8")).toBe("external-change"); expect(await readFile(join(stage, firefoxId + ".old"), "utf8")).toBe("program-A");
  });
  it("releases a runtime lease only once and admits a fresh launch after close", async () => {
    const a = artifact("chrome", "chromium"), h = await harness(profile([binding(a)], "cloakbrowser"), [a]); const first = await h.start();
    await Promise.all([first.close(), first.close(), h.runtime.closeProfile("test-profile")]); expect(h.counts()).toEqual({ retained: 1, released: 1 });
    const second = await h.start(); expect(second.runSessionId).not.toBe(first.runSessionId); await second.close(); expect(h.counts()).toEqual({ retained: 2, released: 2 });
  });
  it("does not mark a retained disabled cross-family binding as failed", async () => {
    const a = artifact("chrome", "chromium"), h = await harness(profile([binding(a, false)], "camoufox"), [a]); const launch = await h.start();
    expect((await inventory(await endpoint(launch), [])).status).toBe(204); const report = await launch.finish("152.0.4"); expect(report.state).toBe("disabled"); expect(report.items[0]!.state).toBe("disabled");
  });
  it("rejects an old launch token at the current server and accepts only current evidence", async () => {
    const a = artifact("chrome", "chromium"), h = await harness(profile([binding(a)], "cloakbrowser"), [a]); const first = await h.start(), old = new URL(await endpoint(first)); await first.close();
    const next = await h.start(), fresh = new URL(await endpoint(next)); const stale = new URL(old.pathname, fresh.origin).href;
    expect((await inventory(stale, [{ id: chromiumId, name: a.name, version: a.version, enabled: true }])).status).toBe(404);
    const unknown = await next.finish("146"); expect(unknown.state).toBe("unverified");
    expect((await inventory(fresh.href, [{ id: chromiumId, name: a.name, version: a.version, enabled: true }])).status).toBe(204);
    expect((await next.finish("146")).items[0]!.state).toBe("loaded");
  });
  it("does not claim a requested disable is effective without a fresh inventory", async () => {
    const a = artifact("chrome", "chromium"), h = await harness(profile([binding(a, false)], "cloakbrowser"), [a]); const launch = await h.start();
    const report = await launch.finish("146"); expect(report.state).toBe("unverified"); expect(report.items[0]!.state).toBe("unverified");
  });
  it("rejects malformed inventory without converting it into a successful empty inventory", async () => {
    const a = artifact("chrome", "chromium"), h = await harness(profile([binding(a)], "cloakbrowser"), [a]); const launch = await h.start();
    expect((await inventory(await endpoint(launch), [{ id: chromiumId, enabled: true }])).status).toBe(400);
    expect((await launch.finish("146")).state).toBe("unverified");
  });
  it("does not publish a late signature verification from a closed run over a new run", async () => {
    const a = artifact("program-A"), p = profile([binding(a)]), h = await harness(p, [a]);
    await writeFile(h.paths.get(a.artifactId)!, "program-A");
    await writeFile(join(h.userData, "extensions.json"), JSON.stringify({ addons: [{ id: firefoxId, version: "1.0.0", signedState: 2 }] }));
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(done => { enter = done; }), gate = new Promise<void>(done => { release = done; });
    h.library.recordSignature = async () => { enter(); await gate; };
    const first = await h.start();
    await inventory(await endpoint(first), [{ id: firefoxId, name: a.name, version: a.version, enabled: true }]);
    const oldFinish = first.finish("152"); await entered; await first.close();
    p.extensions = [binding(a, false)];
    const second = await h.start(); await inventory(await endpoint(second), []); expect((await second.finish("152")).state).toBe("disabled");
    release(); await oldFinish; await new Promise(done => setTimeout(done, 20));
    expect(h.events.at(-1)?.runSessionId).toBe(second.runSessionId);
    expect(h.events.at(-1)?.state).toBe("disabled");
  });
});
