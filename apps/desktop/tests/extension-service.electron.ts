import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import fs, { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cp, mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import AdmZip from "adm-zip";
import { ProfileManager } from "@multizen/profile-manager";
import type { ExtensionApplyInput, ExtensionArtifactV2, ExtensionJob } from "@multizen/types";
import { ExtensionsService } from "../src/main/extensions/ExtensionsService";
import { ExtensionArtifactStore } from "../src/main/extensions/ExtensionArtifactStore";
import {
  extractExtensionZip,
  fileDigest,
  fileBudget,
  writeExtensionZip,
} from "../src/main/extensions/ExtensionFiles";
import { computeExtensionId } from "../src/main/extensions/crxPipeline";
import { assertExtensionProfileStopped } from "../src/main/extensions/ExtensionProfileGuard";
import { chromium } from "playwright-core";

// The crash fixture runs the exact frozen production service in another host
// process. It exits only after a real temporary-file write, before the ZIP or
// SQLite job can finish. The recovery fixture is a third, fresh process.
async function runExportFaultChild(mode: string): Promise<void> {
  const directory = process.env.MULTIZEN_EXTENSION_FAULT_ROOT!;
  const manager = new ProfileManager({
    dbPath: join(directory, "profiles.sqlite"),
    profilesRoot: join(directory, "profiles"),
  });
  const library = new ExtensionsService({
    profileManager: manager,
    extensionStoreRoot: join(directory, "store"),
    engineVersion: () => "146",
  });
  const destination = join(directory, "existing.zip");
  if (mode === "recover") {
    try {
      await library.initialize();
      const jobs = library.listJobs().filter((job) => job.kind === "export");
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0]!.state, "failed");
      assert.equal(jobs[0]!.items[0]!.reasonCode, "EXT_JOB_INTERRUPTED");
      assert.equal(await readFile(destination, "utf8"), "original destination");
      assert.deepEqual(
        (await readdir(directory)).filter((name) => name.endsWith(".partial")),
        [],
      );
      assert.equal(
        manager.extensionLibrary.listLeases().filter((lease) => lease.kind === "job").length,
        0,
      );
      await writeFile(
        join(directory, "recovery.json"),
        JSON.stringify(
          { pid: process.pid, jobs, originalPreserved: true, temporaryOutputs: [], jobLeases: 0 },
          null,
          2,
        ),
      );
    } finally {
      manager.close();
    }
    return;
  }
  await library.initialize();
  const [artifact] = await library.importFolder(process.env.MULTIZEN_EXTENSION_FAULT_SOURCE!, {
    family: "chromium",
  });
  const original = fs.createWriteStream;
  fs.createWriteStream = ((path: fs.PathLike, options: any) => {
    const stream = original(path, options);
    if (String(path).endsWith(".partial")) {
      for (const method of ["_write", "_writev"] as const) {
        const write = (stream as any)[method];
        if (!write) continue;
        (stream as any)[method] = function (...args: any[]) {
          const callback = args.pop();
          write.call(this, ...args, (error: Error | null) => {
            if (!error && fs.statSync(path).size > 0) {
              fs.writeFileSync(
                join(directory, "crash.json"),
                JSON.stringify({
                  pid: process.pid,
                  temporary: String(path),
                  bytes: fs.statSync(path).size,
                }),
              );
              process.exit(86);
            }
            callback(error);
          });
        };
      }
    }
    return stream;
  }) as typeof fs.createWriteStream;
  syncBuiltinESMExports();
  library.exportItems(
    { operationId: "crash-during-export", artifactIds: [artifact!.artifactId], format: "zip" },
    destination,
  );
  await library.drain();
  throw new Error("Expected the child to exit during the actual write");
}
if (process.env.MULTIZEN_EXTENSION_FAULT_CHILD) {
  await runExportFaultChild(process.env.MULTIZEN_EXTENSION_FAULT_CHILD);
  process.exit(0);
}

const root = process.env.MULTIZEN_EXTENSION_TEST_ROOT!;
await mkdir(root, { recursive: true });
const report: any = {
  startedAt: new Date().toISOString(),
  checks: [],
  failures: [],
  runtime: {
    node: process.versions.node,
    electron: process.versions.electron,
    abi: process.versions.modules,
  },
};
const reportPath = join(root, "report.json");
const save = () => writeFile(reportPath, JSON.stringify(report, null, 2));
const pm = new ProfileManager({
  dbPath: join(root, "profiles.sqlite"),
  profilesRoot: join(root, "profiles"),
});
const running = new Set<string>(),
  busy = new Set<string>();
