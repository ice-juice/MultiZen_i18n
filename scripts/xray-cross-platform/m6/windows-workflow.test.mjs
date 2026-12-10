import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const require = createRequire(new URL('../../../apps/desktop/package.json', import.meta.url));
const yaml = require('js-yaml');
const workflow = yaml.load(readFileSync(new URL('../../../.github/workflows/xray-product.yml', import.meta.url), 'utf8'));
const job = workflow.jobs.product;
const selection = job.steps.find(step => step.name === 'Validate fixed Keychain workflow selection before native work');
const selectionCode = selection.run.split("<<'PY'\n")[1].split('\nPY')[0];
const environment = {
  TARGET_SCOPE: 'windows-x64', PRODUCT_PLATFORM: 'win32-x64', M6_KEYCHAIN_VALIDATION: 'gate',
  REQUESTED_KEYCHAIN_VALIDATION: 'gate', BUSINESS_INCLUDE_WINDOWS: 'false', REQUIRE_RELEASE_RECEIPT: 'false',
  M6_KEYCHAIN_FAULT_CASE: 'KF01-owner-after-seal', M6_KEYCHAIN_PREREQUISITE_RUN_ID: '', M6_KEYCHAIN_FAULT_RUN_IDS: '',
  WORKFLOW_EVENT: 'workflow_dispatch', WORKFLOW_REF_NAME: 'frozen-candidate', WORKFLOW_REF: 'refs/heads/frozen-candidate',
  WORKFLOW_CREATED: 'false',
};
function selectionResult(overrides = {}) {
  return spawnSync(process.env.PRODUCT_PYTHON || 'python', ['-c', selectionCode], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, ...environment, ...overrides },
  });
}
function matrix(inputs) {
  const expression = job.strategy.matrix.include.slice(3, -2).replaceAll('fromJSON(', 'JSON.parse(');
  // Evaluate only this committed workflow expression with explicit fixture inputs.
  return new Function('inputs', `return (${expression});`)(inputs);
}

test('default dispatch/call and existing Mac fault/business/release matrices keep their targets', () => {
  for (const event of ['workflow_dispatch', 'workflow_call']) assert.equal(workflow.on[event].inputs.target_scope.default, 'default');
  assert.deepEqual(matrix({}).map(row => row.platform), ['darwin-arm64', 'darwin-x64', 'win32-x64']);
  for (const mode of ['fault', 'business']) {
    assert.deepEqual(matrix({ mac_keychain_validation: mode }).map(row => row.platform), ['darwin-arm64', 'darwin-x64']);
  }
  assert.equal(matrix({ mac_keychain_validation: 'business', business_include_windows: true }).length, 3);
  assert.deepEqual(matrix({ target_scope: 'windows-x64' }), [{ os: 'windows-latest', platform: 'win32-x64', machine: 'AMD64' }]);
});

test('the actual pre-build selector accepts isolated Windows gate and rejects conflicting inputs', () => {
  let result = selectionResult(); assert.equal(result.status, 0, result.stderr || String(result.error));
  for (const overrides of [
    { TARGET_SCOPE: 'unknown' }, { PRODUCT_PLATFORM: 'darwin-arm64' },
    { M6_KEYCHAIN_VALIDATION: 'fault', REQUESTED_KEYCHAIN_VALIDATION: 'fault' },
    { M6_KEYCHAIN_VALIDATION: 'business', REQUESTED_KEYCHAIN_VALIDATION: 'business' },
    { REQUESTED_KEYCHAIN_VALIDATION: 'business' }, { BUSINESS_INCLUDE_WINDOWS: 'true' },
    { M6_KEYCHAIN_PREREQUISITE_RUN_ID: '123' }, { M6_KEYCHAIN_FAULT_RUN_IDS: '1,2,3,4' },
    { M6_KEYCHAIN_FAULT_CASE: 'KF04-owner-and-guardian' },
  ]) { result = selectionResult(overrides); assert.notEqual(result.status, 0, JSON.stringify(overrides)); }
});

test('Windows completion requires API, receipt, independent review and successful artifact upload', () => {
  const last = job.steps.at(-1);
  assert.match(last.if, /inputs\.target_scope == 'windows-x64'/);
  assert.match(last.if, /inputs\.require_release_receipt == true/);
  for (const [key, id] of [['API_OUTCOME','native_api'], ['RECEIPT_OUTCOME','native_receipt'],
    ['UPLOAD_OUTCOME','native_upload'], ['WINDOWS_REVIEW_OUTCOME','windows_m6_review']]) {
    assert.equal(last.env[key], '${{ steps.' + id + '.outcome }}');
    assert.match(last.run, new RegExp('test "\\$' + key + '" = success'));
    assert.ok(job.steps.some(step => step.id === id));
  }
  assert.match(job.steps.find(step => step.id === 'windows_m6_review').run, /review-windows\.py/);
  assert.equal(workflow.permissions.contents, 'read');
  assert.equal(workflow.permissions.actions, 'read');
});

test('the push wrapper accepts only the newly created exact candidate branch and calls the same product workflow', () => {
  const wrapper = yaml.load(readFileSync(new URL('../../../.github/workflows/xray-windows-m6.yml', import.meta.url), 'utf8'));
  assert.deepEqual(wrapper.on.push.branches, ['ci/windows-m6/**']);
  assert.match(wrapper.jobs.select.if, /github\.event\.created == true/);
  assert.match(wrapper.jobs.select.if, /github\.event\.deleted == false/);
  assert.equal(wrapper.jobs.verify.uses, './.github/workflows/xray-product.yml');
  assert.deepEqual(wrapper.jobs.verify.with, { target_scope: 'windows-x64', mac_keychain_validation: 'gate', require_release_receipt: true });
  const code = wrapper.jobs.select.steps[0].run.split("<<'PY'\n")[1].split('\nPY')[0];
  const sha = 'a'.repeat(64);
  const env = { ...process.env, CANDIDATE_REPOSITORY: 'ice-juice/MultiZen_i18n', CANDIDATE_SHA: sha, EVENT_SHA: sha, CANDIDATE_REF: 'ci/windows-m6/' + sha };
  for (const overrides of [{}, { CANDIDATE_REF: 'ci/windows-m6/moving' }, { EVENT_SHA: 'b'.repeat(64) }, { CANDIDATE_REPOSITORY: 'other/repo' }]) {
    const result = spawnSync(process.env.PRODUCT_PYTHON || 'python', ['-c', code], { env: { ...env, ...overrides }, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status === 0, Object.keys(overrides).length === 0, result.stderr);
  }
});
