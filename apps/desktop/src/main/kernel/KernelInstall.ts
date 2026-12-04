import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { BrowserEngine } from "@multizen/types";
import { kernelError, validKernelPath } from "./KernelPackage";

const JOURNAL = ".kernel-import-journal.json";
interface ImportJournal { schema: 1; engine: BrowserEngine; target: string; stage: string; backup: string; marker?: Record<string, unknown>; }
const idPattern = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const stagePattern = new RegExp(`^\\.kernel-import-${idPattern}$`);
const backupPattern = new RegExp(`^\\.kernel-backup-${idPattern}$`);

export async function atomicKernelJson(path: string, value: unknown): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  const file = await open(temporary, "wx", 0o600);
  try { await file.writeFile(JSON.stringify(value)); await file.sync(); }
  finally { await file.close(); }
  try { await rename(temporary, path); }
  catch (error) { await rm(temporary, { force: true }).catch(() => {}); throw error; }
}
async function existsDirectory(path: string): Promise<boolean> {
  try { const info = await lstat(path); if (!info.isDirectory() || info.isSymbolicLink()) throw kernelError("KERNEL_INSTALL_PATH_INVALID"); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
function validateJournal(record: ImportJournal, engine: BrowserEngine): void {
  if (record.schema !== 1 || record.engine !== engine || !stagePattern.test(record.stage) || !backupPattern.test(record.backup)
      || !(engine === "camoufox" ? record.target === "camoufox" && record.marker === undefined : /^\d+(?:\.\d+){3,4}$/.test(record.target))) throw kernelError("KERNEL_RECOVERY_FAILED");
  if (engine === "cloakbrowser" && (!record.marker || record.marker.version !== record.target || !validKernelPath(record.marker.binaryRelative)
    || typeof record.marker.offlinePackage !== "boolean")) throw kernelError("KERNEL_RECOVERY_FAILED");
}

/** Recovery is bounded to our owned sibling directories and fixed marker.
 * A renamed, fully validated new tree is completed; otherwise restore the old.
 * No user profile directory or arbitrary journal path is ever followed. */
export async function recoverKernelImport(root: string, engine: BrowserEngine): Promise<void> {
  const journalPath = join(root, JOURNAL);
  let record: ImportJournal;
  try {
    const info = await lstat(journalPath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 16 * 1024) throw kernelError("KERNEL_RECOVERY_FAILED");
    record = JSON.parse(await readFile(journalPath, "utf8"));
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw kernelError("KERNEL_RECOVERY_FAILED"); }
  validateJournal(record, engine);
  const target = join(root, record.target), stage = join(root, record.stage), backup = join(root, record.backup);
  const [hasTarget, hasStage, hasBackup] = await Promise.all([existsDirectory(target), existsDirectory(stage), existsDirectory(backup)]);
  if (hasTarget && !hasStage) {
    if (record.marker) await atomicKernelJson(join(root, "current.json"), record.marker);
  } else if (!hasTarget && hasBackup) await rename(backup, target);
  else if (hasTarget && hasBackup && hasStage) throw kernelError("KERNEL_RECOVERY_FAILED");
  await rm(journalPath, { force: true });
  // Cleanup is best-effort only after the live installation is consistent.
  await rm(stage, { recursive: true, force: true }).catch(() => {});
  await rm(backup, { recursive: true, force: true }).catch(() => {});
}

/** All callers hold the bootstrap's maintenance guard and have excluded live
 * or launching environments. The old tree remains until marker commit. */
export async function installKernelDirectory(root: string, engine: BrowserEngine, targetName: string, stage: string, marker?: Record<string, unknown>): Promise<void> {
  if (dirname(stage) !== root || !stagePattern.test(basename(stage))) throw kernelError("KERNEL_INSTALL_PATH_INVALID");
  const record: ImportJournal = { schema: 1, engine, target: targetName, stage: basename(stage), backup: `.kernel-backup-${randomUUID()}`, ...(marker ? { marker } : {}) };
  validateJournal(record, engine); await mkdir(root, { recursive: true });
  await recoverKernelImport(root, engine);
  const target = join(root, targetName), backup = join(root, record.backup);
  const hadTarget = await existsDirectory(target);
  if (!await existsDirectory(stage)) throw kernelError("KERNEL_INSTALL_PATH_INVALID");
  await atomicKernelJson(join(root, JOURNAL), record);
  let oldMoved = false, newMoved = false;
  try {
    if (hadTarget) { await rename(target, backup); oldMoved = true; }
    await rename(stage, target); newMoved = true;
    if (marker) await atomicKernelJson(join(root, "current.json"), marker);
  } catch (error) {
    // Move the rejected new tree back into its owned staging directory, then
    // restore the untouched old tree. A rollback failure retains the journal.
    try {
      if (newMoved) await rename(target, stage);
      if (oldMoved) await rename(backup, target);
      await rm(join(root, JOURNAL), { force: true });
    } catch { throw kernelError("KERNEL_RECOVERY_FAILED"); }
    throw error;
  }
  // If cleanup fails, leave the completed journal for idempotent recovery.
  await rm(join(root, JOURNAL), { force: true }).catch(() => {});
  await rm(backup, { recursive: true, force: true }).catch(() => {});
}
