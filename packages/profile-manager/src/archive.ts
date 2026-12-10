import { createReadStream, createWriteStream, existsSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile, lstat, rename, rm } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import {
  createHash,
  randomBytes,
  randomUUID,
  scrypt as scryptCb,
  createCipheriv,
  createDecipheriv,
} from "node:crypto";
import { promisify } from "node:util";
import type { Profile, ExtensionArtifactV2 } from "@multizen/types";
import { extensionError, EXTENSION_ARTIFACT_ID } from "@multizen/types";
import { validateExtensionArtifact } from "./ExtensionLibraryRepository.js";
import { normalizeProfileExtensions } from "./ProfileManager.js";
import { networkError, networkProxyIds, networkInstanceId, normalizeVless, normalizeProfileNetwork, normalizeProxyEndpoint, defaultAutomationConfig, normalizeImportedSearchConfig } from "@multizen/types";
import type { ArchivedProxy,ArchivedXray } from "@multizen/types";
import { parseBrowserPrivacyPolicy, fingerprintIdentityError } from "@multizen/types";
import { ensureFingerprintIdentity } from "./identity.js";
import { migrateLegacyArchiveFingerprint } from "./fingerprint.js";

const scrypt = promisify(scryptCb);

const MAGIC = "MZAR";
/** v1 = profile user-data-dir only. v2 = also bundles shared-store extension
 *  code so a fresh machine gets working extensions, not dangling references. */
const VERSION = 6;
/** Archive versions this build can read. */
// v6 preserves portable fingerprint identity and immutable extension artifacts.
// The supported interchange boundary explicitly excludes the transitional v5.
const SUPPORTED_VERSIONS = new Set([1, 2, 3, 4, 6]);
/** AES-256-GCM */
const ALGO = "aes-256-gcm";
const KEY_LEN = 32;
const SALT_LEN = 16;
const IV_LEN = 12;

interface FileMeta {
  path: string;
  size: number;
  sha256: string;
}

interface BundledExtension {
  id: string;
  version: string;
  files: FileMeta[];
}
interface BundledArtifact {
  artifact: ExtensionArtifactV2;
  files: FileMeta[];
}

interface ArchiveManifest {
  xray?:ArchivedXray;
  proxies?: ArchivedProxy[];
  magic: typeof MAGIC;
  version: number;
  profile: Profile;
  files: FileMeta[];
  /** v2+: shared-store extensions bundled into the archive. Their file
   *  payloads follow the profile files in the same sequential framing. */
  extensions?: BundledExtension[];
  extensionArtifacts?: BundledArtifact[];
}

export interface ExportOptions {
  xray?:ArchivedXray;
  /** Decrypted snapshots are only serialized into the passphrase-encrypted payload. */
  proxies?: ArchivedProxy[];
  /**
   * Shared-store extension directories to bundle into the archive so importing
   * on another machine restores the extension code too (not just a reference
   * that dangles until the user re-adds it). Each entry's files are read from
   * `dir` and stored under the extension's (id, version).
   */
  extensions?: Array<{ id: string; version: string; dir: string }>;
  /** V2 immutable artifact root: contains payload/ or package.xpi. */
  extensionArtifacts?: Array<{ artifact: ExtensionArtifactV2; dir: string }>;
}

/**
 * Pack a profile (metadata + on-disk user-data-dir) into a single
 * encrypted archive file. Use a passphrase the user remembers; we don't
 * store passphrases on our servers.
 *
 * Format (v1):
 *   bytes 0..3      "MZAR" magic
 *   bytes 4..5      version (uint16 BE)
 *   bytes 6..21     salt (16 bytes)
 *   bytes 22..33    iv (12 bytes)
 *   bytes 34..N     ciphertext (manifest JSON + concatenated file contents)
 *   bytes N..N+15   GCM auth tag (16 bytes, last)
 */
