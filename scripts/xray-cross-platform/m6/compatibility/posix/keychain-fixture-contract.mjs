/** Acceptance for the separately named, preprovisioned native Keychain scenario. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
export const SCENARIO = 'm6-macos-preprovisioned-private-keychain-v1';
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const stable = value => JSON.stringify(value, (_, entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
  ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a<b?-1:a>b?1:0)) : entry);
const sorted = values => [...values].sort();
const hex = (value, max = 65536) => typeof value === 'string' && value.length > 0 && value.length <= max && /^(?:[0-9a-f]{2})+$/.test(value);

export function validateIdentities(identities) {
  assert.deepEqual(identities.map(x => x.role), ['A', 'B', 'D']);
  for (const row of identities) {
    assert.equal(row.signatureValid, true); assert.equal(row.adHoc, true);
    assert.equal(row.identifier, 'com.multizen.desktop'); assert.match(row.cdhash, /^[0-9a-f]{40}$/);
    assert.ok(hex(row.requirementHex));
    assert.equal(row.requirementSha256, sha256(Buffer.from(row.requirementHex, 'hex')));
    // Deliberately only accept the actual single native slice; no general requirement parser.
    assert.equal(row.requirementText, `cdhash H"${row.cdhash}"`, 'DR_MUST_BIND_EXACT_NATIVE_CDHASH');
    assert.ok(row.bundle.startsWith('/') && row.bundle.endsWith('.app'));
  }
  assert.equal(new Set(identities.map(x => x.cdhash)).size, 3, 'A_B_D_CODE_IDENTITIES_MUST_BE_DISTINCT');
}

/** The C observer serializes public CSSM lists, never password data. */
function validateAclShape(acl, identities, partitionRequired) {
  validateIdentities(identities);
  const wanted = sorted(identities.map(x => x.requirementHex));
  function word(slot, expected) { assert.deepEqual(slot, { word: expected }); }
  function prompt(subject) {
    assert.equal(subject.kind, 'PROMPT'); assert.equal(subject.slots.length, 3);
    assert.ok(hex(subject.slots[1].data, 64)); assert.ok(hex(subject.slots[2].data, 4096));
  }
  function threshold(subject, owner = false) {
    assert.equal(subject.kind, 'THRESHOLD'); const slots = subject.slots;
    word(slots[1], 1); word(slots[2], owner ? 1 : wanted.length + 1);
    assert.equal(slots.length, (owner ? 1 : wanted.length + 1) + 3);
    prompt(slots.at(-1).list);
    const requirements = [];
    for (const slot of slots.slice(3, -1)) {
      const code = slot.list; assert.equal(code.kind, 'CODE_SIGNATURE'); assert.equal(code.slots.length, 5);
      assert.equal(code.requirementValid, true); assert.equal(code.signatureTypeSupported, true); assert.ok(hex(code.slots[2].data, 40));
      assert.equal(code.slots[2].data.length, 40); assert.ok(hex(code.slots[3].data, 8192));
      assert.ok(hex(code.slots[4].data)); requirements.push(code.slots[4].data);
    }
    assert.deepEqual(sorted(requirements), owner ? [] : wanted, 'STORED_DR_SET_CHANGED');
  }
  assert.equal(acl.owner.delegate, false); threshold(acl.owner.subject, true);
  assert.ok(Array.isArray(acl.entries) && (partitionRequired?acl.entries.length>=2&&acl.entries.length<=3:acl.entries.length===1));
  const decrypt = acl.entries.filter(x => stable(x.authorizations) === stable(['DECRYPT']));
  assert.equal(decrypt.length, 1); assert.equal(decrypt[0].delegate, false); threshold(decrypt[0].subject);
  const partition = acl.entries.filter(x => stable(x.authorizations) === stable(['PARTITION_ID']));
  assert.equal(partition.length,partitionRequired?1:0);
  if(partitionRequired) {
    assert.equal(partition[0].delegate,false);assert.equal(partition[0].subject.kind,'PARTITION');
    assert.deepEqual(Object.keys(partition[0].subject.payload).sort(),['Partitions']);
    assert.deepEqual(sorted(partition[0].subject.payload.Partitions),sorted(identities.map(x=>'cdhash:'+x.cdhash)));
  }
  for (const entry of acl.entries) {
    assert.equal(entry.delegate, false); assert.equal(entry.authorizations.length, 1);
    assert.ok(['DECRYPT', 'PARTITION_ID', 'INTEGRITY'].includes(entry.authorizations[0]), 'UNEXPECTED_ACL_RIGHT');
    if (entry.authorizations[0] === 'INTEGRITY') {
      assert.equal(entry.subject.kind, 'INTEGRITY'); assert.ok(hex(entry.subject.slots.at(-1).data, 256));
    }
  }
}

