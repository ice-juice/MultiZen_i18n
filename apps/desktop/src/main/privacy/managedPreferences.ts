import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { privacyError } from "@multizen/types";

type PrefValue = string | number | boolean;
type Stored = { schemaVersion: 1; originals: Record<string, string[]> };
const MARKER = "multizen-privacy-preferences.json";
const allowed = /^(?:font\.system\.whitelist|gfx\.bundled-fonts\.activate|media\.peerconnection\.(?:enabled|ice\.(?:proxy_only|proxy_only_if_behind_proxy|proxy_only_if_pbmode))|font\.name\.(?:sans-serif|serif|monospace)\.(?:x-western|zh-CN|zh-TW|zh-HK|ja|ko))$/;
const prefKey = (line: string): string | undefined => {
  const match = line.match(/^\s*user_pref\(("(?:[^"\\]|\\.)*")\s*,\s*(?:-?\d+|true|false|"(?:[^"\\]|\\.)*")\s*\);\s*$/);
  if (!match) return undefined;
  try { return JSON.parse(match[1]!) as string; } catch { return undefined; }
};
async function readOptional(path: string): Promise<string> {
  try { return await readFile(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""; throw error; }
}
async function atomic(path: string, value: string): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, value, { encoding: "utf8", flag: "wx" });
  await rename(temp, path);
}

/** Browser is stopped. Restore only preferences previously owned by this feature,
 * then let Playwright write the new requested values. Persist the original before
 * touching prefs.js, so a cancelled/failed launch can restore on the next launch. */
export async function prepareManagedPrivacyPreferences(directory: string, requested: Record<string, PrefValue>): Promise<void> {
  const marker = join(directory, MARKER), file = join(directory, "prefs.js");
  const raw = await readOptional(marker);
  if (!raw && !Object.keys(requested).length) return;
  let stored: Stored = { schemaVersion: 1, originals: {} };
  if (raw) {
    try {
      stored = JSON.parse(raw) as Stored;
      if (stored.schemaVersion !== 1 || !stored.originals || Array.isArray(stored.originals) || typeof stored.originals !== "object") throw new Error();
      for (const [key, lines] of Object.entries(stored.originals)) {
        if (!allowed.test(key) || !Array.isArray(lines) || lines.some(line => typeof line !== "string" || prefKey(line) !== key || /[\r\n]/.test(line))) throw new Error();
      }
    } catch { throw privacyError("PRIVACY_INVALID"); }
  }
  const source = await readOptional(file);
  const lines = source.split(/\r?\n/);
  for (const key of Object.keys(requested)) {
    if (!allowed.test(key)) throw privacyError("PRIVACY_INVALID");
    if (!Object.hasOwn(stored.originals, key)) stored.originals[key] = lines.filter(line => prefKey(line) === key);
  }
  await mkdir(directory, { recursive: true });
  await atomic(marker, JSON.stringify(stored) + "\n");
  const owned = new Set(Object.keys(stored.originals));
  const restored = lines.filter(line => !owned.has(prefKey(line) ?? ""));
  for (const originals of Object.values(stored.originals)) restored.push(...originals);
  await atomic(file, restored.join("\n"));
  // Released preferences become user-owned again after restoration.
  await atomic(marker, JSON.stringify({ schemaVersion: 1, originals: Object.fromEntries(Object.entries(stored.originals).filter(([key]) => Object.hasOwn(requested, key))) }) + "\n");
}