export async function exportProfile(
  profile: Profile,
  passphrase: string,
  outPath: string,
  opts: ExportOptions = {},
): Promise<void> {
  parseBrowserPrivacyPolicy(profile.fingerprint.privacy);
  const network = profile.network === undefined ? undefined : normalizeProfileNetwork(profile.network);
  const proxies = validateArchiveProxies(networkProxyIds(network), opts.proxies ?? []);
  const xray=validateArchiveXray(networkInstanceId(network),opts.xray);
  const files = await collectFiles(profile.dataDir);
  const refs = normalizeProfileExtensions(profile.extensions ?? []);
  const requiredArtifacts = new Set(refs.filter(ref => ref.schemaVersion === 2).map(ref => ref.artifactId!));
  const suppliedArtifacts = opts.extensionArtifacts ?? [];
  if (new Set(suppliedArtifacts.map(a => a.artifact.artifactId)).size !== suppliedArtifacts.length
    || suppliedArtifacts.length !== requiredArtifacts.size || suppliedArtifacts.some(a => !requiredArtifacts.has(a.artifact.artifactId))) throw extensionError("EXT_ARCHIVE_DEPENDENCY_MISSING");

  // Collect bundled extensions (v2). Each extension's files are appended after
  // the profile files, in the same [len][content] framing, so import can read
  // them sequentially by walking manifest.files then manifest.extensions.
  const bundled: BundledExtension[] = [];
  const extChunks: Buffer[] = [];
  for (const ext of opts.extensions ?? []) {
    if (!refs.some(ref => ref.schemaVersion !== 2 && ref.scope === "shared" && ref.id === ext.id && ref.version === ext.version)) throw extensionError("EXT_ARCHIVE_DEPENDENCY_INVALID");
    const extFiles = await collectFiles(ext.dir);
    if (extFiles.length === 0) throw extensionError("EXT_ARTIFACT_NOT_FOUND");
    bundled.push({
      id: ext.id,
      version: ext.version,
      files: extFiles.map((f) => ({ path: f.relPath, size: f.size, sha256: f.sha256 })),
    });
    for (const f of extFiles) {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(f.size, 0);
      extChunks.push(len);
      const content = await readFile(f.absPath); verifyChecksum(f, content);
      if (content.length !== f.size) throw extensionError("EXT_SOURCE_CHANGED");
      extChunks.push(content);
    }
  }
  for (const ref of refs.filter(ref => ref.schemaVersion !== 2 && ref.scope === "shared")) {
    if (!bundled.some(entry => entry.id === ref.id && entry.version === ref.version)) throw extensionError("EXT_ARCHIVE_DEPENDENCY_MISSING");
  }

  const bundledArtifacts: BundledArtifact[] = [];
  const artifactChunks: Buffer[] = [];
  for (const supplied of suppliedArtifacts) {
    const artifact = validateExtensionArtifact(supplied.artifact);
    const artifactFiles = await collectFiles(supplied.dir);
    const metadata = artifactFiles.map(file => ({ path: file.relPath, size: file.size, sha256: file.sha256 }));
    validateArtifactFiles(artifact, metadata);
    const matching = refs.filter(ref => ref.artifactId === artifact.artifactId);
    if (matching.some(ref => ref.family !== artifact.family || ref.browserExtensionId !== artifact.browserExtensionId || ref.version !== artifact.version || ref.name !== artifact.name || ref.id !== (artifact.browserExtensionId ?? artifact.artifactId))) throw extensionError("EXT_BINDING_INVALID");
    bundledArtifacts.push({ artifact: { ...artifact, pinnedInLibrary: false }, files: metadata });
    for (const file of artifactFiles) {
      const content = await readFile(file.absPath);
      verifyChecksum(file, content);
      if (content.length !== file.size) throw extensionError("EXT_SOURCE_CHANGED");
      const len = Buffer.alloc(4); len.writeUInt32BE(content.length);
      artifactChunks.push(len, content);
    }
  }

  const manifest: ArchiveManifest = {
    xray,
    proxies,
    magic: MAGIC,
    version: VERSION,
    profile: portableProfile(network ? { ...profile, network, proxy: undefined } : profile),
    files: files.map((f) => ({ path: f.relPath, size: f.size, sha256: f.sha256 })),
    extensions: bundled.length > 0 ? bundled : undefined,
    extensionArtifacts: bundledArtifacts.length ? bundledArtifacts : undefined,
  };

  const manifestJson = Buffer.from(JSON.stringify(manifest), "utf8");
  const manifestLen = Buffer.alloc(4);
  manifestLen.writeUInt32BE(manifestJson.length, 0);

  const fileChunks: Buffer[] = [];
  for (const f of files) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(f.size, 0);
    fileChunks.push(len);
    const content = await readFile(f.absPath); verifyChecksum(f, content);
    if (content.length !== f.size) throw extensionError("EXT_SOURCE_CHANGED");
    fileChunks.push(content);
  }

  const plaintext = Buffer.concat([manifestLen, manifestJson, ...fileChunks, ...extChunks, ...artifactChunks]);

  const salt = randomBytes(SALT_LEN);
  const iv = randomBytes(IV_LEN);
  const key = (await scrypt(passphrase, salt, KEY_LEN)) as Buffer;

  const cipher = createCipheriv(ALGO, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  const header = Buffer.alloc(6);
  header.write(MAGIC, 0, 4, "ascii");
  header.writeUInt16BE(VERSION, 4);

  const out = Buffer.concat([header, salt, iv, ciphertext, tag]);
  const temporary = `${outPath}.partial-${randomUUID()}`;
  try { await writeFile(temporary, out, { flag: "wx", mode: 0o600 }); await rename(temporary, outPath); }
  finally { await rm(temporary, { force: true }).catch(() => {}); }
}

