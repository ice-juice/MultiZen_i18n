/** Admit a fresh, native fault VM against the original two-architecture gate. */
import assert from 'node:assert/strict';
import {readFile, realpath, rename} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {bindSources, digest} from './mac-keychain-compile.mjs';
import {inspectFaultPackage, privateBytes} from './keychain-fault-admission.mjs';
import {decodeK2aArchive} from './keychain-fault-archive.mjs';
import {validateExport, RELEASE_WORKFLOW} from './keychain-fault-intake.mjs';
import {validateFaultContext} from './keychain-fault-contract.mjs';

const here = dirname(fileURLToPath(import.meta.url));

export async function admitFrozenPackages(context) {
  validateFaultContext(context);
  assert.equal(process.env.M6_KEYCHAIN_VALIDATION, 'fault');
  assert.equal(process.env.GITHUB_EVENT_NAME, 'workflow_dispatch');
  assert.equal(process.env.GITHUB_WORKFLOW_REF?.split('@')[0], 'ice-juice/MultiZen_i18n/.github/workflows/release-fault.yml');
  const intake = join(here, '.runtime/keychain-fault-admission', context.sourceCommit);
  const manifest = JSON.parse(await privateBytes(join(intake, 'admission.json')));
  assert.equal(manifest.apiRun.path, RELEASE_WORKFLOW);
  assert.equal(manifest.apiRun.head_branch, process.env.GITHUB_REF_NAME);
  assert.equal(manifest.prerequisiteRunId, process.env.M6_KEYCHAIN_PREREQUISITE_RUN_ID);
  assert.equal(manifest.prerequisiteRunAttempt, process.env.FROZEN_ATTEMPT);
  const frozenProducer = {...context, runId:manifest.prerequisiteRunId, runAttempt:manifest.prerequisiteRunAttempt};
  const bytes = await privateBytes(join(intake, context.platformKey + '.zip'), 24 * 1024 * 1024);
  assert.equal(digest(bytes), manifest.artifacts[context.platformKey].sha256);
  const producer = validateExport(await decodeK2aArchive(bytes), frozenProducer);
  const {receiptSha256, sourceSha256} = producer.config;
  assert.deepEqual(await bindSources(Object.keys(sourceSha256), context), sourceSha256);
  const bundles = [];
  for (const {role, inventorySha256} of producer.config.bundles) {
    assert.ok(['A','B','D'].includes(role));
    const bundle = join(here, '.runtime/frozen-apps', context.platformKey, role, 'MultiZen.app');
    assert.equal(await realpath(bundle), bundle);
    const row = {role, bundle, inventorySha256, executable:join(bundle,'Contents/MacOS/MultiZen')};
    await inspectFaultPackage(row, {context, receiptSha256, frozenProducer}, here);
    bundles.push(row);
  }
  return {bundles, receiptSha256, priorSources:sourceSha256, frozenProducer,
    diagnostics:{producer:frozenProducer, verifiedInventoryCount:bundles.length}};
}

export async function preserveNormal(context) {
  const normal = join(here, 'evidence/keychain-fixture', context.platformKey);
  const proof = JSON.parse(await privateBytes(join(normal,'k2a-proof/proof.json')));
  assert.equal(proof.status, 'PASS_EXPORTED_NORMAL_K2A');
  for (const [key,value] of Object.entries(context)) assert.equal(proof[key], value);
  for (const name of ['fixture.json','environment.json','recovery.json']) {
    assert.equal(digest(await readFile(join(normal,name))), proof.originals[name]);
  }
  // Preserve every original, including failures. The business entry requires
  // a fresh evidence directory and creates an unrelated private lease.
  await rename(normal, normal + '-normal-' + context.runAttempt);
}
