import { readFile, readdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { sha256 } from './assets.mjs';
import { buildFailure } from './runtime-preparation.mjs';

/** Physical files only: workspace links are covered at their actual package paths. */
export async function snapshotNativeFiles(root, exclusions = []) {
  const base = resolve(root), excluded = exclusions.map(path => resolve(path)), pending = [base], files = [];
  const omitted = path => excluded.some(directory => path === directory || path.startsWith(directory + sep));
  for (const path of excluded) {
    const suffix = relative(base, path);
    if (isAbsolute(suffix) || suffix === '..' || suffix.startsWith(`..${sep}`)) throw buildFailure('XRAY_NATIVE_SNAPSHOT_PATH_INVALID');
  }
  while (pending.length) {
    const batch = pending.splice(0, 24);
    await Promise.all(batch.map(async directory => {
      let entries;
      try { entries = await readdir(directory, { withFileTypes: true }); }
      catch (error) { if (error.code === 'ENOENT') return; throw error; }
      for (const entry of entries) {
        const path = join(directory, entry.name);
        if (entry.name === '.git' || entry.isSymbolicLink() || omitted(path)) continue;
        if (entry.isDirectory()) pending.push(path);
        else if (entry.isFile() && entry.name.endsWith('.node')) {
          try { files.push({ path: relative(base, path).split(sep).join('/'), sha256: sha256(await readFile(path)) }); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
      }
    }));
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
export function compareNativeSnapshots(before, after) {
  const oldFiles = new Map(before.map(file => [file.path, file.sha256])), newFiles = new Map(after.map(file => [file.path, file.sha256]));
  const changed = [];
  for (const [path, hash] of oldFiles) if (newFiles.get(path) !== hash) changed.push({ path, kind: newFiles.has(path) ? 'changed' : 'missing' });
  for (const path of newFiles.keys()) if (!oldFiles.has(path)) changed.push({ path, kind: 'added' });
  return changed;
}
export async function withNativeWorkspaceGuard(root, exclusions, receiptDirectory, action) {
  const before = await snapshotNativeFiles(root, exclusions);
  await writeFile(join(receiptDirectory, 'workspace-native-before.json'), `${JSON.stringify(before, null, 2)}\n`, { flag: 'wx' });
  let result;
  try { result = await action(); }
  finally {
    const after = await snapshotNativeFiles(root, exclusions), changed = compareNativeSnapshots(before, after);
    await writeFile(join(receiptDirectory, 'workspace-native-after.json'), `${JSON.stringify(after, null, 2)}\n`, { flag: 'wx' });
    await writeFile(join(receiptDirectory, 'workspace-native-guard.json'), `${JSON.stringify({ status: changed.length ? 'FAIL' : 'PASS_NATIVE_WORKSPACE_GUARD',
      scope: 'All physical .node files in this worktree, including packages; this run and output excluded',
      excluded: exclusions.map(path => relative(root, path).split(sep).join('/')), beforeCount: before.length, afterCount: after.length, changed }, null, 2)}\n`, { flag: 'wx' });
    if (changed.length) throw buildFailure('XRAY_WORKSPACE_NATIVE_CHANGED');
  }
  return { result, count: before.length };
}