export interface ImportOptions {
  /**
   * Predicate telling whether a profile id already exists locally. When the
   * archive's original id is taken (re-importing on the same machine), the
   * restore gets a fresh id — so it lands in its OWN dataDir and never
   * overwrites the existing profile's files.
   */
  idTaken?: (id: string) => boolean;
  /**
   * Shared extension store root (`<userData>/data/extension-store`). When set,
   * v2 archives restore their bundled extensions here (under `<id>/<version>`)
   * so a fresh machine has the extension code. An existing store entry is left
   * untouched (never clobbered). When unset, bundled extensions are ignored.
   */
  extensionStoreRoot?: string;
  /** Uses the same manifest/XPI parser as normal imports. Required for V2 programs. */
  validateExtensionArtifact?: (artifact: ExtensionArtifactV2, stagedRoot: string) => Promise<void>;
}

export interface ImportedProfile extends Profile { proxyArchive?: ArchivedProxy[]; xrayArchive?:ArchivedXray; extensionArtifacts?: ExtensionArtifactV2[]; }

export async function importProfile(
  archivePath: string,
  passphrase: string,
  destProfilesRoot: string,
  opts: ImportOptions = {},
): Promise<ImportedProfile> {
  const buf = await readFile(archivePath);
  if (buf.length < 6 + SALT_LEN + IV_LEN + 16 + 4) throw new Error("Truncated MultiZen archive");
  if (buf.subarray(0, 4).toString("ascii") !== MAGIC) {
    throw new Error("Not a MultiZen archive");
  }
  const version = buf.readUInt16BE(4);
  if (!SUPPORTED_VERSIONS.has(version)) {
    throw new Error(`Unsupported archive version: ${version}`);
  }

  const salt = buf.subarray(6, 6 + SALT_LEN);
  const iv = buf.subarray(6 + SALT_LEN, 6 + SALT_LEN + IV_LEN);
  const tag = buf.subarray(buf.length - 16);
  const ciphertext = buf.subarray(6 + SALT_LEN + IV_LEN, buf.length - 16);

  const key = (await scrypt(passphrase, salt, KEY_LEN)) as Buffer;
  const decipher = createDecipheriv(ALGO, key, iv);
  decipher.setAuthTag(tag);
  let plaintext: Buffer;
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    // GCM auth failure ⇒ wrong passphrase (or a tampered/corrupt archive).
    throw new Error("Wrong passphrase or corrupted archive.");
  }

  let cursor = 0;
  if (plaintext.length < 4) throw new Error("Truncated archive manifest");
  const manifestLen = plaintext.readUInt32BE(cursor);
  cursor += 4;
  if (!manifestLen || manifestLen > 32 * 1024 * 1024 || cursor + manifestLen > plaintext.length) throw new Error("Invalid archive manifest length");
  const manifest = JSON.parse(
    plaintext.subarray(cursor, cursor + manifestLen).toString("utf8"),
  ) as ArchiveManifest;
  cursor += manifestLen;
  if (manifest.version !== version || manifest.magic !== MAGIC) throw new Error("Not a MultiZen archive");
  if (!manifest.profile || typeof manifest.profile !== "object" || !manifest.profile.fingerprint || typeof manifest.profile.fingerprint !== "object"
    || typeof manifest.profile.name !== "string" || !Array.isArray(manifest.files) || manifest.files.length > 250000) throw new Error("Invalid archive profile");
  const refs = normalizeProfileExtensions(manifest.profile.extensions ?? []);
  manifest.profile.extensions = refs;
  if (version < 6 && (manifest.extensionArtifacts !== undefined || refs.some(ref => ref.schemaVersion === 2))) throw extensionError("EXT_ARCHIVE_VERSION_INVALID");
  if (!Array.isArray(manifest.extensions ?? []) || (manifest.extensions?.length ?? 0) > 1000 || !Array.isArray(manifest.extensionArtifacts ?? []) || (manifest.extensionArtifacts?.length ?? 0) > 1000) throw extensionError("EXT_ARCHIVE_INVALID");
  parseBrowserPrivacyPolicy(manifest.profile.fingerprint?.privacy);
  if (version >= 5 && (!manifest.profile.fingerprint.identity || !manifest.profile.fingerprint.seed)) {
    throw fingerprintIdentityError("FINGERPRINT_IDENTITY_INVALID");
  }
  // Materialize legacy seed using the archive's ORIGINAL id, before resolving
  // a local collision. The imported record id is not the browser identity.
  manifest.profile.fingerprint = migrateLegacyArchiveFingerprint(manifest.profile.fingerprint, manifest.profile.id, version, manifest.profile.engine);
  if (version < 3 && (manifest.profile.network !== undefined || manifest.proxies !== undefined)) throw networkError("NETWORK_ARCHIVE_INVALID");
  const network = manifest.profile.network === undefined ? undefined : normalizeProfileNetwork(manifest.profile.network);
  const proxies = validateArchiveProxies(networkProxyIds(network), manifest.proxies ?? []);
  if(version<4&&(networkInstanceId(network)||manifest.xray))throw networkError("NETWORK_ARCHIVE_INVALID");
  const xray=validateArchiveXray(networkInstanceId(network),manifest.xray);

  // Authenticate and validate every frame before publishing any profile files.
  // Buffers are slices of authenticated plaintext, not arbitrary file-system reads.
  const readFrames = (metadata: FileMeta[]): Array<{ meta: FileMeta; content: Buffer }> => {
    if (!Array.isArray(metadata) || metadata.length > 250000) throw extensionError("EXT_ARCHIVE_INVALID");
    const paths = new Map<string, { path: string; directory: boolean }>();
    return metadata.map(raw => {
      const meta = validateFileMeta(raw);
      const parts = meta.path.split("/");
      for (let index = 1; index <= parts.length; index++) {
        const path = parts.slice(0, index).join("/"), directory = index < parts.length;
        const folded = path.normalize("NFC").toLocaleLowerCase("en-US"), previous = paths.get(folded);
        if (previous && (previous.path !== path || previous.directory !== directory || !directory)) throw extensionError("EXT_ARCHIVE_UNSAFE");
        paths.set(folded, { path, directory });
      }
      if (cursor + 4 > plaintext.length) throw new Error("Truncated archive file frame");
      const len = plaintext.readUInt32BE(cursor); cursor += 4;
      if (len !== meta.size || cursor + len > plaintext.length) throw new Error("Invalid archive file frame length");
      const content = plaintext.subarray(cursor, cursor + len); cursor += len;
      verifyChecksum(meta, content);
      return { meta, content };
    });
  };
  const profileFrames = readFrames(manifest.files);
  const legacyKeys = new Set<string>();
  const legacy = (manifest.extensions ?? []).map(entry => {
    const id = sanitizeSegment(entry.id), extVersion = sanitizeSegment(entry.version || "0"), key = `${id}\0${extVersion}`;
    if (legacyKeys.has(key)) throw extensionError("EXT_ARCHIVE_DEPENDENCY_INVALID");
    legacyKeys.add(key);
    if (!refs.some(ref => ref.schemaVersion !== 2 && ref.scope === "shared" && ref.id === entry.id && ref.version === entry.version)) throw extensionError("EXT_ARCHIVE_DEPENDENCY_INVALID");
    return { id, version: extVersion, frames: readFrames(entry.files) };
  });
  const artifactIds = new Set<string>();
  const artifacts = (manifest.extensionArtifacts ?? []).map(entry => {
    const artifact = validateExtensionArtifact(entry.artifact);
    if (artifactIds.has(artifact.artifactId)) throw extensionError("EXT_ARCHIVE_DEPENDENCY_INVALID");
    artifactIds.add(artifact.artifactId);
    const frames = readFrames(entry.files);
    validateArtifactFiles(artifact, frames.map(frame => frame.meta));
    const matching = refs.filter(ref => ref.schemaVersion === 2 && ref.artifactId === artifact.artifactId);
    if (!matching.length || matching.some(ref => ref.family !== artifact.family || ref.browserExtensionId !== artifact.browserExtensionId || ref.version !== artifact.version || ref.name !== artifact.name || ref.id !== (artifact.browserExtensionId ?? artifact.artifactId))) throw extensionError("EXT_BINDING_INVALID");
    // The source's verification is not a verification on this device/engine.
    artifact.signature = artifact.family === "firefox" ? "unverified" : "not-applicable";
    delete artifact.signatureEvidence;
    artifact.pinnedInLibrary = false;
    artifact.source = { kind: "bundle", importedAt: new Date().toISOString() };
    return { artifact, frames };
  });
  if (cursor !== plaintext.length) throw new Error("Unexpected trailing archive data");
  for (const ref of refs) {
    if (ref.schemaVersion === 2 && !artifactIds.has(ref.artifactId!)) throw extensionError("EXT_ARCHIVE_DEPENDENCY_MISSING");
    if (version >= 6 && ref.schemaVersion !== 2 && ref.scope === "shared" && !legacyKeys.has(`${ref.id}\0${ref.version || "0"}`)) throw extensionError("EXT_ARCHIVE_DEPENDENCY_MISSING");
  }
  if ((artifacts.length || legacy.length) && !opts.extensionStoreRoot) throw extensionError("EXT_ARCHIVE_STORE_REQUIRED");
  if (artifacts.length && !opts.validateExtensionArtifact) throw extensionError("EXT_ARCHIVE_VERIFIER_REQUIRED");

  // Preserve the original id when free (faithful move to another machine); mint
  // a fresh one if it's already taken here (duplicate import), OR if the
  // archive's id is not a safe path segment. The id becomes a directory name
  // (`<profilesRoot>/<id>`), so an attacker-crafted id like "" or ".." could
  // otherwise redirect the whole restore outside its own dataDir.
  const original = manifest.profile.id;
  const idUsable = typeof original === "string" && isSafeIdSegment(original) && !opts.idTaken?.(original) && !existsSync(join(destProfilesRoot, original));
  const targetId = idUsable ? original : randomUUID();
  const restored: Profile = {
    ...portableProfile(manifest.profile),
    id: targetId,
    dataDir: join(destProfilesRoot, targetId),
  };

  await mkdir(destProfilesRoot, { recursive: true });
  const profileStage = join(destProfilesRoot, `.import-profile-${randomUUID()}`);
  await mkdir(profileStage, { recursive: false });
  try {
    for (const frame of profileFrames) await writeGuarded(profileStage, frame.meta.path, frame.content);
    for (const entry of legacy) await publishFiles(join(opts.extensionStoreRoot!, entry.id, entry.version), entry.frames);
    for (const entry of artifacts) await publishFiles(join(opts.extensionStoreRoot!, "v2", entry.artifact.artifactId), entry.frames, directory => opts.validateExtensionArtifact!(entry.artifact, directory));
    // A profile is never exposed until all required programs are present.
    await rename(profileStage, restored.dataDir);
  } finally { await rm(profileStage, { recursive: true, force: true }).catch(() => {}); }

  return { ...restored, network, extensionArtifacts: artifacts.map(entry => entry.artifact), ...(version >= 3 ? { proxyArchive: proxies,xrayArchive:xray } : {}) };
}