export function validateAcl(acl,identities) {return validateAclShape(acl,identities,true);}
export function validateTransitionAudit(audit, identities, config) {
  validateIdentities(identities);validateAcl(audit.acl,identities);
  assert.equal(audit.passwordDataRead,false);assert.equal(audit.itemCount,1);assert.equal(audit.legacyItemCount,0);
  assert.equal(audit.service,'MultiZen Safe Storage');assert.equal(audit.account,'MultiZen Key');assert.equal(audit.label,config.label);
  assert.equal(audit.keychain.path,config.keychainPath);assert.equal(audit.keychain.apiPath,config.keychainPath);
  assert.equal(audit.keychain.uid,config.uid);assert.equal(audit.keychain.mode,0o600);
  assert.match(audit.persistentReferenceSha256,/^[a-f0-9]{64}$/);
}
function validateTemplateShape(value,products) {
  assert.equal(value.status,products?'PASS_EXACT_NATIVE_ACCESS_TEMPLATE':'PASS_MEMORY_ACCESS_TEMPLATE_ONLY');
  assert.equal(value.productIdentitiesTested,products);assert.equal(value.keychainCreated,false);
  for(const key of ['ownerUnchanged','unlimitedEncryptRemoved','decryptOnly','exactPartitionList'])assert.equal(value[key],true);
  assert.equal(value.initialComponents.length,3);assert.deepEqual(value.initialComponents.map(x=>x.index).sort(),[0,1,2]);
  const rows=Object.fromEntries(value.initialComponents.map(x=>[x.role,x]));assert.deepEqual(Object.keys(rows).sort(),['limited','owner','remove-encrypt']);
  for(const [role,count,nil,mask]of [['owner',0,false,1],['remove-encrypt',0,true,2],['limited',3,false,252]]) {
    const row=rows[role];assert.equal(row.appCount,count);assert.equal(row.appsNull,nil);assert.equal(row.rightsMask,mask);assert.equal(row.promptFlags,0);
  }
}
export function validateAccessTemplate(value,identities) {
  validateTemplateShape(value,true);assert.equal(value.acl.entries.length,2);validateAclShape(value.acl,identities,true);
  assert.deepEqual(sorted(value.partitionIds),sorted(identities.map(x=>'cdhash:'+x.cdhash)));
}
export function validateMemoryAccessProbe(value) {
  validateTemplateShape(value,false);
  assert.equal(value.acl.owner.delegate,false);assert.equal(value.acl.owner.subject.kind,'THRESHOLD');
  assert.deepEqual(value.acl.owner.subject.slots.slice(1,3),[{word:1},{word:1}]);assert.equal(value.acl.owner.subject.slots.length,4);
  assert.equal(value.acl.owner.subject.slots[3].list.kind,'PROMPT');assert.equal(value.acl.entries.length,2);
  const decrypt=value.acl.entries.filter(x=>stable(x.authorizations)===stable(['DECRYPT']));assert.equal(decrypt.length,1);
  const entry=decrypt[0];assert.equal(entry.delegate,false);assert.equal(entry.subject.kind,'THRESHOLD');
  assert.deepEqual(entry.subject.slots.slice(1,3),[{word:1},{word:4}]);assert.equal(entry.subject.slots.length,7);
  const requirements=[];for(const row of entry.subject.slots.slice(3,6)) {
    assert.equal(row.list.kind,'CODE_SIGNATURE');assert.equal(row.list.signatureTypeSupported,true);assert.equal(row.list.requirementValid,true);
    assert.equal(row.list.slots.length,5);assert.ok(hex(row.list.slots[4].data));requirements.push(row.list.slots[4].data);
  }
  assert.equal(new Set(requirements).size,1,'MEMORY_PROBE_MUST_USE_ONLY_ITS_EXPLICIT_SELF_REFERENCE');assert.equal(entry.subject.slots[6].list.kind,'PROMPT');
  assert.match(value.selfCdhash,/^[a-f0-9]{40}$/);assert.deepEqual(value.partitionIds,['cdhash:'+value.selfCdhash]);
  const partition=value.acl.entries.filter(x=>stable(x.authorizations)===stable(['PARTITION_ID']));assert.equal(partition.length,1);
  assert.equal(partition[0].delegate,false);assert.equal(partition[0].subject.kind,'PARTITION');
  assert.deepEqual(partition[0].subject.payload,{Partitions:value.partitionIds});
  return {status:value.status,productIdentitiesTested:false,keychainCreated:false};
}
export function validateSelection(snapshot, original, privatePath) {
  assert.deepEqual(snapshot.dynamic, []); assert.deepEqual(snapshot.common, original.common); assert.deepEqual(snapshot.system, original.system);
  assert.equal(snapshot.user.length, 1); assert.equal(snapshot.user[0].path, privatePath);
  assert.deepEqual(snapshot.userDefault, snapshot.user[0]); assert.deepEqual(snapshot.effectiveDefault, snapshot.user[0]);
  assert.deepEqual(snapshot.effective, [...snapshot.user, ...snapshot.common]);
}
export function validateAudit(audit, identities, original, privatePath, label) {
  assert.equal(audit.passwordDataRead, false); assert.equal(audit.itemCount, 1);
  assert.equal(audit.service, 'MultiZen Safe Storage'); assert.equal(audit.account, 'MultiZen Key'); assert.equal(audit.label, label);
  assert.equal(audit.legacyItemCount, 0); assert.equal(audit.keychain.path, privatePath);
  assert.equal(audit.nativeSettings.noTimeout, true); assert.equal(audit.nativeSettings.lockOnSleep, false);
  assert.equal(audit.nativeSettings.exitCode, 0); assert.match(audit.nativeSettings.rawTextSha256,/^[a-f0-9]{64}$/);
  assert.deepEqual(audit.firstMatchKeychain, audit.keychain); validateSelection(audit.snapshot, original, privatePath);
  validateAcl(audit.acl, identities);
}
export function sealedPolicy(audit) {
  // Integrity bookkeeping may legitimately change; never demand whole-file byte equality.
  return { service: audit.service, account: audit.account, label: audit.label, keychain: audit.keychain,
    ...(audit.persistentReferenceSha256===undefined?{}:{persistentReferenceSha256:audit.persistentReferenceSha256}),
    firstMatchKeychain: audit.firstMatchKeychain, snapshot: audit.snapshot, owner: audit.acl.owner,
    entries: audit.acl.entries.filter(x => x.authorizations[0] !== 'INTEGRITY'), nativeSettings: audit.nativeSettings,
    itemCount: audit.itemCount, legacyItemCount: audit.legacyItemCount };
}
export function validateFinal(report) {
  assert.equal(report.scenario, SCENARIO); assert.equal(report.preprovisionedBeforeBusiness, true);
  for (const name of ['applicationFirstSystemItemCreateCovered', 'existingLoginItemUpgradeCovered', 'developerIdNoPromptCovered']) assert.equal(report[name], false);
  validateIdentities(report.identities); assert.equal(report.nativeGate.status, 'PASS_NATIVE_FIXTURE_GATE');
  validateAudit(report.sealedAudit, report.identities, report.originalKeychainConfiguration,
    report.sealedAudit.keychain.path, report.sealedAudit.label);
  assert.deepEqual(report.nativeGate.probes.map(x => x.role), ['A', 'B', 'D', 'A']);
  for (const probe of report.nativeGate.probes) {
    assert.equal(probe.status, 'PASS_REAL_SAFESTORAGE'); assert.equal(probe.cleanup.confirmed, true);
    assert.equal(probe.requestCount, 1); assert.equal(probe.mockKeychain, false); assert.equal(probe.passwordStorePresent, false);
  }
  assert.equal(report.nativeGate.denied.returnedBytes, 0); assert.equal(report.nativeGate.denied.status, 'PASS_UNAUTHORIZED_READ_DENIED');
  assert.equal(report.policyUnchangedWhileSealed, true); assert.deepEqual(report.cleanupErrors, []);
  assert.equal(report.cleanup.restoreVerified, true); assert.equal(report.cleanup.privateKeychainDeletionVerified, true);
  assert.equal(report.cleanup.allOwnedActorsStopped, true); assert.equal(report.cleanup.guardianObservedCompletion, true);
  assert.deepEqual(report.cleanup.restoredConfiguration, report.originalKeychainConfiguration);
  assert.equal(report.guardianEvidence.status, 'PASS_INDEPENDENT_RESTORE_OBSERVATION');
  assert.equal(report.guardianEvidence.cleanup.restoreVerified, true); assert.equal(report.guardianEvidence.cleanup.privateKeychainDeletionVerified, true);
  assert.deepEqual(report.guardianEvidence.cleanup.restoredConfiguration, report.originalKeychainConfiguration);
  if (report.mode === 'business') {
    assert.deepEqual(report.business.map(x => x.name), ['roundtrip', 'disabled']);
    assert.ok(report.business.every(x => x.exitCode === 0 && x.fixtureHooksVerified === true));
  } else assert.equal(report.mode, 'gate');
}
