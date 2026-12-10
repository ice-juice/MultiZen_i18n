import type { BrowserEngine, ExtensionConfig } from "./index.js";

export type ExtensionFamily = "chromium" | "firefox";
export type ExtensionIdentityMode = "preserved" | "new-identity" | "path-dependent" | "unknown";
export type ExtensionSignature = "verified" | "unverified" | "invalid" | "not-applicable";
export type ExtensionArtifactFormat = "chromium-directory" | "firefox-xpi";
export type ExtensionSourceKind = "profile" | "file" | "folder" | "web-store" | "bundle";

export interface ExtensionArtifactV2 {
  schemaVersion: 2;
  /** Content address, not the browser extension ID. Lowercase SHA-256. */
  artifactId: string;
  family: ExtensionFamily;
  name: string;
  version: string;
  manifestVersion: number;
  browserExtensionId?: string;
  sourceBrowserExtensionId?: string;
  identityMode: ExtensionIdentityMode;
  format: ExtensionArtifactFormat;
  digest: string;
  sourcePackageDigest?: string;
  normalizationVersion: number;
  unpackedBytes: number;
  signature: ExtensionSignature;
  /** A signature verdict is only verified when accompanied by native evidence. */
  signatureEvidence?: { verifier: string; engineVersion: string; checkedAt: string };
  requirements: {
    minEngineVersion?: string;
    maxEngineVersion?: string;
    nativeMessaging: boolean;
  };
  pinnedInLibrary: boolean;
  source: { kind: ExtensionSourceKind; importedAt: string };
}

export type ExtensionArtifact = ExtensionArtifactV2;

/** Kept structurally compatible with the legacy per-profile extension DTO. */
export interface ProfileExtensionBindingV2 extends ExtensionConfig {
  schemaVersion: 2;
  artifactId: string;
  bindingId: string;
  family: ExtensionFamily;
  browserExtensionId?: string;
  scope: "shared";
}

export interface ProfileExtensionState {
  revision: number;
  bindings: ExtensionConfig[];
}

export interface ExtensionLibraryEntry extends ExtensionArtifactV2 {
  referenceCount: number;
  profileIds: string[];
  /** For failures detected by a library integrity scan, never a claimed runtime status. */
  integrity?: "valid" | "missing" | "invalid" | "unverified";
  reasonCode?: string;
}

export type ExtensionRuntimeState = "pending" | "pending-restart" | "loaded" | "disabled" | "failed" | "unverified";
export interface ExtensionRuntimeItem {
  id?: string;
  bindingId?: string;
  artifactId?: string;
  browserExtensionId?: string;
  name: string;
  expectedVersion: string;
  actualVersion?: string;
  actualId?: string;
  state: ExtensionRuntimeState;
  reasonCode?: string;
}
export interface ExtensionRuntimeReport {
  profileId: string;
  engine: BrowserEngine;
  engineVersion?: string;
  runSessionId?: string;
  checkedAt: string;
  state: ExtensionRuntimeState;
  items: ExtensionRuntimeItem[];
}
export type ExtensionRuntimeStatus = ExtensionRuntimeReport;

export interface InstalledExtensionCandidate {
  itemId: string;
  family: ExtensionFamily;
  name: string;
  version: string;
  manifestVersion?: number;
  browserExtensionId?: string;
  artifactId?: string;
  source: "managed" | "browser" | "external" | "builtin";
  enabled: boolean;
  extractable: boolean;
  identityMode: ExtensionIdentityMode;
  reasonCode?: string;
  requiresStoppedProfile?: boolean;
  nativeMessaging?: boolean;
}
export interface ExtensionScanResult {
  scanId: string;
  profileId: string;
  engine: BrowserEngine;
  profileRunning: boolean;
  scannedAt: string;
  items: InstalledExtensionCandidate[];
}

export type ExtensionApplyStatus = "ready" | "pending-verification" | "already-installed" | "conflict" | "incompatible" | "native-conflict" | "busy";
export interface ExtensionApplyPreviewRow {
  profileId: string;
  profileName: string;
  artifactId: string;
  artifactName: string;
  targetEngine: BrowserEngine;
  expectedRevision: number;
  running: boolean;
  status: ExtensionApplyStatus;
  currentVersion?: string;
  requestedVersion: string;
  existingBindingId?: string;
  existingEnabled?: boolean;
  allowedActions?: ExtensionApplyAction[];
  reasonCode?: string;
}
export interface ExtensionApplyPreview {
  previewId: string;
  createdAt: string;
  rows: ExtensionApplyPreviewRow[];
}
export type ExtensionApplyAction = "add" | "replace" | "enable" | "skip";
export interface ExtensionApplyInput {
  operationId: string;
  previewId: string;
  decisions: Array<{ profileId: string; artifactId: string; action: ExtensionApplyAction }>;
}

