import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import type { BrowserEngine, KernelTransferResult, KernelTransferStatus } from "@multizen/types";
import type { EngineRegistry } from "../engineRegistry";
import { assertKernelCompatibility, createKernelPackage, kernelError, readKernelPackage, type KernelManifest } from "./KernelPackage";

export class KernelTransferService extends EventEmitter {
  private readonly statuses = new Map<BrowserEngine, KernelTransferStatus>();
  constructor(private readonly registry: EngineRegistry, private readonly inUse: (engine: BrowserEngine) => boolean,
    private readonly imported?: (engine: BrowserEngine) => void) { super(); }
  status(engine: BrowserEngine): KernelTransferStatus { return this.statuses.get(engine) ?? { kind: "idle" }; }
  private set(engine: BrowserEngine, status: KernelTransferStatus): void { this.statuses.set(engine, status); this.emit("status", { engine, status }); }
  private progress(engine: BrowserEngine, kind: "exporting" | "importing", phase: "reading" | "packing" | "validating") {
    let previous = 0;
    return (completedBytes: number, totalBytes: number) => {
      const now = Date.now(); if (now - previous < 150 && (totalBytes === 0 || completedBytes !== totalBytes)) return;
      previous = now; this.set(engine, { kind, phase, completedBytes, totalBytes });
    };
  }
  async export(engine: BrowserEngine, destination: string): Promise<KernelTransferResult> {
    const reading = this.progress(engine, "exporting", "reading");
    const packing = this.progress(engine, "exporting", "packing");
    return this.run(engine, async () => {
      this.set(engine, { kind: "exporting", phase: "reading", completedBytes: 0, totalBytes: 0 });
      const installation = await this.registry.get(engine).offlineInstallation();
      if (!installation) throw kernelError("KERNEL_NOT_INSTALLED");
      await createKernelPackage(installation, destination, (completed, total) => {
        (total ? packing : reading)(completed, total);
      });
      this.set(engine, { kind: "exported", version: installation.version, fileName: basename(destination) });
      return { cancelled: false, version: installation.version };
    });
  }
  async import(engine: BrowserEngine, source: string, confirm: (manifest: KernelManifest) => Promise<boolean>): Promise<KernelTransferResult> {
    return this.run(engine, async () => {
      if (this.inUse(engine)) throw kernelError("KERNEL_IN_USE");
      const bootstrap = this.registry.get(engine);
      this.set(engine, { kind: "importing", phase: "reading", completedBytes: 0, totalBytes: 0 });
      const manifest = await readKernelPackage(source);
      assertKernelCompatibility(manifest, engine); bootstrap.validateOfflineManifest(manifest);
      this.set(engine, { kind: "importing", phase: "confirming", completedBytes: 0, totalBytes: 0 });
      if (!await confirm(manifest)) { this.set(engine, { kind: "idle" }); return { cancelled: true }; }
      const root = bootstrap.offlineStorageRoot(); await mkdir(root, { recursive: true });
      const stage = join(root, `.kernel-import-${randomUUID()}`); await mkdir(stage, { mode: 0o700 });
      try {
        this.set(engine, { kind: "importing", phase: "validating", completedBytes: 0, totalBytes: 0 });
        await readKernelPackage(source, stage, manifest, this.progress(engine, "importing", "validating"));
        if (this.inUse(engine)) throw kernelError("KERNEL_IN_USE");
        this.set(engine, { kind: "importing", phase: "installing", completedBytes: 0, totalBytes: 0 });
        await bootstrap.installOffline(stage, manifest);
        this.imported?.(engine);
        this.set(engine, { kind: "imported", version: manifest.version });
        return { cancelled: false, version: manifest.version };
      } finally { await rm(stage, { recursive: true, force: true }).catch(() => {}); }
    });
  }
  private async run(engine: BrowserEngine, action: () => Promise<KernelTransferResult>): Promise<KernelTransferResult> {
    // Concurrent rejected callers must not overwrite the active operation's UI.
    if (this.registry.get(engine).isOfflineBusy()) throw kernelError("KERNEL_BUSY");
    try { return await this.registry.get(engine).withOfflineOperation(action); }
    catch (error) {
      const code = error && typeof error === "object" && "errorCode" in error && typeof error.errorCode === "string" ? error.errorCode : "KERNEL_TRANSFER_FAILED";
      this.set(engine, { kind: "error", errorCode: code }); throw Object.assign(error instanceof Error ? error : new Error(String(error)), { errorCode: code });
    }
  }
}
