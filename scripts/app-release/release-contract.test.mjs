import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { checkReleaseSource, repositoryRoot } from './check-source.mjs';
import { checkReleaseReadiness } from './check-readiness.mjs';
const require = createRequire(join(repositoryRoot, 'apps/desktop/package.json'));
const yaml = require('js-yaml');

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'multizen-release-source-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const path of ['package.json', 'apps/desktop/package.json', 'apps/desktop/src/shared/releaseSource.json', 'apps/desktop/electron-builder.yml', 'README.md', 'services/telemetry-ingest/README.md', 'scripts/release-notes.sh']) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), await readFile(join(repositoryRoot, path)));
  }
  const version = JSON.parse(await readFile(join(root, 'apps/desktop/package.json'), 'utf8')).version;
  return { root, environment: { GITHUB_REPOSITORY: 'ice-juice/MultiZen_i18n', GITHUB_REF_NAME: `v${version}` } };
}
async function progress(root, complete) {
  const value = { stages: ['M0', 'M1', 'M2', 'M3', 'M4', 'M5', 'M6'].map(id => ({ id, status: complete || id !== 'M6' ? 'complete' : 'in_progress', gatePassed: complete || id !== 'M6' })), m6: { runtimeAcceptance: complete, installerVersionAcceptance: complete } };
  const path = join(root, 'scripts/xray-cross-platform/progress.json');
  await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify(value));
  return value;
}

test('runtime source, packaged provider, project links and release notes agree', async () => {
  assert.equal((await checkReleaseSource()).repository, 'ice-juice/MultiZen_i18n');
  const config = yaml.load(await readFile(join(repositoryRoot, 'apps/desktop/electron-builder.yml'), 'utf8'));
  assert.deepEqual(config.publish, { provider: 'github', owner: 'ice-juice', repo: 'MultiZen_i18n', releaseType: 'draft' });
});
test('stale packaged or installation sources fail the source check', async t => {
  const { root } = await fixture(t);
  const builderPath = join(root, 'apps/desktop/electron-builder.yml');
  const original = await readFile(builderPath, 'utf8');
  await writeFile(builderPath, original.replace('owner: ice-juice', 'owner: another-owner'));
  await assert.rejects(checkReleaseSource(root), /BUILDER_RELEASE_SOURCE_MISMATCH/);
  await writeFile(builderPath, original);
  await writeFile(join(root, 'README.md'), 'https://github.com/multizenteam/multizen-browser/releases/latest');
  await assert.rejects(checkReleaseSource(root), /LEGACY_APPLICATION_DOWNLOAD_SOURCE/);
});
test('missing or unfinished Xray acceptance prevents release admission', async t => {
  const { root, environment } = await fixture(t);
  await assert.rejects(checkReleaseReadiness(root, environment), /XRAY_ACCEPTANCE_NOT_MERGED/);
  await progress(root, false);
  await assert.rejects(checkReleaseReadiness(root, environment), /XRAY_ACCEPTANCE_INCOMPLETE: M6/);
});
test('completed stage labels cannot substitute for native and installer acceptance', async t => {
  const { root, environment } = await fixture(t);
  const value = await progress(root, true); value.m6.installerVersionAcceptance = false;
  await writeFile(join(root, 'scripts/xray-cross-platform/progress.json'), JSON.stringify(value));
  await assert.rejects(checkReleaseReadiness(root, environment), /XRAY_RELEASE_QUALIFICATION_INCOMPLETE/);
});
test('admission rejects a different repository or mismatched version tag', async t => {
  const { root, environment } = await fixture(t);
  await assert.rejects(checkReleaseReadiness(root, { ...environment, GITHUB_REPOSITORY: 'another/repo' }), /RELEASE_REPOSITORY_MISMATCH/);
  await assert.rejects(checkReleaseReadiness(root, { ...environment, GITHUB_REF_NAME: 'v99.0.0' }), /RELEASE_TAG_VERSION_MISMATCH/);
});
test('a fully admitted fixture still performs no publication and requires the accepted-candidate publisher', async t => {
  const { root, environment } = await fixture(t); await progress(root, true);
  await assert.rejects(checkReleaseReadiness(root, environment), /ENOENT/);
  const publisher = join(root, 'scripts/xray-cross-platform/m6/publish/publish.py');
  await mkdir(dirname(publisher), { recursive: true }); await writeFile(publisher, '# test fixture, not executed');
  assert.equal((await checkReleaseReadiness(root, environment)).publicationPerformed, false);
});
test('current workflow and public build commands cannot publish a premature release', async () => {
  const workflow = yaml.load(await readFile(join(repositoryRoot, '.github/workflows/release.yml'), 'utf8'));
  assert.equal(workflow.permissions.contents, 'read');
  const steps = workflow.jobs.admission.steps;
  assert.equal(workflow.jobs.preflight.needs, 'admission');
  assert.ok(steps.some(step => step.run === 'node scripts/app-release/check-source.mjs'));
  assert.ok(steps.some(step => step.run === 'node scripts/app-release/check-readiness.mjs'));
  const pkg = JSON.parse(await readFile(join(repositoryRoot, 'apps/desktop/package.json'), 'utf8'));
  for (const name of ['build', 'build:mac', 'build:win', 'build:linux']) assert.match(pkg.scripts[name], /--publish never$/);
  for (const [name, command] of Object.entries(pkg.scripts)) if (name.endsWith(':publish')) assert.equal(command, 'node ../../scripts/app-release/direct-publish-disabled.mjs');
  const result = spawnSync(process.execPath, [join(repositoryRoot, 'scripts/app-release/direct-publish-disabled.mjs')], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 1); assert.match(result.stderr, /accepted artifacts/);
});
