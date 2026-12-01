import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const repository = 'Ying-Kai-Liao/jev-browser';
const commit = 'b407745d1c670e6738118c5e11726916f02bfa5a';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const destination = resolve(root, '.jev-validation/ying/upstream');
const files = [
  'README.md', 'LICENSE', 'package.json', 'NOTES.md', 'RESULTS.md',
  'src/session.mjs', 'src/page-script.mjs', 'src/page-model.mjs', 'src/jev.mjs',
  'src/prune.mjs', 'src/webmcp.mjs', 'src/index.mjs', 'bin/jev-cost.mjs',
  ...['browser-option', 'cost', 'page', 'prune', 'scroll', 'viewport', 'webmcp'].map(name => `test/${name}.test.mjs`),
];
const manifest = { repository, commit, files: [] };
for (const file of files) {
  const response = await fetch(`https://raw.githubusercontent.com/${repository}/${commit}/${file}`);
  if (!response.ok) throw new Error(`Source download failed: ${file} HTTP ${response.status}`);
  const body = Buffer.from(await response.arrayBuffer());
  const path = resolve(destination, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body);
  manifest.files.push({ path: file, sha256: createHash('sha256').update(body).digest('hex') });
}
await writeFile(resolve(destination, '../source-manifest.json'), JSON.stringify(manifest, null, 2));
console.log(JSON.stringify({ repository, commit, files: files.length }));
