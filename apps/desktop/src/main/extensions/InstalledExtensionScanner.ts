import { randomUUID, createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  BrowserEngine,
  ExtensionArtifactV2,
  InstalledExtensionCandidate,
  Profile,
} from "@multizen/types";
import {
  assertNoLinks,
  extensionTreeDigest,
  fileDigest,
  listExtensionFiles,
  readExtensionJson,
} from "./ExtensionFiles";
import { computeExtensionId } from "./crxPipeline";
import { extensionNeed as need, extensionError } from "./extensionErrors";

export interface InstalledExtensionSource {
  candidate: InstalledExtensionCandidate;
  sourcePath?: string;
  sourceDigest?: string;
  sourcePublicKey?: string;
  /** Hash of precisely the installed extension record; browser prefs contain unrelated data and are never exposed. */
  recordDigest?: string;
  recordFile?: string;
  recordId?: string;
  recordFamily?: "chromium" | "firefox";
}

export interface ScannerOptions {
  storeRoot: string;
  getArtifact(id: string): ExtensionArtifactV2 | null;
  artifactPath(artifact: ExtensionArtifactV2): string;
  builtinIds?: string[];
  browserDataDirectory?(profile: Profile, engine: BrowserEngine): string;
}
export class InstalledExtensionScanner {
  constructor(private readonly options: ScannerOptions) {}
  scanNative(profile: Profile, engine: BrowserEngine): Promise<InstalledExtensionSource[]> {
    return engine === "camoufox" ? this.firefox(profile, engine) : this.chromium(profile, engine);
  }
  private dataDir(profile: Profile, engine: BrowserEngine): string {
    return (
      this.options.browserDataDirectory?.(profile, engine) ??
      join(profile.dataDir, "engines", engine)
    );
  }