/** The portable profile does not transfer a machine's model consent or secrets. */
function portableProfile(profile: Profile): Profile {
  const privacy = parseBrowserPrivacyPolicy(profile.fingerprint.privacy);
  const fingerprint = ensureFingerprintIdentity(profile.fingerprint, profile.id);
  if (privacy !== undefined) fingerprint.privacy = privacy;
  else delete fingerprint.privacy;
  return {
    id: profile.id,
    name: profile.name,
    notes: profile.notes,
    tags: profile.tags,
    proxy: profile.proxy,
    network: profile.network,
    fingerprint,
    extensions: profile.extensions,
    extensionsRevision: 0,
    icon: profile.icon,
    startUrl: profile.startUrl,
    ...normalizeImportedSearchConfig(profile),
    engine: profile.engine,
    dataDir: profile.dataDir,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
    lastOpenedAt: profile.lastOpenedAt,
    proxyCountry: profile.proxyCountry,
    automation: defaultAutomationConfig(),
    automationRevision: 0,
  };
}

function validateArchiveXray(id:string|undefined,value:unknown):ArchivedXray|undefined {
  if(!id){if(value!==undefined)throw networkError("NETWORK_ARCHIVE_INVALID");return;}
  const a=value as ArchivedXray;
  if(!a||!Array.isArray(a.instances)||!Array.isArray(a.nodes)||a.instances.length!==1||a.nodes.length!==1)throw networkError("NETWORK_ARCHIVE_INVALID");
  const i=a.instances[0]!,n=a.nodes[0]!;
  if(i.id!==id||i.proxyId!==n.id||typeof i.name!=="string"||!i.name.trim()||i.name.length>120)throw networkError("NETWORK_ARCHIVE_INVALID");
  const clean=normalizeVless({type:"vless",name:n.name,host:n.host,port:n.port,uuid:n.uuid,vless:n.vless});
  return {instances:[{id:i.id,name:i.name,proxyId:i.proxyId,enabled:false,revision:1}],nodes:[{...clean,id:n.id,revision:1,createdAt:"",updatedAt:""}]};
}
function validateArchiveProxies(ids: string[], value: unknown): ArchivedProxy[] {
  if (!Array.isArray(value) || value.length !== ids.length || new Set(value.map(p => p?.id)).size !== ids.length) throw networkError("NETWORK_ARCHIVE_INVALID");
  return ids.map(id => {
    const raw = value.find(p => p?.id === id);
    if (!raw || typeof raw.name !== "string" || !raw.name.trim() || raw.name.length > 120) throw networkError("NETWORK_ARCHIVE_INVALID");
    return { id, name: raw.name, endpoint: normalizeProxyEndpoint(raw.endpoint) };
  });
}

