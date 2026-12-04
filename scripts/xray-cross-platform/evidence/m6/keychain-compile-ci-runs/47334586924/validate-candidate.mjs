// Offline pure validation of preserved receipts using exact candidate Git blobs.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [sourceDirectory, evidenceDirectory] = process.argv.slice(2);
const { validateProcessLifecycleProbe } = await import(pathToFileURL(join(sourceDirectory, 'mac-keychain-compile.mjs')));
const { validateMemoryAccessProbe } = await import(pathToFileURL(join(sourceDirectory, 'keychain-fixture-contract.mjs')));
assert.equal(process.versions.node, '22.23.5');
const targets = {};
for (const platform of ['darwin-arm64', 'darwin-x64']) {
  const value = JSON.parse(await readFile(join(evidenceDirectory, platform, 'compile.json'), 'utf8'));
  assert.equal(value.status, 'PASS_NATIVE_KEYCHAIN_COMPILE_INSPECT_ONLY');
  assert.equal(value.processLifecycleProbe.directChildStatus, 'PASS_NATIVE_DIRECT_CHILD_LIFECYCLE');
  assert.equal(value.processLifecycleExecution.code, 0);
  for (const field of ['keychainCreated', 'keychainConfigurationChanged', 'keychainItemsRead']) assert.equal(value[field], false);
  validateProcessLifecycleProbe(value.processLifecycleProbe, {
    helperSha256: value.helper.binarySha256,
    uid: value.processObservation.uid,
    arch: platform.slice('darwin-'.length),
  });
  validateMemoryAccessProbe(value.memoryAccessTemplate);
  targets[platform] = {
    status: 'PASS_EXACT_CANDIDATE_PURE_VALIDATORS',
    lifecycle: 'validateProcessLifecycleProbe including validateRegisteredDescendantProbe and validateDetachedCleanupProbe',
    memory: 'validateMemoryAccessProbe',
  };
}
process.stdout.write(JSON.stringify({ nodeVersion: process.versions.node, targets }) + '\n');