const storeRoot = join(root, "store");
const service = new ExtensionsService({
  profileManager: pm,
  extensionStoreRoot: storeRoot,
  engineVersion: () => "146.0.7680.177",
  getEngineVersion: (e) => (e === "camoufox" ? "152.0.4" : "146.0.7680.177"),
  isRunning: (id) => running.has(id),
  isBusy: (id) => busy.has(id),
  reserveStoppedProfile: (id) => {
    if (running.has(id) || busy.has(id)) throw Error("reserved running");
    busy.add(id);
    return () => busy.delete(id);
  },
});
const fixtures = join(root, "fixtures");
await mkdir(fixtures);
const key = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "der" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
}).publicKey.toString("base64");
const chromeId = computeExtensionId({ key });
async function chrome(
  name: string,
  keyValue: string | undefined = key,
  version = "1.0.0",
  content = "base",
) {
  const path = join(fixtures, name);
  await mkdir(path);
  await writeFile(
    join(path, "manifest.json"),
    JSON.stringify({
      manifest_version: 3,
      name: "Test Extension",
      version,
      ...(keyValue ? { key: keyValue } : {}),
      permissions: ["storage"],
    }),
  );
  await writeFile(join(path, "program.js"), `console.log(${JSON.stringify(content)})`);
  return path;
}
async function xpi(name: string, id = "fixture@tests.invalid") {
  const path = join(fixtures, name + ".xpi"),
    zip = new AdmZip();
  zip.addFile(
    "manifest.json",
    Buffer.from(
      JSON.stringify({
        manifest_version: 2,
        name: "Firefox Fixture",
        version: "1.0.0",
        browser_specific_settings: { gecko: { id, strict_min_version: "120.0" } },
        permissions: ["storage"],
      }),
    ),
  );
  zip.addFile(
    "META-INF/mozilla.rsa",
    Buffer.from("synthetic signature marker; native verification deliberately required"),
  );
  zip.addFile("background.js", Buffer.from("console.log('fixture')"));
  await writeFile(path, zip.toBuffer());
  return path;
}
async function completed(job: ExtensionJob) {
  await service.drain();
  const result = service.jobStatus(job.jobId)!;
  assert.ok(["completed", "failed", "cancelled"].includes(result.state));
  return result;
}
async function test(name: string, work: () => Promise<unknown>) {
  console.log("START " + name);
  try {
    const result = await work();
    report.checks.push({ name, result: result ?? true });
    console.log("PASS " + name);
  } catch (error) {
    report.failures.push({ name, error: String((error as Error).stack ?? error) });
    console.error("FAIL " + name, String(error));
  }
  await save();
}
let first: ExtensionArtifactV2, second: ExtensionArtifactV2, firefox: ExtensionArtifactV2;
try {
  await service.initialize();
  await test("external browser process is recognized by exact isolated data directory", async () => {
    const executable =
      process.env.MULTIZEN_EXTENSION_CHROME ??
      "E:/juiceProgram/指纹浏览器/scripts/search-engine-p0/.runtime/ui-20261203T000053138Z-b09bd3a5/user-data/chromium/cloakbrowser/146.0.7680.177.5/chrome.exe";
    assert.ok(existsSync(executable));
    const profile = join(root, "external browser 中文");
    const context = await chromium.launchPersistentContext(profile, {
      executablePath: executable,
      headless: true,
      args: ["--no-first-run", "--disable-background-networking"],
      timeout: 25000,
    });
    try {
      await assert.rejects(assertExtensionProfileStopped(profile), /EXT_SOURCE_BUSY/);
      await assertExtensionProfileStopped(join(root, "external-browser-other"));
    } finally {
      await context.close();
    }
    await assertExtensionProfileStopped(profile);
  });
  await test("keyed immutable import and raw package dedup", async () => {
    [first] = await service.importFolder(await chrome("keyed"), { family: "chromium" });
    assert.equal(first!.browserExtensionId, chromeId);
    assert.equal(first!.identityMode, "preserved");
    assert.equal(first!.pinnedInLibrary, true);
    assert.equal((await service.libraryList()).length, 1);
    const zip = join(root, "keyed.zip");
    let job = service.exportItems(
      { operationId: randomUUID(), artifactIds: [first!.artifactId], format: "zip" },
      zip,
    );
    assert.equal((await completed(job)).state, "completed");
    const [roundtrip] = await service.importFile(zip, { family: "chromium" });
    assert.equal(roundtrip!.artifactId, first!.artifactId);
    return { artifact: first!.artifactId, browserId: chromeId };
  });
  await test("keyless import requires explicit new identity and preserves it on export", async () => {
    const path = await chrome("keyless", undefined); // Explicitly remove key because default parameters supply it.
    const manifest = JSON.parse(await readFile(join(path, "manifest.json"), "utf8"));
    delete manifest.key;
    await writeFile(join(path, "manifest.json"), JSON.stringify(manifest));
    await assert.rejects(
      service.importFolder(path, { family: "chromium" }),
      /EXT_ID_UNPRESERVABLE/,
    );
    const [artifact] = await service.importFolder(path, {
      family: "chromium",
      allowNewIdentity: true,
    });
    assert.equal(artifact!.identityMode, "new-identity");
    const zip = join(root, "new-identity.zip");
    assert.equal(
      (
        await completed(
          service.exportItems(
            { operationId: randomUUID(), artifactIds: [artifact!.artifactId], format: "zip" },
            zip,
          ),
        )
      ).state,
      "completed",
    );
    const [again] = await service.importFile(zip, { family: "chromium" });
    assert.equal(again!.artifactId, artifact!.artifactId);
    assert.equal(again!.browserExtensionId, artifact!.browserExtensionId);
    return artifact!.browserExtensionId;
  });
  await test("Chromium native metadata key preserves identity and a mismatched registered ID is rejected", async () => {
    const directory = await chrome("metadata-key-only", undefined, "5.0.0");
    const store = new ExtensionArtifactStore(storeRoot);
    const recovered = await store.prepare(directory, {
      family: "chromium",
      publicKey: key,
      expectedBrowserId: chromeId,
    });
    try {
      assert.equal(recovered.artifacts[0]!.artifact.browserExtensionId, chromeId);
      assert.equal(recovered.artifacts[0]!.artifact.identityMode, "preserved");
    } finally {
      await recovered.cleanup();
    }
    const mismatched = chromeId === "a".repeat(32) ? "b".repeat(32) : "a".repeat(32);
    await assert.rejects(
      store.prepare(directory, {
        family: "chromium",
        publicKey: key,
        expectedBrowserId: mismatched,
      }),
      /EXT_ID_MISMATCH/,
    );
    return {
      metadataRecoveredId: chromeId,
      mismatchedRegistrationRejected: true,
      evidence: "synthetic native metadata public key through the production artifact parser",
    };
  });
  await test("Firefox UUID identity remains package metadata and native messaging remains an explicit dependency", async () => {
    const id = "{0b4c8a73-42ca-41be-9603-32fc3ef7a10d}",
      zip = new AdmZip();
    zip.addFile(
      "manifest.json",
      Buffer.from(
        JSON.stringify({
          manifest_version: 2,
          name: "UUID native host fixture",
          version: "1.0.0",
          permissions: ["nativeMessaging"],
          browser_specific_settings: { gecko: { id } },
        }),
      ),
    );
    const path = join(fixtures, "uuid-native-host.xpi");
    await writeFile(path, zip.toBuffer());
    await assert.rejects(
      service.importFile(path, { family: "firefox" }),
      /EXT_SIGNATURE_UNVERIFIED/,
    );
    zip.addFile(
      "META-INF/mozilla.rsa",
      Buffer.from("synthetic signature marker; no native signature claim"),
    );
    await writeFile(path, zip.toBuffer());
    const [artifact] = await service.importFile(path, { family: "firefox" });
    assert.equal(artifact!.browserExtensionId, id);
    assert.equal(artifact!.signature, "unverified");
    assert.equal(artifact!.requirements.nativeMessaging, true);
    assert.ok(
      service
        .artifactPath(artifact!.artifactId)
        .endsWith(join(artifact!.artifactId, "package.xpi")),
    );
    return {
      id,
      storageDirectory: artifact!.artifactId,
      signature: "unverified",
      nativeMessaging: true,
      scope:
        "unsigned package rejected; UUID parser/store exercised using a synthetic signature marker only, never claimed valid or installable",
    };
  });
  await test("same browser ID and version with different content remain separate", async () => {
    [second] = await service.importFolder(await chrome("changed", key, "1.0.0", "changed"), {
      family: "chromium",
    });
    assert.equal(second!.browserExtensionId, first!.browserExtensionId);
    assert.notEqual(second!.artifactId, first!.artifactId);
  });
  await test("multiple variants of the same browser identity cannot be reported as a successful set", async () => {
    const target = pm.create({ name: "Variants", engine: "cloakbrowser" });
    const preview = await service.previewApply(
      [first!.artifactId, second!.artifactId],
      [target.id],
    );
    assert.ok(
      preview.rows.every(
        (row) =>
          row.reasonCode === "EXT_MULTIPLE_VERSIONS_SELECTED" &&
          row.allowedActions?.length === 1 &&
          row.allowedActions[0] === "skip",
      ),
    );
    assert.throws(
      () =>
        service.apply({
          operationId: randomUUID(),
          previewId: preview.previewId,
          decisions: preview.rows.map((row) => ({
            profileId: row.profileId,
            artifactId: row.artifactId,
            action: "add",
          })),
        }),
      /EXT_APPLY_DECISION_INVALID/,
    );
    assert.equal(pm.get(target.id)!.extensions!.length, 0);
  });
  await test("XPI remains byte identical and unverified until native evidence", async () => {
    const path = await xpi("fixture");
    [firefox] = await service.importFile(path, { family: "firefox" });
    assert.equal(firefox!.signature, "unverified");
    assert.equal(
      await fileDigest(path),
      await fileDigest(service.artifactPath(firefox!.artifactId)),
    );
    const exported = join(root, "exported.xpi");
    assert.equal(
      (
        await completed(
          service.exportItems(
            { operationId: randomUUID(), artifactIds: [firefox!.artifactId], format: "xpi" },
            exported,
          ),
        )
      ).state,
      "completed",
    );
    assert.equal(await fileDigest(path), await fileDigest(exported));
  });
  await test("mixed bundle roundtrip validates content and metadata atomically", async () => {
    const path = join(root, "both.mzext");
    assert.equal(
      (
        await completed(
          service.exportItems(
            {
              operationId: randomUUID(),
              artifactIds: [first!.artifactId, firefox!.artifactId],
              format: "mzext",
            },
            path,
          ),
        )
      ).state,
      "completed",
    );
    const items = await service.importFile(path);
    assert.deepEqual(
      new Set(items.map((i) => i.artifactId)),
      new Set([first!.artifactId, firefox!.artifactId]),
    );
    const zip = new AdmZip(path),
      manifest = JSON.parse(zip.readAsText("manifest.json"));
    manifest.artifacts[0].version = "999.0";
    zip.updateFile("manifest.json", Buffer.from(JSON.stringify(manifest)));
    const corrupt = join(root, "bad.mzext");
    await writeFile(corrupt, zip.toBuffer());
    const before = (await service.libraryList()).length;
    await assert.rejects(service.importFile(corrupt), /EXT_BUNDLE_INVALID/);
    assert.equal((await service.libraryList()).length, before);
  });
  await test("archive validator rejects metadata forged around valid payload", async () => {
    const directory = join(storeRoot, "v2", first!.artifactId);
    await service.validateArtifactDirectory(first!, directory);
    await assert.rejects(
      service.validateArtifactDirectory({ ...first!, version: "8.0" }, directory),
      /EXT_ARTIFACT_INVALID/,
    );
  });
  await test("export mismatch cannot replace an existing destination", async () => {
    const source = join(fixtures, "changed-during-export.txt"),
      destination = join(root, "existing.zip");
    await writeFile(source, "unexpected bytes");
    await writeFile(destination, "previous output");
    await assert.rejects(
      writeExtensionZip(destination, [
        { source, path: "file.txt", expectedSha256: "0".repeat(64) },
      ]),
      /EXT_SOURCE_CHANGED/,
    );
    assert.equal(await readFile(destination, "utf8"), "previous output");
  });
  await test("ENOSPC during actual export write preserves destination and cleans temporary output", async () => {
    const directory = join(root, "disk-full-injection");
    await mkdir(directory);
    const destination = join(directory, "existing.zip");
    await writeFile(destination, "previous output");
    const original = fs.createWriteStream;
    let injected = 0;
    fs.createWriteStream = ((path: fs.PathLike, options: any) => {
      const stream = original(path, options);
      if (String(path).startsWith(directory) && String(path).endsWith(".partial")) {
        const write = (stream as any)._write;
        (stream as any)._write = function (
          chunk: Buffer,
          encoding: string,
          callback: (error?: Error) => void,
        ) {
          write.call(this, chunk, encoding, (error: Error | undefined) => {
            injected++;
            callback(
              error ??
                Object.assign(new Error("injected disk full after real partial write"), {
                  code: "ENOSPC",
                }),
            );
          });
        };
      }
      return stream;
    }) as typeof fs.createWriteStream;
    syncBuiltinESMExports();
    let job: ExtensionJob;
    try {
      job = service.exportItems(
        { operationId: "disk-full-export", artifactIds: [first!.artifactId], format: "zip" },
        destination,
      );
      await service.drain();
    } finally {
      fs.createWriteStream = original;
      syncBuiltinESMExports();
    }
    assert.ok(injected > 0, "the write failure must actually be injected");
    const result = service.jobStatus(job!.jobId)!;
    assert.equal(result.state, "failed");
    assert.equal(result.reasonCode, "EXT_DISK_FULL");
    assert.equal(await readFile(destination, "utf8"), "previous output");
    assert.deepEqual(
      (await readdir(directory)).filter((name) => name.endsWith(".partial")),
      [],
    );
    return {
      injected,
      evidence: "injected ENOSPC after a real write; no physical disk was filled",
      job: result,
    };
  });
  await test("host exit during a real export write is cleaned by a fresh process", async () => {
    const directory = join(root, "export-process-exit");
    await mkdir(directory);
    await writeFile(join(directory, "existing.zip"), "original destination");
    const fixture = await chrome("crash-export-source");
    async function run(mode: string) {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          MULTIZEN_EXTENSION_FAULT_CHILD: mode,
          MULTIZEN_EXTENSION_FAULT_ROOT: directory,
          MULTIZEN_EXTENSION_FAULT_SOURCE: fixture,
        },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let log = "";
      child.stdout.on("data", (chunk) => {
        log += chunk;
      });
      child.stderr.on("data", (chunk) => {
        log += chunk;
      });
      const timer = setTimeout(() => child.kill(), 30000);
      try {
        return {
          code: await new Promise<number | null>((done, fail) => {
            child.once("exit", done);
            child.once("error", fail);
          }),
          log,
        };
      } finally {
        clearTimeout(timer);
      }
    }
    const crash = await run("write-exit");
    assert.equal(crash.code, 86, crash.log);
    const crashEvidence = JSON.parse(await readFile(join(directory, "crash.json"), "utf8"));
    assert.ok(crashEvidence.bytes > 0);
    assert.ok(existsSync(crashEvidence.temporary));
    assert.equal(await readFile(join(directory, "existing.zip"), "utf8"), "original destination");
    const recovered = await run("recover");
    assert.equal(recovered.code, 0, recovered.log);
    const recovery = JSON.parse(await readFile(join(directory, "recovery.json"), "utf8"));
    assert.notEqual(recovery.pid, crashEvidence.pid);
    return { crash: crashEvidence, recovery };
  });
  await test("cancelled import and completed temporary export never publish final artifacts", async () => {
    const path = await chrome("cancel-import", key, "88.0.0"),
      before = (await service.libraryList()).length;
    let importing!: ExtensionsService;
    importing = new ExtensionsService({
      profileManager: pm,
      extensionStoreRoot: storeRoot,
      engineVersion: () => "146",
      onJobChanged: (job) => {
        if (job.kind === "import" && job.state === "running" && !job.cancelRequested)
          importing.cancelJob(job.jobId);
      },
    });
    const imported = await importing.importFolder(path, { family: "chromium" });
    assert.deepEqual(imported, []);
    assert.equal((await service.libraryList()).length, before);
    assert.equal(importing.listJobs()[0]!.state, "cancelled");
    const destination = join(root, "cancelled-export.zip");
    await writeFile(destination, "keep original");
    await assert.rejects(
      new ExtensionArtifactStore(storeRoot).export([first!], destination, "zip", () => false),
      /EXT_JOB_CANCELLED/,
    );
    assert.equal(await readFile(destination, "utf8"), "keep original");
  });
  await test("ZIP case collisions, compressed bomb and linked sources are rejected", async () => {
    const collision = new AdmZip();
    collision.addFile("A.js", Buffer.from("one"));
    collision.addFile("a.js", Buffer.from("two"));
    const path = join(fixtures, "collision.zip");
    await writeFile(path, collision.toBuffer());
    await assert.rejects(
      extractExtensionZip(path, join(root, "collision-stage")),
      /EXT_ARCHIVE_UNSAFE/,
    );
    const bomb = new AdmZip();
    bomb.addFile("zeroes", Buffer.alloc(2 * 1024 * 1024));
    const bombPath = join(fixtures, "bomb.zip");
    await writeFile(bombPath, bomb.toBuffer());
    await assert.rejects(
      extractExtensionZip(bombPath, join(root, "bomb-stage")),
      /EXT_LIMIT_EXCEEDED/,
    );
    const outside = join(root, "outside");
    await mkdir(outside);
    const linked = join(root, "linked");
    await symlink(outside, linked, "junction");
    await assert.rejects(
      service.importFolder(linked, { family: "chromium" }),
      /EXT_ARCHIVE_UNSAFE/,
    );
  });
  const a = pm.create({ name: "A", engine: "cloakbrowser" }),
    b = pm.create({ name: "B", engine: "cloakbrowser" }),
    ff = pm.create({ name: "Firefox", engine: "camoufox" });
  await test("preview family checks, atomic apply, idempotence and persisted jobs", async () => {
    const preview = await service.previewApply([first!.artifactId], [a.id, b.id, ff.id]);
    assert.equal(preview.rows.find((r) => r.profileId === ff.id)!.status, "incompatible");
    running.add(b.id);
    const input: ExtensionApplyInput = {
      operationId: randomUUID(),
      previewId: preview.previewId,
      decisions: preview.rows.map((r) => ({
        profileId: r.profileId,
        artifactId: r.artifactId,
        action: r.status === "ready" ? "add" : "skip",
      })),
    };
    const job = service.apply(input);
    assert.equal(service.apply(input).jobId, job.jobId);
    const result = await completed(job);
    assert.equal(result.state, "completed");
    assert.equal(result.items.find((i) => i.profileId === b.id)!.state, "pending-restart");
    assert.equal(pm.get(a.id)!.extensions!.length, 1);
    assert.equal(pm.get(ff.id)!.extensions!.length, 0);
    assert.throws(() => service.apply({ ...input, decisions: [] }), /EXT_OPERATION_CONFLICT/);
    assert.ok(service.listJobs({ profileId: a.id }).some((j) => j.jobId === job.jobId));
    running.delete(b.id);
  });
  await test("same version content conflict requires explicit replacement", async () => {
    const p = await service.previewApply([second!.artifactId], [a.id]);
    assert.equal(p.rows[0]!.status, "conflict");
    assert.equal(p.rows[0]!.reasonCode, "EXT_CONTENT_CONFLICT");
    assert.throws(
      () =>
        service.apply({
          operationId: randomUUID(),
          previewId: p.previewId,
          decisions: [{ profileId: a.id, artifactId: second!.artifactId, action: "add" }],
        }),
      /EXT_APPLY_DECISION_INVALID/,
    );
    const result = await completed(
      service.apply({
        operationId: randomUUID(),
        previewId: p.previewId,
        decisions: [{ profileId: a.id, artifactId: second!.artifactId, action: "replace" }],
      }),
    );
    assert.equal(result.state, "completed");
    assert.equal(pm.get(a.id)!.extensions![0]!.artifactId, second!.artifactId);
  });
  await test("CAS rejects concurrent environment edits without losing new configuration", async () => {
    const preview = await service.previewApply([first!.artifactId], [a.id]);
    service.setEnabled(a.id, pm.get(a.id)!.extensions![0]!.bindingId!, false);
    const result = await completed(
      service.apply({
        operationId: randomUUID(),
        previewId: preview.previewId,
        decisions: [{ profileId: a.id, artifactId: first!.artifactId, action: "replace" }],
      }),
    );
    assert.equal(result.state, "failed");
    assert.equal(pm.get(a.id)!.extensions![0]!.enabled, false);
    assert.equal(pm.get(a.id)!.extensions![0]!.artifactId, second!.artifactId);
  });
  await test("cancelling queued work commits nothing", async () => {
    const target = pm.create({ name: "Cancel", engine: "cloakbrowser" }),
      preview = await service.previewApply([first!.artifactId], [target.id]);
    const job = service.apply({
      operationId: randomUUID(),
      previewId: preview.previewId,
      decisions: [{ profileId: target.id, artifactId: first!.artifactId, action: "add" }],
    });
    service.cancelJob(job.jobId);
    assert.equal((await completed(job)).state, "cancelled");
    assert.equal(pm.get(target.id)!.extensions!.length, 0);
  });
  await test("native registration source uses exact path, does not pick largest stale version", async () => {
    const target = pm.create({ name: "Native", engine: "cloakbrowser" });
    const current = await chrome("native-current", key, "1.0.0");
    const prefsDir = join(target.dataDir, "engines", "cloakbrowser", "Default");
    await mkdir(prefsDir, { recursive: true });
    await writeFile(
      join(prefsDir, "Secure Preferences"),
      JSON.stringify({
        extensions: {
          settings: {
            [chromeId]: {
              path: current,
              state: 1,
              location: 4,
              manifest: { name: "Test Extension", version: "1.0.0", key },
            },
          },
        },
      }),
    );
    const stale = join(prefsDir, "Extensions", chromeId, "999.0.0_0");
    await mkdir(stale, { recursive: true });
    await writeFile(
      join(stale, "manifest.json"),
      JSON.stringify({ manifest_version: 3, name: "Stale", version: "999.0.0", key }),
    );
    const scan = await service.scanInstalled(target.id);
    const item = scan.items.find((i) => i.browserExtensionId === chromeId)!;
    assert.equal(item.version, "1.0.0");
    const preview = await service.previewApply([first!.artifactId], [target.id]);
    assert.equal(preview.rows[0]!.status, "native-conflict");
    running.add(target.id);
    assert.equal(
      (
        await completed(
          service.extract({
            operationId: randomUUID(),
            scanId: scan.scanId,
            itemIds: [item.itemId],
          }),
        )
      ).items[0]!.reasonCode,
      "EXT_SOURCE_BUSY",
    );
    running.delete(target.id);
    const scan2 = await service.scanInstalled(target.id);
    await writeFile(join(current, "program.js"), "changed after scan");
    const result = await completed(
      service.extract({
        operationId: randomUUID(),
        scanId: scan2.scanId,
        itemIds: [scan2.items[0]!.itemId],
      }),
    );
    assert.equal(result.items[0]!.reasonCode, "EXT_SOURCE_CHANGED");
  });
  await test("shared immutable extraction remains safe while source runs", async () => {
    const scan = await service.scanInstalled(b.id);
    running.add(b.id);
    const item = scan.items.find((i) => i.artifactId === first!.artifactId)!;
    assert.equal(item.requiresStoppedProfile, false);
    const result = await completed(
      service.extract({ operationId: randomUUID(), scanId: scan.scanId, itemIds: [item.itemId] }),
    );
    assert.equal(result.state, "completed");
    running.delete(b.id);
  });
  await test("post-copy source change fails before library publication", async () => {
    const target = pm.create({ name: "Source race", engine: "cloakbrowser" }),
      current = await chrome("race-source", key, "18.0.0");
    const prefsDir = join(target.dataDir, "engines", "cloakbrowser", "Default");
    await mkdir(prefsDir, { recursive: true });
    await writeFile(
      join(prefsDir, "Secure Preferences"),
      JSON.stringify({
        extensions: {
          settings: {
            [chromeId]: {
              path: current,
              state: 1,
              location: 4,
              manifest: { name: "Test Extension", version: "18.0.0", key },
            },
          },
        },
      }),
    );
    const scan = await service.scanInstalled(target.id),
      before = (await service.libraryList()).length,
      scanner = (service as any).scanner,
      original = scanner.verifySource.bind(scanner);
    let calls = 0;
    scanner.verifySource = async (item: any) => {
      await original(item);
      if (++calls === 2)
        throw Object.assign(Error("EXT_SOURCE_CHANGED"), { errorCode: "EXT_SOURCE_CHANGED" });
    };
    try {
      const result = await completed(
        service.extract({
          operationId: randomUUID(),
          scanId: scan.scanId,
          itemIds: [scan.items[0]!.itemId],
        }),
      );
      assert.equal(result.state, "failed");
      assert.equal(result.items[0]!.reasonCode, "EXT_SOURCE_CHANGED");
      assert.equal((await service.libraryList()).length, before);
    } finally {
      scanner.verifySource = original;
    }
  });
  await test("runtime and draft leases retain unpinned artifacts until release", async () => {
    const [artifact] = await service.importFolder(await chrome("gc", key, "7.0.0"), {
      family: "chromium",
    });
    service.unpinLibraryEntry(artifact!.artifactId);
    const runtime = service.retainArtifacts([artifact!.artifactId], "test-session", "runtime");
    const draft = await service.prepareBindings([artifact!.artifactId]);
    await service.collectGarbage(0);
    assert.ok(service.getArtifact(artifact!.artifactId));
    runtime();
    await service.collectGarbage(0);
    assert.ok(service.getArtifact(artifact!.artifactId));
    const renewed = await service.renewDraft(draft.leaseId);
    assert.equal(renewed.leaseId, draft.leaseId);
    service.releaseDraft(draft.leaseId);
    await service.collectGarbage(0);
    assert.equal(service.getArtifact(artifact!.artifactId), null);
    assert.equal(existsSync(join(storeRoot, "v2", artifact!.artifactId)), false);
  });
  await test("metadata failure leaves recoverable orphan, never a bound half-install", async () => {
    const before = (await readdir(join(storeRoot, "v2"))).length;
    const original = pm.extensionLibrary.upsertMany.bind(pm.extensionLibrary);
    pm.extensionLibrary.upsertMany = () => {
      throw Error("simulated SQLite failure");
    };
    try {
      await assert.rejects(
        service.importFolder(await chrome("publish-failure", key, "12.0.0"), {
          family: "chromium",
        }),
        /simulated SQLite failure/,
      );
    } finally {
      pm.extensionLibrary.upsertMany = original;
    }
    assert.equal((await readdir(join(storeRoot, "v2"))).length, before + 1);
    await service.collectGarbage(0);
    assert.equal((await readdir(join(storeRoot, "v2"))).length, before);
  });
  await test("garbage collection distinguishes active staging from abandoned work", async () => {
    const store = new ExtensionArtifactStore(storeRoot),
      prepared = await store.prepare(await chrome("active-stage", key, "13.0.0"), {
        family: "chromium",
      });
    const orphan = join(storeRoot, ".v2-staging-" + randomUUID());
    await mkdir(orphan);
    await writeFile(join(orphan, "partial"), "abandoned");
    try {
      await service.collectGarbage(0);
      assert.equal(existsSync(orphan), false);
      assert.ok(existsSync(prepared.artifacts[0]!.directory));
    } finally {
      await prepared.cleanup();
    }
  });
  await test("archive store commit excludes garbage collection until profile reference commits", async () => {
    const [artifact] = await service.importFolder(await chrome("archive-reuse", key, "23.0.0"), {
      family: "chromium",
    });
    const draft = await service.prepareBindings([artifact!.artifactId]);
    service.releaseDraft(draft.leaseId);
    service.unpinLibraryEntry(artifact!.artifactId);
    const profile = pm.create({ name: "Archive import race", engine: "cloakbrowser" });
    let allowCommit!: () => void, entered!: () => void;
    const gate = new Promise<void>((done) => {
      allowCommit = done;
    });
    const inside = new Promise<void>((done) => {
      entered = done;
    });
    const transaction = service.withStoreCommit(async () => {
      assert.ok(existsSync(service.artifactPath(artifact!.artifactId)));
      entered();
      await gate;
      pm.replaceExtensions(profile.id, pm.getExtensionRevision(profile.id), draft.extensions);
    });
    await inside;
    let collected = false;
    const collection = service.collectGarbage(0).then(() => {
      collected = true;
    });
    await new Promise<void>((done) => setImmediate(done));
    assert.equal(collected, false);
    assert.ok(existsSync(service.artifactPath(artifact!.artifactId)));
    allowCommit();
    await transaction;
    await collection;
    assert.ok(service.getArtifact(artifact!.artifactId));
    assert.equal(pm.get(profile.id)!.extensions![0]!.artifactId, artifact!.artifactId);
  });
  await test("legacy keyless directories remain unchanged during migration", async () => {
    const target = pm.create({ name: "Legacy", engine: "cloakbrowser" });
    const path = join(target.dataDir, "extensions", "legacy");
    await mkdir(path, { recursive: true });
    await writeFile(
      join(path, "manifest.json"),
      JSON.stringify({ manifest_version: 3, name: "Legacy", version: "1.0.0" }),
    );
    pm.update(target.id, {
      extensions: [
        {
          id: "legacy-content-id",
          name: "Legacy",
          version: "1.0.0",
          enabled: true,
          scope: "profile",
          dir: "extensions/legacy",
          source: "folder",
        },
      ],
    });
    const another = new ExtensionsService({
      profileManager: pm,
      extensionStoreRoot: storeRoot,
      engineVersion: () => "146",
    });
    await another.initialize();
    const record = pm.get(target.id)!.extensions![0]!;
    assert.equal(record.dir, "extensions/legacy");
    assert.equal(record.artifactId, undefined);
    assert.ok(existsSync(path));
  });
  await test("legacy keyed shared and profile programs migrate idempotently while missing programs remain visible", async () => {
    const shared = pm.create({ name: "Legacy shared migration", engine: "cloakbrowser" });
    const local = pm.create({ name: "Legacy profile migration", engine: "cloakbrowser" });
    const missing = pm.create({ name: "Legacy missing migration", engine: "cloakbrowser" });
    const source = await chrome("legacy-keyed-source", key, "41.0.0");
    const sharedPath = join(storeRoot, chromeId, "41.0.0"),
      localPath = join(local.dataDir, "extensions", "keyed");
    await cp(source, sharedPath, { recursive: true });
    await cp(source, localPath, { recursive: true });
    const old = {
      id: chromeId,
      name: "Legacy keyed",
      version: "41.0.0",
      enabled: true,
      source: "folder" as const,
    };
    pm.update(shared.id, { extensions: [{ ...old, scope: "shared", dir: "" }] });
    pm.update(local.id, {
      extensions: [{ ...old, enabled: false, scope: "profile", dir: "extensions/keyed" }],
    });
    pm.update(missing.id, {
      extensions: [{ ...old, scope: "profile", dir: "extensions/missing" }],
    });
    const make = () =>
      new ExtensionsService({
        profileManager: pm,
        extensionStoreRoot: storeRoot,
        engineVersion: () => "146",
      });
    await make().initialize();
    const firstShared = pm.get(shared.id)!,
      firstLocal = pm.get(local.id)!;
    assert.ok(firstShared.extensions![0]!.artifactId);
    assert.equal(firstShared.extensions![0]!.artifactId, firstLocal.extensions![0]!.artifactId);
    assert.equal(firstShared.extensions![0]!.browserExtensionId, chromeId);
    assert.equal(firstLocal.extensions![0]!.enabled, false);
    assert.ok(
      existsSync(sharedPath) && existsSync(localPath),
      "legacy paths are not prematurely removed",
    );
    await make().initialize();
    assert.deepEqual(pm.get(shared.id)!.extensions, firstShared.extensions);
    assert.deepEqual(pm.get(local.id)!.extensions, firstLocal.extensions);
    assert.equal(pm.get(shared.id)!.extensionsRevision, firstShared.extensionsRevision);
    const scan = await service.scanInstalled(missing.id);
    assert.equal(scan.items.length, 1);
    assert.equal(scan.items[0]!.extractable, false);
    assert.equal(scan.items[0]!.reasonCode, "EXT_ARTIFACT_MISSING");
    assert.equal(pm.get(missing.id)!.extensions![0]!.dir, "extensions/missing");
    return {
      artifactId: firstShared.extensions![0]!.artifactId,
      identity: chromeId,
      missingReason: scan.items[0]!.reasonCode,
    };
  });
  await test("unknown kernel stays pending while known incompatible versions are rejected", async () => {
    const profile = pm.create({ name: "Kernel pending", engine: "cloakbrowser" });
    const unknown = new ExtensionsService({
      profileManager: pm,
      extensionStoreRoot: storeRoot,
      engineVersion: () => "999",
      getEngineVersion: () => undefined,
    });
    const preview = await unknown.previewApply([first!.artifactId], [profile.id]);
    assert.equal(preview.rows[0]!.status, "pending-verification");
    assert.equal(preview.rows[0]!.reasonCode, "EXT_ENGINE_NOT_READY");
    const draft = await unknown.prepareBindings([first!.artifactId]);
    await unknown.validateBindingsForEngine(draft.extensions, "cloakbrowser");
    await assert.rejects(
      unknown.validateBindingsForEngine(draft.extensions, "cloakbrowser", true),
      /EXT_ENGINE_NOT_READY/,
    );
    const task = unknown.apply({
      operationId: randomUUID(),
      previewId: preview.previewId,
      decisions: [{ profileId: profile.id, artifactId: first!.artifactId, action: "add" }],
    });
    await unknown.drain();
    assert.equal(unknown.jobStatus(task.jobId)!.state, "completed");
    unknown.releaseDraft(draft.leaseId);
    const path = await chrome("newer-kernel", key, "30.0.0");
    const manifest = JSON.parse(await readFile(join(path, "manifest.json"), "utf8"));
    manifest.minimum_chrome_version = "999.0";
    await writeFile(join(path, "manifest.json"), JSON.stringify(manifest));
    const [restricted] = await service.importFolder(path, { family: "chromium" });
    const knownPreview = await service.previewApply([restricted!.artifactId], [profile.id]);
    assert.equal(knownPreview.rows[0]!.status, "incompatible");
    const newerDraft = await service.prepareBindings([restricted!.artifactId]);
    await assert.rejects(
      service.validateBindingsForEngine(newerDraft.extensions, "cloakbrowser"),
      /EXT_ENGINE_INCOMPATIBLE/,
    );
    service.releaseDraft(newerDraft.leaseId);
  });
  await test("crash runtime leases survive live browser ownership and release only after exit", async () => {
    const profile = pm.create({ name: "Crash lease", engine: "cloakbrowser" });
    const dir = join(profile.dataDir, "engines", "cloakbrowser");
    const context = await chromium.launchPersistentContext(dir, {
      executablePath:
        process.env.MULTIZEN_EXTENSION_CHROME ??
        "E:/juiceProgram/指纹浏览器/scripts/search-engine-p0/.runtime/ui-20261203T000053138Z-b09bd3a5/user-data/chromium/cloakbrowser/146.0.7680.177.5/chrome.exe",
      headless: true,
      args: ["--no-first-run", "--disable-background-networking"],
      timeout: 25000,
    });
    const leaseId = randomUUID();
    pm.extensionLibrary.putLease({
      leaseId,
      kind: "runtime",
      ownerId: `runtime:${profile.id}:cloakbrowser:${randomUUID()}`,
      artifactIds: [first!.artifactId],
      createdAt: new Date().toISOString(),
    });
    try {
      const restarted = new ExtensionsService({
        profileManager: pm,
        extensionStoreRoot: storeRoot,
        engineVersion: () => "146",
      });
      await restarted.initialize();
      assert.ok(pm.extensionLibrary.listLeases().some((l) => l.leaseId === leaseId));
    } finally {
      await context.close();
    }
    const restartedAgain = new ExtensionsService({
      profileManager: pm,
      extensionStoreRoot: storeRoot,
      engineVersion: () => "146",
    });
    await restartedAgain.initialize();
    assert.equal(
      pm.extensionLibrary.listLeases().some((l) => l.leaseId === leaseId),
      false,
    );
  });
  await test("interrupted commit is reconciled without resending", async () => {
    const p = pm.get(b.id)!,
      time = new Date().toISOString(),
      job: ExtensionJob = {
        jobId: randomUUID(),
        operationId: randomUUID(),
        kind: "apply",
        state: "running",
        createdAt: time,
        updatedAt: time,
        items: [
          {
            itemId: randomUUID(),
            profileId: b.id,
            artifactId: first!.artifactId,
            state: "running",
          },
        ],
        artifactIds: [first!.artifactId],
        cancelRequested: false,
        checkpoint: {
          commits: {
            [b.id]: {
              revision: pm.getExtensionRevision(b.id),
              bindingsHash: createHash("sha256").update(JSON.stringify(p.extensions)).digest("hex"),
            },
          },
        },
      };
    pm.extensionLibrary.putJob(job);
    const another = new ExtensionsService({
      profileManager: pm,
      extensionStoreRoot: storeRoot,
      engineVersion: () => "146",
    });
    await another.initialize();
    const recovered = another.jobStatus(job.jobId)!;
    assert.equal(recovered.state, "completed");
    assert.equal(recovered.items[0]!.state, "pending");
    assert.deepEqual(pm.get(b.id)!.extensions, p.extensions);
  });
  await test("interrupted operation cannot claim another mutation with matching artifacts", async () => {
    const p = pm.get(b.id)!,
      time = new Date().toISOString(),
      desired = p.extensions!.map((e) => ({ ...e, enabled: !e.enabled })),
      job: ExtensionJob = {
        jobId: randomUUID(),
        operationId: randomUUID(),
        kind: "apply",
        state: "running",
        createdAt: time,
        updatedAt: time,
        items: [
          {
            itemId: randomUUID(),
            profileId: b.id,
            artifactId: first!.artifactId,
            state: "running",
          },
        ],
        artifactIds: [first!.artifactId],
        cancelRequested: false,
        checkpoint: {
          commits: {
            [b.id]: {
              revision: pm.getExtensionRevision(b.id),
              bindingsHash: createHash("sha256").update(JSON.stringify(desired)).digest("hex"),
            },
          },
        },
      };
    pm.extensionLibrary.putJob(job);
    const another = new ExtensionsService({
      profileManager: pm,
      extensionStoreRoot: storeRoot,
      engineVersion: () => "146",
    });
    await another.initialize();
    assert.equal(another.jobStatus(job.jobId)!.state, "failed");
    assert.deepEqual(pm.get(b.id)!.extensions, p.extensions);
  });
} finally {
  await service.drain();
  pm.close();
  report.finishedAt = new Date().toISOString();
  report.result = report.failures.length ? "FAIL" : "PASS";
  await save();
  console.log(
    JSON.stringify({
      result: report.result,
      checks: report.checks.length,
      failures: report.failures.length,
      report: reportPath,
    }),
  );
  if (report.failures.length) process.exitCode = 1;
}