/** Throw if the content's SHA-256 doesn't match the manifest entry. */
function verifyChecksum(fileMeta: { path?: string; relPath?: string; sha256: string }, content: Buffer): void {
  const hash = createHash("sha256").update(content).digest("hex");
  if (hash !== fileMeta.sha256) {
    throw new Error(`Checksum mismatch for ${fileMeta.path ?? fileMeta.relPath}`);
  }
}

function safeRelativePath(value: unknown): string {
  if (typeof value !== "string" || !value.length || value.length > 4096 || /[\x00-\x1f:]/.test(value) || /^[\\/]/.test(value)) throw extensionError("EXT_ARCHIVE_UNSAFE");
  const path = value.replace(/\\/g, "/");
  for (const part of path.split("/")) {
    if (!part || part === "." || part === ".." || /[. ]$/.test(part) || /[<>"|?*]/.test(part) || /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)) throw extensionError("EXT_ARCHIVE_UNSAFE");
  }
  return path;
}

function validateFileMeta(raw: FileMeta): FileMeta {
  if (!raw || !Number.isSafeInteger(raw.size) || raw.size < 0 || raw.size > 0xffffffff || typeof raw.sha256 !== "string" || !EXTENSION_ARTIFACT_ID.test(raw.sha256)) throw extensionError("EXT_ARCHIVE_INVALID");
  return { path: safeRelativePath(raw.path), size: raw.size, sha256: raw.sha256 };
}

/** Must match desktop ExtensionFiles.extensionTreeDigest exactly. */
function treeDigest(files: FileMeta[]): string {
  const hash = createHash("sha256").update("multizen-extension-tree-v1\0", "utf8");
  for (const file of [...files].sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
    const path = Buffer.from(file.path, "utf8"), prefix = Buffer.alloc(12);
    prefix.writeUInt32BE(path.length, 0); prefix.writeBigUInt64BE(BigInt(file.size), 4);
    hash.update(prefix).update(path).update(Buffer.from(file.sha256, "hex"));
  }
  return hash.digest("hex");
}

function validateArtifactFiles(artifact: ExtensionArtifactV2, rawFiles: FileMeta[]): void {
  const files = rawFiles.map(validateFileMeta);
  if (artifact.normalizationVersion !== 1 || !files.length || files.length > 20000) throw extensionError("EXT_ARCHIVE_INVALID");
  if ((artifact.family === "chromium" && files.some(file => file.size > 100 * 1024 * 1024)) || files.reduce((sum, file) => sum + file.size, 0) > 150 * 1024 * 1024) throw extensionError("EXT_LIMIT_EXCEEDED");
  const names = new Set(files.map(file => file.path.normalize("NFC").toLocaleLowerCase("en-US")));
  if (names.size !== files.length) throw extensionError("EXT_ARCHIVE_UNSAFE");
  if (artifact.family === "firefox") {
    if (files.length !== 1 || files[0]!.path !== "package.xpi" || files[0]!.sha256 !== artifact.digest) throw extensionError("EXT_CONTENT_CONFLICT");
  } else {
    if (!files.some(file => file.path === "payload/manifest.json") || files.some(file => !file.path.startsWith("payload/"))) throw extensionError("EXT_ARCHIVE_INVALID");
    const payload = files.map(file => ({ ...file, path: file.path.slice(8) }));
    if (payload.reduce((sum,file) => sum + file.size, 0) !== artifact.unpackedBytes || treeDigest(payload) !== artifact.digest) throw extensionError("EXT_CONTENT_CONFLICT");
  }
}

async function assertNoSymlinkAncestors(path: string): Promise<void> {
  for (let current = resolve(path);;) {
    try { if ((await lstat(current)).isSymbolicLink()) throw extensionError("EXT_ARCHIVE_UNSAFE"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const parent = resolve(current, ".."); if (parent === current) break; current = parent;
  }
}

async function matchingFiles(root: string, expected: FileMeta[]): Promise<boolean> {
  await assertNoSymlinkAncestors(root);
  const actual = await collectFiles(root);
  if (actual.length !== expected.length) return false;
  const indexed = new Map(actual.map(file => [file.relPath, file]));
  return expected.every(file => { const found = indexed.get(file.path); return found?.size === file.size && found.sha256 === file.sha256; });
}

async function publishFiles(target: string, frames: Array<{ meta: FileMeta; content: Buffer }>, validate?: (root: string) => Promise<void>): Promise<void> {
  await assertNoSymlinkAncestors(target);
  await mkdir(resolve(target, ".."), { recursive: true });
  const stage = `${target}.import-${randomUUID()}`;
  await mkdir(stage, { recursive: false });
  try {
    for (const frame of frames) await writeGuarded(stage, frame.meta.path, frame.content);
    await validate?.(stage);
    if (!(await matchingFiles(stage, frames.map(frame => frame.meta)))) throw extensionError("EXT_SOURCE_CHANGED");
    if (existsSync(target)) {
      if (!(await matchingFiles(target, frames.map(frame => frame.meta)))) throw extensionError("EXT_CONTENT_CONFLICT");
      return;
    }
    try { await rename(stage, target); }
    catch (error) {
      if (!existsSync(target)) throw error;
      if (!(await matchingFiles(target, frames.map(frame => frame.meta)))) throw extensionError("EXT_CONTENT_CONFLICT");
    }
  } finally { await rm(stage, { recursive: true, force: true }).catch(() => {}); }
}

/**
 * Write `content` to `relPath` inside `baseDir`, refusing any path that escapes
 * baseDir. Compare against `base + sep` so a sibling sharing the prefix can't
 * slip through, and reject the base itself as a file target.
 */
async function writeGuarded(baseDir: string, relPath: string, content: Buffer): Promise<void> {
  relPath = safeRelativePath(relPath);
  const base = resolve(baseDir);
  const absPath = resolve(base, relPath);
  // Reject the base itself as a file target AND anything outside it. `base + sep`
  // stops a sibling sharing the prefix (…/<id>-evil) from slipping through.
  if (absPath === base || !absPath.startsWith(base + sep)) {
    throw new Error(`Refusing path-traversal entry: ${relPath}`);
  }
  await mkdir(join(absPath, ".."), { recursive: true });
  await writeFile(absPath, content, { flag: "wx", mode: 0o600 });
}

/**
 * A store path segment (extension id / version) taken from an untrusted archive
 * becomes a directory name, so reject anything that isn't a plain segment —
 * "", ".", "..", or containing a separator would let a crafted archive escape
 * the store root.
 */
function sanitizeSegment(seg: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(seg) || seg === "." || seg === "..") {
    throw new Error(`Refusing unsafe extension path segment: ${seg}`);
  }
  return seg;
}

/**
 * A profile id is used verbatim as a directory name, so restrict it to a plain
 * single path segment (uuids qualify). Rejects "", ".", "..", and anything with
 * a path separator — the values that would let a crafted archive escape its
 * dataDir.
 */
function isSafeIdSegment(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) && id !== "." && id !== "..";
}

interface CollectedFile {
  absPath: string;
  relPath: string;
  size: number;
  sha256: string;
}

async function collectFiles(root: string): Promise<CollectedFile[]> {
  const out: CollectedFile[] = [];
  try { await lstat(root); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  async function walk(dir: string): Promise<void> {
    if ((await lstat(dir)).isSymbolicLink()) throw extensionError("EXT_ARCHIVE_UNSAFE");
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const abs = join(dir, e.name);
      if (e.isSymbolicLink() || (await lstat(abs)).isSymbolicLink()) throw extensionError("EXT_ARCHIVE_UNSAFE");
      if (e.isDirectory()) {
        await walk(abs);
      } else if (e.isFile()) {
        const stat = statSync(abs);
        const sha = await fileSha256(abs);
        out.push({
          absPath: abs,
          relPath: safeRelativePath(relative(root, abs)),
          size: stat.size,
          sha256: sha,
        });
      }
    }
  }
  await walk(root);
  out.sort((a,b) => a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0);
  return out;
}

function fileSha256(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

// Suppress unused-import warning for createWriteStream (kept for potential streaming variant)
void createWriteStream;
