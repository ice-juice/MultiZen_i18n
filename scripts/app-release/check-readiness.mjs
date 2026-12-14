import { readFile, access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkReleaseSource, repositoryRoot } from './check-source.mjs';

/** Admission only. Xray's accepted-candidate publisher must still verify exact
 * native evidence, updater metadata and final qualification before any write. */
export async function checkReleaseReadiness(root = repositoryRoot, environment = process.env) {
  const source = await checkReleaseSource(root);
  if (environment.GITHUB_REPOSITORY && environment.GITHUB_REPOSITORY !== source.repository) throw new Error('RELEASE_REPOSITORY_MISMATCH');
  const pkg = JSON.parse(await readFile(resolve(root, 'apps/desktop/package.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version) || environment.GITHUB_REF_NAME !== `v${pkg.version}`) throw new Error('RELEASE_TAG_VERSION_MISMATCH');
  // Admission validates the committed scope; the publisher independently reads
  // the actual selected native receipts. Historical global M6 labels are not proof.
  let policy;
  try { policy = JSON.parse(await readFile(resolve(root, 'scripts/app-release/policy.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (policy) {
    const known = ['win32-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'];
    if (policy.schemaVersion !== 1 || policy.repository !== source.repository || !Array.isArray(policy.targets) || !policy.targets.length
      || new Set(policy.targets).size !== policy.targets.length || policy.targets.some(value => !known.includes(value))
      || !Number.isInteger(policy.minimumMacOS) || policy.minimumMacOS < 13) throw new Error('RELEASE_POLICY_INVALID');
    await access(resolve(root, 'scripts/xray-cross-platform/m6/publish/publish.py'));
    return { ...source, version: pkg.version, targets: policy.targets, minimumMacOS: policy.minimumMacOS,
      nativeQualificationRequired: true, publicationPerformed: false };
  }
  let progress;
  try { progress = JSON.parse(await readFile(resolve(root, 'scripts/xray-cross-platform/progress.json'), 'utf8')); }
  catch { throw new Error('XRAY_ACCEPTANCE_NOT_MERGED: merge completed Xray acceptance and its accepted-candidate release workflow first'); }
  for (const id of ['M0', 'M1', 'M2', 'M3', 'M4', 'M5', 'M6']) {
    const stage = progress.stages?.find(stage => stage.id === id);
    if (stage?.status !== 'complete' || stage.gatePassed !== true) throw new Error(`XRAY_ACCEPTANCE_INCOMPLETE: ${id}`);
  }
  if (progress.m6?.runtimeAcceptance !== true || progress.m6?.installerVersionAcceptance !== true) throw new Error('XRAY_RELEASE_QUALIFICATION_INCOMPLETE');
  await access(resolve(root, 'scripts/xray-cross-platform/m6/publish/publish.py'));
  return { ...source, version: pkg.version, publicationPerformed: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { console.log(JSON.stringify(await checkReleaseReadiness(), null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
