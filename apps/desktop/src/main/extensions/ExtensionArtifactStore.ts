import { createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import type {
  ExtensionArtifactV2,
  ExtensionFamily,
  ExtensionImportOptions,
  ExtensionSourceKind,
} from "@multizen/types";
import { computeExtensionId, crxToZip } from "./crxPipeline";
import {
  assertNoLinks,
  copyExtensionTree,
  extensionTreeDigest,
  extractExtensionZip,
  fileBudget,
  fileDigest,
  listExtensionFiles,
  readExtensionJson,
  safeExtensionPath,
  writeExtensionZip,
  EXTENSION_LIMITS,
  type FileBudget,
} from "./ExtensionFiles";
import { extensionError, extensionNeed as need } from "./extensionErrors";

export interface ArtifactImportOptions extends ExtensionImportOptions {
  pin?: boolean;
  sourceKind?: ExtensionSourceKind;
  expectedBrowserId?: string;
  publicKey?: string;
}
export interface PreparedExtensionArtifact {
  artifact: ExtensionArtifactV2;
  directory: string;
}
export interface PreparedExtensionImport {
  artifacts: PreparedExtensionArtifact[];
  cleanup(): Promise<void>;
}
const validId = (id: string) => /^[a-f0-9]{64}$/.test(id);

export class ExtensionArtifactStore {
  private static readonly activeStages = new Set<string>();
  constructor(readonly root: string) {}

  directory(id: string): string {
    need(validId(id), "EXT_ARTIFACT_INVALID");
    return join(this.root, "v2", id);
  }
  path(artifact: ExtensionArtifactV2): string {
    return join(
      this.directory(artifact.artifactId),
      artifact.family === "firefox" ? "package.xpi" : "payload",
    );
  }

  async prepare(
    source: string,
    options: ArtifactImportOptions = {},
  ): Promise<PreparedExtensionImport> {
    await assertNoLinks(source);
    await mkdir(this.root, { recursive: true });
    const staging = join(this.root, `.v2-staging-${randomUUID()}`);
    await mkdir(staging);
    ExtensionArtifactStore.activeStages.add(staging);
    const cleanup = async () => {
      try {
        await rm(staging, { recursive: true, force: true });
      } finally {
        ExtensionArtifactStore.activeStages.delete(staging);
      }
    };
    try {
      const info = await lstat(source);
      if (!info.isDirectory() && extname(source).toLowerCase() === ".mzext") {
        const outer = join(staging, "bundle"),
          budget = fileBudget(true);
        await extractExtensionZip(source, outer, budget);
        const manifest = await readExtensionJson(join(outer, "manifest.json"), 4 * 1024 * 1024);
        need(
          manifest.format === "multizen-extension-bundle" &&
            manifest.formatVersion === 1 &&
            Array.isArray(manifest.artifacts),
          "EXT_BUNDLE_INVALID",
        );
        need(
          manifest.artifacts.length > 0 && manifest.artifacts.length <= EXTENSION_LIMITS.artifacts,
          "EXT_LIMIT_EXCEEDED",
        );
        const artifacts: PreparedExtensionArtifact[] = [],
          ids = new Set<string>();
        for (const entry of manifest.artifacts) {
          need(
            entry && validId(entry.artifactId) && !ids.has(entry.artifactId),
            "EXT_BUNDLE_INVALID",
          );
          ids.add(entry.artifactId);
          need(entry.family === "chromium" || entry.family === "firefox", "EXT_BUNDLE_INVALID");
          const payload = `artifacts/${entry.artifactId}/${entry.family === "firefox" ? "package.xpi" : "payload"}`;
          const artifact = await this.prepareOne(
            safeExtensionPath(outer, payload),
            join(staging, `item-${artifacts.length}`),
            {
              ...options,
              family: entry.family,
              sourceKind: "bundle",
              expectedBrowserId: entry.browserExtensionId,
              allowNewIdentity: false,
            },
            budget,
          );
          need(
            artifact.artifact.artifactId === entry.artifactId &&
              artifact.artifact.digest === entry.digest &&
              artifact.artifact.version === entry.version &&
              artifact.artifact.manifestVersion === entry.manifestVersion &&
              artifact.artifact.normalizationVersion === entry.normalizationVersion,
            "EXT_BUNDLE_INVALID",
            "Bundle metadata differs from its program files",
          );
          artifacts.push(artifact);
        }
        // No unlisted payloads are allowed to hide outside the validated artifact set.
        const outerFiles = await listExtensionFiles(outer, fileBudget(true));
        for (const file of outerFiles)
          need(
            file.path === "manifest.json" ||
              artifacts.some((item) =>
                item.artifact.family === "firefox"
                  ? file.path === `artifacts/${item.artifact.artifactId}/package.xpi`
                  : file.path.startsWith(`artifacts/${item.artifact.artifactId}/payload/`),
              ),
            "EXT_BUNDLE_INVALID",
          );
        return { artifacts, cleanup };
      }
      return {
        artifacts: [await this.prepareOne(source, join(staging, "item"), options)],
        cleanup,
      };
    } catch (error) {
      await cleanup().catch(() => {});
      throw error;
    }
  }

  private async prepareOne(
    source: string,
    stage: string,
    options: ArtifactImportOptions,
    outerBudget?: FileBudget,
  ): Promise<PreparedExtensionArtifact> {
    await mkdir(stage, { recursive: true });
    await assertNoLinks(source);
    const info = await lstat(source),
      unpacked = join(stage, "unpacked");
    let recoveredKey: string | undefined, packageDigest: string | undefined;
    const extension = extname(source).toLowerCase();
    if (info.isDirectory()) await copyExtensionTree(source, unpacked);
    else {
      need(info.isFile() && info.size <= EXTENSION_LIMITS.pluginBytes, "EXT_LIMIT_EXCEEDED");
      packageDigest = await fileDigest(source);
      const wrapped = await crxToZip(source, stage);
      recoveredKey = wrapped.publicKey?.toString("base64");
      const budget = fileBudget();
      await extractExtensionZip(wrapped.zipPath, unpacked, budget);
      if (outerBudget) {
        outerBudget.bytes += budget.bytes;
        outerBudget.files += budget.files;
        need(
          outerBudget.bytes <= outerBudget.maxBytes && outerBudget.files <= outerBudget.maxFiles,
          "EXT_LIMIT_EXCEEDED",
        );
      }
      if (wrapped.zipPath !== source) await rm(wrapped.zipPath, { force: true });
      need((await fileDigest(source)) === packageDigest, "EXT_SOURCE_CHANGED");
    }
    let program = unpacked;
    if (!existsSync(join(program, "manifest.json"))) {
      const dirs = (await readdir(program, { withFileTypes: true })).filter((e) => e.isDirectory());
      if (dirs.length === 1 && dirs[0] && existsSync(join(program, dirs[0].name, "manifest.json")))
        program = join(program, dirs[0].name);
    }
    const manifest = await readExtensionJson(join(program, "manifest.json"));
    need(
      typeof manifest.name === "string" &&
        manifest.name.length <= 1024 &&
        typeof manifest.version === "string" &&
        manifest.version.length > 0 &&
        manifest.version.length <= 128,
      "EXT_MANIFEST_INVALID",
    );
    const gecko = manifest.browser_specific_settings?.gecko ?? manifest.applications?.gecko;
    const family: ExtensionFamily | undefined =
      options.family ??
      (extension === ".xpi" || gecko
        ? "firefox"
        : extension === ".crx" || manifest.key || recoveredKey
          ? "chromium"
          : undefined);
    need(family, "EXT_FAMILY_REQUIRED");
    need(family === "chromium" || family === "firefox", "EXT_FAMILY_MISMATCH");
    if (family === "chromium") need(!gecko && extension !== ".xpi", "EXT_FAMILY_MISMATCH");
    if (family === "firefox") need(extension !== ".crx", "EXT_FAMILY_MISMATCH");
    need(
      family === "chromium"
        ? manifest.manifest_version === 3
        : [2, 3].includes(manifest.manifest_version),
      "EXT_MANIFEST_UNSUPPORTED",
    );
    need(!manifest.theme && !manifest.langpack_id, "EXT_TYPE_UNSUPPORTED");
    const sourceBrowserId = options.expectedBrowserId;
    let id: string,
      identityMode: ExtensionArtifactV2["identityMode"] = "preserved",
      digest: string;
    const finalStage = join(stage, "artifact");
    await mkdir(finalStage);
    let unpackedBytes: number;
    if (family === "chromium") {
      let key = manifest.key ?? recoveredKey ?? options.publicKey;
      if (!key) {
        need(options.allowNewIdentity === true, "EXT_ID_UNPRESERVABLE");
        key = generateKeyPairSync("rsa", {
          modulusLength: 2048,
          publicKeyEncoding: { format: "der", type: "spki" },
          privateKeyEncoding: { format: "pem", type: "pkcs8" },
        }).publicKey.toString("base64");
        identityMode = "new-identity";
      }
      try {
        createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });
      } catch {
        throw extensionError("EXT_ID_MISMATCH");
      }
      id = computeExtensionId({ key });
      if (sourceBrowserId && identityMode !== "new-identity")
        need(id === sourceBrowserId, "EXT_ID_MISMATCH");
      if (manifest.key && recoveredKey)
        need(
          computeExtensionId({ key: manifest.key }) === computeExtensionId({ key: recoveredKey }),
          "EXT_ID_MISMATCH",
        );
      manifest.key = key;
      // Web Store-only metadata is not a portable unpacked-program file; Firefox archives are never altered.
      await rm(join(program, "_metadata"), { recursive: true, force: true });
      await writeFile(join(program, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
      await rename(program, join(finalStage, "payload"));
      const files = await listExtensionFiles(join(finalStage, "payload"));
      digest = extensionTreeDigest(files);
      unpackedBytes = files.reduce((sum, f) => sum + f.size, 0);
    } else {
      need(!info.isDirectory() && extension === ".xpi", "EXT_FIREFOX_ORIGINAL_XPI_REQUIRED");
      id = gecko?.id ?? sourceBrowserId;
      need(
        typeof id === "string" && id.length > 0 && id.length <= 255 && !/[\x00-\x1f\x7f]/.test(id),
        "EXT_ID_UNPRESERVABLE",
      );
      if (sourceBrowserId && gecko?.id) need(sourceBrowserId === gecko.id, "EXT_ID_MISMATCH");
      const files = await listExtensionFiles(program);
      unpackedBytes = files.reduce((sum, f) => sum + f.size, 0);
      // Presence is only an eligibility check. Native verification determines valid/invalid signature later.
      need(
        files.some((f) => /^META-INF\/(?:mozilla\.rsa|cose\.sig)$/i.test(f.path)),
        "EXT_SIGNATURE_UNVERIFIED",
      );
      await copyFile(source, join(finalStage, "package.xpi"));
      digest = await fileDigest(join(finalStage, "package.xpi"));
      need(digest === packageDigest, "EXT_SOURCE_CHANGED");
    }
    let name = manifest.name;
    const localized = /^__MSG_(.+)__$/.exec(name);
    if (
      localized &&
      typeof manifest.default_locale === "string" &&
      /^[a-z0-9_-]+$/i.test(manifest.default_locale)
    ) {
      try {
        const messages = await readExtensionJson(
          join(
            family === "chromium" ? join(finalStage, "payload") : program,
            "_locales",
            manifest.default_locale,
            "messages.json",
          ),
        );
        name =
          messages[localized[1]!]?.message ??
          messages[localized[1]!.toLowerCase()]?.message ??
          name;
      } catch {
        /* Display fallback only. */
      }
    }
    const artifact: ExtensionArtifactV2 = {
      schemaVersion: 2,
      artifactId: digest,
      digest,
      family,
      name,
      version: manifest.version,
      manifestVersion: manifest.manifest_version,
      browserExtensionId: id,
      ...(sourceBrowserId ? { sourceBrowserExtensionId: sourceBrowserId } : {}),
      identityMode,
      format: family === "chromium" ? "chromium-directory" : "firefox-xpi",
      normalizationVersion: 1,
      ...(packageDigest ? { sourcePackageDigest: packageDigest } : {}),
      unpackedBytes,
      signature: family === "firefox" ? "unverified" : "not-applicable",
      pinnedInLibrary: options.pin !== false,
      requirements: {
        nativeMessaging:
          Array.isArray(manifest.permissions) && manifest.permissions.includes("nativeMessaging"),
        ...(family === "chromium" && typeof manifest.minimum_chrome_version === "string"
          ? { minEngineVersion: manifest.minimum_chrome_version }
          : {}),
        ...(family === "firefox" && typeof gecko?.strict_min_version === "string"
          ? { minEngineVersion: gecko.strict_min_version }
          : {}),
        ...(family === "firefox" && typeof gecko?.strict_max_version === "string"
          ? { maxEngineVersion: gecko.strict_max_version }
          : {}),
      },
      source: {
        kind: options.sourceKind ?? (info.isDirectory() ? "folder" : "file"),
        importedAt: new Date().toISOString(),
      },
    };
    need(
      !["hiegalankpplmnkfpnbhihoedgopaold", "multizen-extension-observer@local.invalid"].includes(
        id,
      ),
      "EXT_BUILTIN",
    );
    return { artifact, directory: finalStage };
  }

  async publish(prepared: PreparedExtensionArtifact): Promise<void> {
    const destination = this.directory(prepared.artifact.artifactId);
    await mkdir(join(this.root, "v2"), { recursive: true });
    if (existsSync(destination)) {
      await this.verify(prepared.artifact);
      return;
    }
    try {
      await rename(prepared.directory, destination);
    } catch (error) {
      if (existsSync(destination)) await this.verify(prepared.artifact);
      else throw error;
    }
  }

  async verify(artifact: ExtensionArtifactV2): Promise<void> {
    need(
      artifact.artifactId === artifact.digest && validId(artifact.artifactId),
      "EXT_ARTIFACT_INVALID",
    );
    const path = this.path(artifact);
    need(existsSync(path), "EXT_ARTIFACT_MISSING");
    const digest =
      artifact.family === "firefox"
        ? await fileDigest(path)
        : extensionTreeDigest(await listExtensionFiles(path));
    need(digest === artifact.digest, "EXT_ARTIFACT_CORRUPT");
  }

  async collectAbandonedStages(graceMs = 24 * 60 * 60 * 1000): Promise<number> {
    if (!existsSync(this.root)) return 0;
    let removed = 0;
    for (const item of await readdir(this.root, { withFileTypes: true })) {
      if (!item.isDirectory() || !/^\.v2-staging-[a-f0-9-]{36}$/.test(item.name)) continue;
      const path = join(this.root, item.name);
      if (ExtensionArtifactStore.activeStages.has(path)) continue;
      const info = await lstat(path);
      if (Date.now() - info.mtimeMs < graceMs) continue;
      await assertNoLinks(path);
      if (ExtensionArtifactStore.activeStages.has(path)) continue;
      await rm(path, { recursive: true, force: true });
      removed++;
    }
    return removed;
  }

  async export(
    artifacts: ExtensionArtifactV2[],
    destination: string,
    format: "zip" | "xpi" | "mzext",
    mayPublish: () => boolean = () => true,
    temporaryId: string = randomUUID(),
  ): Promise<void> {
    need(/^[a-f0-9-]{36}$/.test(temporaryId), "EXT_INPUT_INVALID");
    need(
      artifacts.length > 0 && artifacts.length <= EXTENSION_LIMITS.artifacts,
      "EXT_LIMIT_EXCEEDED",
    );
    for (const artifact of artifacts) await this.verify(artifact);
    if (format !== "mzext") need(artifacts.length === 1, "EXT_EXPORT_FORMAT_INVALID");
    if (format === "xpi") {
      const artifact = artifacts[0]!;
      need(artifact.family === "firefox", "EXT_EXPORT_FORMAT_INVALID");
      const temporary = join(dirnamePortable(destination), `.xpi-${temporaryId}.partial`);
      await mkdir(dirnamePortable(destination), { recursive: true });
      try {
        await copyFile(this.path(artifact), temporary);
        need((await fileDigest(temporary)) === artifact.digest, "EXT_SOURCE_CHANGED");
        need(mayPublish(), "EXT_JOB_CANCELLED");
        await rename(temporary, destination);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
      return;
    }
    const files: Array<{ source?: string; data?: Buffer; path: string; expectedSha256?: string }> =
      [];
    if (format === "zip") {
      const artifact = artifacts[0]!;
      need(artifact.family === "chromium", "EXT_EXPORT_FORMAT_INVALID");
      for (const file of await listExtensionFiles(this.path(artifact)))
        files.push({
          source: safeExtensionPath(this.path(artifact), file.path),
          path: file.path,
          expectedSha256: file.sha256,
        });
    } else {
      const manifest = {
        format: "multizen-extension-bundle",
        formatVersion: 1,
        createdBy: "MultiZen",
        artifacts: artifacts.map((a) => ({
          artifactId: a.artifactId,
          digest: a.digest,
          family: a.family,
          browserExtensionId: a.browserExtensionId,
          version: a.version,
          manifestVersion: a.manifestVersion,
          normalizationVersion: a.normalizationVersion,
        })),
      };
      files.push({
        path: "manifest.json",
        data: Buffer.from(JSON.stringify(manifest, null, 2) + "\n"),
      });
      for (const artifact of artifacts) {
        if (artifact.family === "firefox")
          files.push({
            source: this.path(artifact),
            path: `artifacts/${artifact.artifactId}/package.xpi`,
            expectedSha256: artifact.digest,
          });
        else
          for (const file of await listExtensionFiles(this.path(artifact)))
            files.push({
              source: safeExtensionPath(this.path(artifact), file.path),
              path: `artifacts/${artifact.artifactId}/payload/${file.path}`,
              expectedSha256: file.sha256,
            });
      }
    }
    const stagingOutput = join(
      dirnamePortable(destination),
      `.extension-export-${temporaryId}.partial`,
    );
    try {
      await writeExtensionZip(stagingOutput, files, temporaryId);
      for (const artifact of artifacts) await this.verify(artifact);
      need(mayPublish(), "EXT_JOB_CANCELLED");
      await rename(stagingOutput, destination);
    } finally {
      await rm(stagingOutput, { force: true }).catch(() => {});
    }
  }

  /** Only a persisted export job may reclaim its exact same-directory temporary
   * outputs. Never enumerate or remove a user's destination or unrelated files. */
  async recoverExport(destination: string, jobId: string): Promise<void> {
    need(/^[a-f0-9-]{36}$/.test(jobId), "EXT_INPUT_INVALID");
    const directory = dirnamePortable(destination);
    if (!existsSync(directory)) return;
    await assertNoLinks(directory);
    for (const prefix of [".mzext-", ".xpi-", ".extension-export-"]) {
      const path = join(directory, `${prefix}${jobId}.partial`);
      if (!existsSync(path)) continue;
      const info = await lstat(path);
      need(info.isFile() && !info.isSymbolicLink(), "EXT_ARCHIVE_UNSAFE");
      await rm(path, { force: true });
    }
  }
}

function dirnamePortable(path: string): string {
  return join(path, "..");
}
