import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Validate the application source contract; never contacts or writes GitHub. */
export async function checkReleaseSource(root = repositoryRoot) {
  const read = path => readFile(resolve(root, path), 'utf8');
  const source = JSON.parse(await read('apps/desktop/src/shared/releaseSource.json'));
  if (source.provider !== 'github' || source.owner !== 'ice-juice' || source.repo !== 'MultiZen_i18n'
      || source.private !== false || source.channel !== 'latest') throw new Error('APPLICATION_RELEASE_SOURCE_MISMATCH');
  const repository = `${source.owner}/${source.repo}`;
  const url = `https://github.com/${repository}`;
  for (const path of ['package.json', 'apps/desktop/package.json']) {
    const pkg = JSON.parse(await read(path));
    if (pkg.repository?.url !== `${url}.git` || pkg.homepage !== url) throw new Error(`PACKAGE_RELEASE_SOURCE_MISMATCH: ${path}`);
  }
  const builder = await read('apps/desktop/electron-builder.yml');
  // Inspect the top-level publish mapping only. No network or npm dependencies
  // are needed for the early workflow gate; a full YAML parse is tested too.
  const section = builder.match(/^publish:\s*\r?\n((?:[ \t]+[^\n]*(?:\n|$))*)/m)?.[1] ?? '';
  for (const [key, value] of Object.entries({ provider: 'github', owner: source.owner, repo: source.repo, releaseType: 'draft' })) {
    const values = [...section.matchAll(new RegExp(`^  ${key}:\\s*([^\\r\\n]+)`, 'gm'))];
    if (values.length !== 1 || values[0][1].trim() !== value) throw new Error(`BUILDER_RELEASE_SOURCE_MISMATCH: ${key}`);
  }
  for (const path of ['README.md', 'services/telemetry-ingest/README.md', 'scripts/release-notes.sh']) {
    const text = await read(path);
    if (/multizenteam\/(?:multizen-browser|multizen)|getmultizen\.com\/install\.sh/.test(text)) throw new Error(`LEGACY_APPLICATION_DOWNLOAD_SOURCE: ${path}`);
  }
  if (!(await read('scripts/release-notes.sh')).includes(`REPO="${repository}"`)) throw new Error('RELEASE_NOTES_REPOSITORY_MISMATCH');
  return { repository, releases: `${url}/releases`, channel: source.channel };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { console.log(JSON.stringify(await checkReleaseSource(), null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