  async scan(profile: Profile, engine: BrowserEngine): Promise<InstalledExtensionSource[]> {
    const family = engine === "camoufox" ? "firefox" : "chromium",
      output: InstalledExtensionSource[] = [];
    const managedIds = new Set<string>();
    for (const binding of profile.extensions ?? []) {
      if ((binding.family ?? "chromium") !== family) continue;
      const artifact = binding.artifactId ? this.options.getArtifact(binding.artifactId) : null;
      const candidate: InstalledExtensionCandidate = {
        itemId: randomUUID(),
        family,
        name: binding.name,
        version: binding.version,
        browserExtensionId:
          artifact?.browserExtensionId ?? binding.browserExtensionId ?? binding.id,
        artifactId: artifact?.artifactId,
        source: "managed",
        enabled: binding.enabled,
        extractable: true,
        identityMode: artifact?.identityMode ?? "unknown",
        requiresStoppedProfile: !artifact,
        nativeMessaging: artifact?.requirements.nativeMessaging,
        manifestVersion: artifact?.manifestVersion,
      };
      if (candidate.browserExtensionId) managedIds.add(candidate.browserExtensionId);
      const sourcePath = artifact
        ? this.options.artifactPath(artifact)
        : binding.scope === "shared"
          ? join(this.options.storeRoot, binding.id, binding.version || "0")
          : resolve(profile.dataDir, binding.dir);
      if (!artifact) {
        const anchor = binding.scope === "shared" ? this.options.storeRoot : profile.dataDir;
        const rel = relative(resolve(anchor), sourcePath);
        need(
          rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`),
          "EXT_ARCHIVE_UNSAFE",
        );
      }
      const item: InstalledExtensionSource = { candidate, sourcePath };
      await this.inspect(item, undefined, artifact ?? undefined);
      output.push(item);
    }
    const native =
      family === "chromium"
        ? await this.chromium(profile, engine)
        : await this.firefox(profile, engine);
    for (const item of native) {
      if (item.candidate.browserExtensionId && managedIds.has(item.candidate.browserExtensionId))
        continue;
      output.push(item);
    }
    return output.sort((a, b) => a.candidate.name.localeCompare(b.candidate.name));
  }

  private async inspect(
    item: InstalledExtensionSource,
    recordedManifest?: any,
    artifact?: ExtensionArtifactV2,
  ): Promise<void> {
    if (!item.sourcePath || !existsSync(item.sourcePath)) {
      item.candidate.extractable = false;
      item.candidate.reasonCode = "EXT_ARTIFACT_MISSING";
      return;
    }
    try {
      await assertNoLinks(item.sourcePath);
      const info = await lstat(item.sourcePath);
      if (info.isDirectory()) {
        const manifest = await readExtensionJson(join(item.sourcePath, "manifest.json"));
        item.candidate.name =
          artifact?.name ??
          (typeof manifest.name === "string" ? manifest.name : item.candidate.name);
        const localized = /^__MSG_(.+)__$/.exec(item.candidate.name);
        if (
          localized &&
          typeof manifest.default_locale === "string" &&
          /^[a-z0-9_-]+$/i.test(manifest.default_locale)
        ) {
          try {
            const messages = await readExtensionJson(
              join(item.sourcePath, "_locales", manifest.default_locale, "messages.json"),
            );
            const text =
              messages[localized[1]!]?.message ?? messages[localized[1]!.toLowerCase()]?.message;
            if (typeof text === "string" && text.length <= 512) item.candidate.name = text;
          } catch {
            /* A display-name fallback does not change identity or extraction eligibility. */
          }
        }
        item.candidate.version =
          typeof manifest.version === "string" ? manifest.version : item.candidate.version;
        item.candidate.manifestVersion = manifest.manifest_version;
        item.candidate.nativeMessaging =
          Array.isArray(manifest.permissions) && manifest.permissions.includes("nativeMessaging");
        item.sourcePublicKey = manifest.key ?? recordedManifest?.key;
        item.sourceDigest = extensionTreeDigest(await listExtensionFiles(item.sourcePath));
        if (item.candidate.family === "firefox") {
          item.candidate.extractable = false;
          item.candidate.reasonCode = "EXT_FIREFOX_ORIGINAL_XPI_REQUIRED";
        } else if (manifest.manifest_version !== 3) {
          item.candidate.extractable = false;
          item.candidate.reasonCode = "EXT_MANIFEST_UNSUPPORTED";
        } else if (item.sourcePublicKey) {
          const keyId = computeExtensionId({ key: item.sourcePublicKey });
          if (
            item.candidate.browserExtensionId &&
            item.candidate.source !== "managed" &&
            item.candidate.browserExtensionId !== keyId
          ) {
            item.candidate.extractable = false;
            item.candidate.reasonCode = "EXT_ID_MISMATCH";
          } else {
            item.candidate.browserExtensionId = keyId;
            item.candidate.identityMode = "preserved";
          }
        } else if (!artifact) {
          item.candidate.identityMode = "path-dependent";
          item.candidate.reasonCode = "EXT_ID_UNPRESERVABLE";
          // The legacy library content identifier is not a reliable native ID. Source extraction will explicitly create a new identity.
          if (item.candidate.source === "managed") item.candidate.browserExtensionId = undefined;
        }
      } else {
        need(info.isFile());
        item.sourceDigest = await fileDigest(item.sourcePath);
        if (
          item.candidate.family !== "firefox" ||
          !item.sourcePath.toLowerCase().endsWith(".xpi")
        ) {
          item.candidate.extractable = false;
          item.candidate.reasonCode = "EXT_TYPE_UNSUPPORTED";
        }
      }
    } catch (error) {
      item.candidate.extractable = false;
      item.candidate.reasonCode = (error as any).errorCode ?? "EXT_MANIFEST_INVALID";
    }
  }

  private async chromium(
    profile: Profile,
    engine: BrowserEngine,
  ): Promise<InstalledExtensionSource[]> {
    const root = this.dataDir(profile, engine);
    if (!existsSync(root)) return [];
    await assertNoLinks(root);
    let profileRoot = join(root, "Default");
    if (!existsSync(profileRoot)) {
      const candidates = (await readdir(root, { withFileTypes: true })).filter(
        (e) => e.isDirectory() && /^(?:Default|Profile \d+)$/.test(e.name),
      );
      if (candidates.length > 1) throw extensionError("EXT_PROFILE_DIRECTORY_AMBIGUOUS");
      if (candidates.length === 1) profileRoot = join(root, candidates[0]!.name);
      else return [];
    }
    await assertNoLinks(profileRoot);
    const records = new Map<string, { record: any; file: string }>();
    for (const file of [
      join(profileRoot, "Preferences"),
      join(profileRoot, "Secure Preferences"),
    ]) {
      if (!existsSync(file)) continue;
      const json = await readExtensionJson(file, 32 * 1024 * 1024);
      if (!json.extensions?.settings || typeof json.extensions.settings !== "object") continue;
      for (const [id, record] of Object.entries(json.extensions.settings))
        if (/^[a-p]{32}$/.test(id) && record && typeof record === "object")
          records.set(id, { record, file });
    }
    const result: InstalledExtensionSource[] = [];
    for (const [id, { record, file }] of records) {
      const builtin = [5, 10].includes(record.location) || this.options.builtinIds?.includes(id);
      const policy = [6, 7].includes(record.location) || record.was_installed_by_oem === true;
      let sourcePath: string | undefined;
      if (typeof record.path === "string" && record.path.length)
        sourcePath = isAbsolute(record.path)
          ? resolve(record.path)
          : resolve(profileRoot, "Extensions", record.path);
      // Registered manifest version is a fallback; never select the directory with the highest version number.
      if (!sourcePath && typeof record.manifest?.version === "string") {
        const base = join(profileRoot, "Extensions", id);
        if (existsSync(base)) {
          const versions = (await readdir(base, { withFileTypes: true })).filter(
            (e) =>
              e.isDirectory() &&
              (e.name === record.manifest.version ||
                e.name.startsWith(record.manifest.version + "_")),
          );
          if (versions.length === 1) sourcePath = join(base, versions[0]!.name);
        }
      }
      const candidate: InstalledExtensionCandidate = {
        itemId: randomUUID(),
        family: "chromium",
        browserExtensionId: id,
        name: record.manifest?.name ?? id,
        version: record.manifest?.version ?? "",
        enabled: record.state === undefined ? !record.disable_reasons?.length : record.state === 1,
        source: builtin
          ? "builtin"
          : sourcePath && !sourcePath.startsWith(profileRoot + sep)
            ? "external"
            : "browser",
        extractable: !builtin && !policy,
        identityMode: "unknown",
        requiresStoppedProfile: true,
        ...(builtin || policy
          ? { reasonCode: builtin ? "EXT_BUILTIN" : "EXT_POLICY_MANAGED" }
          : {}),
      };
      const item: InstalledExtensionSource = {
        candidate,
        sourcePath,
        recordDigest: digestRecord(record),
        recordFile: file,
        recordId: id,
        recordFamily: "chromium",
      };
      if (candidate.extractable) await this.inspect(item, record.manifest);
      result.push(item);
    }
    return result;
  }

  private async firefox(
    profile: Profile,
    engine: BrowserEngine,
  ): Promise<InstalledExtensionSource[]> {
    const root = this.dataDir(profile, engine),
      file = join(root, "extensions.json");
    if (!existsSync(file)) return [];
    const json = await readExtensionJson(file, 32 * 1024 * 1024);
    need(Array.isArray(json.addons), "EXT_INSTALL_RECORD_INVALID");
    const result: InstalledExtensionSource[] = [];
    for (const record of json.addons) {
      if (!record || typeof record.id !== "string") continue;
      const builtin =
        record.hidden === true ||
        /^app-(?:builtin|system)/.test(record.location ?? "") ||
        record.id === "multizen-extension-observer@local.invalid" ||
        this.options.builtinIds?.includes(record.id);
      const policy =
        record.installTelemetryInfo?.source === "enterprise-policy" ||
        record.location === "app-global";
      const temporary = record.temporarilyInstalled === true;
      const candidate: InstalledExtensionCandidate = {
        itemId: randomUUID(),
        family: "firefox",
        browserExtensionId: record.id,
        name: record.defaultLocale?.name ?? record.id,
        version: record.version ?? "",
        manifestVersion: record.manifestVersion,
        enabled: record.active === true,
        source: builtin ? "builtin" : "browser",
        identityMode: "preserved",
        requiresStoppedProfile: true,
        extractable: !builtin && !policy && !temporary && record.type === "extension",
        ...(builtin || policy || temporary || record.type !== "extension"
          ? {
              reasonCode: builtin
                ? "EXT_BUILTIN"
                : policy
                  ? "EXT_POLICY_MANAGED"
                  : temporary
                    ? "EXT_TEMPORARY_INSTALL"
                    : "EXT_TYPE_UNSUPPORTED",
            }
          : {}),
      };
      if (
        typeof record.signedState === "number" &&
        record.signedState <= 0 &&
        candidate.extractable
      ) {
        candidate.extractable = false;
        candidate.reasonCode = "EXT_SIGNATURE_UNVERIFIED";
      }
      const fallback = !/[\\/:]/.test(record.id)
        ? join(root, "extensions", record.id + ".xpi")
        : undefined;
      const sourcePath =
        typeof record.path === "string" && record.path
          ? isAbsolute(record.path)
            ? resolve(record.path)
            : resolve(root, record.path)
          : fallback;
      const item: InstalledExtensionSource = {
        candidate,
        sourcePath,
        recordDigest: digestRecord(record),
        recordFile: file,
        recordId: record.id,
        recordFamily: "firefox",
      };
      if (candidate.extractable) await this.inspect(item);
      result.push(item);
    }
    return result;
  }

  async verifySource(item: InstalledExtensionSource): Promise<void> {
    need(item.candidate.extractable && item.sourcePath && item.sourceDigest, "EXT_SOURCE_CHANGED");
    await assertNoLinks(item.sourcePath);
    const digest = (await lstat(item.sourcePath)).isDirectory()
      ? extensionTreeDigest(await listExtensionFiles(item.sourcePath))
      : await fileDigest(item.sourcePath);
    need(digest === item.sourceDigest, "EXT_SOURCE_CHANGED");
    if (item.recordFile && item.recordId) {
      const json = await readExtensionJson(item.recordFile, 32 * 1024 * 1024);
      const record =
        item.recordFamily === "firefox"
          ? json.addons?.find((e: any) => e.id === item.recordId)
          : json.extensions?.settings?.[item.recordId];
      need(record && digestRecord(record) === item.recordDigest, "EXT_SOURCE_CHANGED");
    }
  }
}

function digestRecord(record: unknown): string {
  return createHash("sha256").update(JSON.stringify(record)).digest("hex");
}
