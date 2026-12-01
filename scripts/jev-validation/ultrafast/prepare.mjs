import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).map((v, i, a) =>
  v.startsWith('--') ? [v.slice(2), a[i + 1]] : null).filter(Boolean));
assert.ok(args.output, 'Required: --output <owned upstream cache directory>');
const manifest = JSON.parse(await readFile(resolve(here, 'upstream-manifest.json'), 'utf8'));
const target = resolve(args.output);
for (const entry of manifest.files) {
  const bytes = args.cache
    ? await readFile(resolve(args.cache, entry.path))
    : await fetch(`https://raw.githubusercontent.com/${manifest.repository}/${manifest.commit}/${entry.path}`)
      .then(async response => { if (!response.ok) throw Error(`Source download ${response.status}: ${entry.path}`); return Buffer.from(await response.arrayBuffer()); });
  assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256, `Source hash mismatch: ${entry.path}`);
  const destination = resolve(target, entry.path);
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, bytes);
}
console.log(JSON.stringify({ repository: manifest.repository, commit: manifest.commit, verifiedFiles: manifest.files.length }));