export type ExtensionJobKind = "extract" | "import" | "export" | "apply" | "migrate";
export type ExtensionJobState = "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
export type ExtensionJobItemState = "queued" | "running" | "pending-restart" | "pending" | "loaded" | "skipped" | "failed" | "cancelled";
export interface ExtensionJobItem {
  itemId: string;
  profileId?: string;
  artifactId?: string;
  name?: string;
  state: ExtensionJobItemState;
  reasonCode?: string;
  message?: string;
}
export interface ExtensionJob {
  jobId: string;
  operationId: string;
  kind: ExtensionJobKind;
  state: ExtensionJobState;
  createdAt: string;
  updatedAt: string;
  items: ExtensionJobItem[];
  artifactIds: string[];
  cancelRequested: boolean;
  reasonCode?: string;
  /** Local operation output, never included in portable extension bundles. */
  outputPath?: string;
  /** Validated resume/rollback data stays in the host process, not arbitrary browser state. */
  checkpoint?: Record<string, unknown>;
}

export interface ExtensionExtractInput {
  operationId: string;
  scanId: string;
  itemIds: string[];
  allowNewIdentity?: boolean;
  pin?: boolean;
}
export interface ExtensionExportInput {
  operationId: string;
  artifactIds?: string[];
  scanId?: string;
  itemIds?: string[];
  format: "zip" | "xpi" | "mzext";
  allowNewIdentity?: boolean;
}
export interface ExtensionImportOptions {
  family?: ExtensionFamily;
  allowNewIdentity?: boolean;
}
export interface ExtensionLibraryQuery {
  family?: ExtensionFamily;
  search?: string;
  offset?: number;
  limit?: number;
}
export interface ExtensionLease {
  leaseId: string;
  kind: "draft" | "runtime" | "job" | "rollback";
  ownerId: string;
  artifactIds: string[];
  createdAt: string;
  expiresAt?: string;
}
export interface ExtensionDraft {
  leaseId: string;
  expiresAt: string;
  extensions: ProfileExtensionBindingV2[];
}

/** The UI-facing additions to the existing `window.multizen.extensions` bridge. */
export interface ExtensionManagementApi {
  libraryList(query?: ExtensionLibraryQuery): Promise<ExtensionLibraryEntry[]>;
  scanInstalled(profileId: string): Promise<ExtensionScanResult>;
  extract(input: ExtensionExtractInput): Promise<ExtensionJob>;
  importFile(options?: ExtensionImportOptions): Promise<ExtensionArtifactV2[]>;
  importFolder(options?: ExtensionImportOptions): Promise<ExtensionArtifactV2[]>;
  exportItems(input: ExtensionExportInput): Promise<ExtensionJob | null>;
  previewApply(artifactIds: string[], profileIds: string[]): Promise<ExtensionApplyPreview>;
  apply(input: ExtensionApplyInput): Promise<ExtensionJob>;
  jobStatus(jobId: string): Promise<ExtensionJob | null>;
  listJobs(query?: { profileId?: string }): Promise<ExtensionJob[]>;
  cancelJob(jobId: string): Promise<ExtensionJob | null>;
  revealOutput(jobId: string): Promise<void>;
  runtimeStatus(profileId: string): Promise<ExtensionRuntimeReport>;
  unpinLibraryEntry(artifactId: string): Promise<ExtensionLibraryEntry | null>;
  prepareBindings(artifactIds: string[], leaseId?: string): Promise<ExtensionDraft>;
  releaseDraft(leaseId: string): Promise<void>;
  renewDraft(leaseId: string): Promise<ExtensionDraft>;
  onJobChanged(callback: (job: ExtensionJob) => void): () => void;
  onRuntimeChanged(callback: (report: ExtensionRuntimeReport) => void): () => void;
}

export const EXTENSION_ARTIFACT_ID = /^[a-f0-9]{64}$/;
export function extensionError(code: string, message = code): Error & { code: string; errorCode: string } {
  return Object.assign(new Error(message), { code, errorCode: code });
}
export function extensionFamilyForEngine(engine: BrowserEngine): ExtensionFamily {
  return engine === "camoufox" ? "firefox" : "chromium";
}
export function isV2Extension(value: ExtensionConfig): value is ProfileExtensionBindingV2 {
  return value.schemaVersion === 2;
}
