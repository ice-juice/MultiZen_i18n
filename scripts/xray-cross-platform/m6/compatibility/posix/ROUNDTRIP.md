# Native Mac A → B → A → B runner

`run-macos-roundtrip.mjs` is an independent same-job runner for the two Mac
targets. It is implemented but has not run on a native Mac. Its unit/contract
tests and SQLite fixtures are not application compatibility evidence. Existing
Mac A preparation, Windows compatibility files and workflows are unchanged.

The runner requires the **same current job and attempt** to have produced a
successful `posix/evidence/ci/<target>/gate.json`, its exact genuine A build
receipt and the accepted M4 B candidate. It rereads the package hashes and actual
contents before launching. The native hosted Node must be 22.23.5; current HEAD,
all verifier source bytes, platform and CI identity must match. The new runner
and its helpers must be committed in that validation candidate before execution.

After the complete M4 and Mac A preparation gates, run from the checkout root:

```sh
node scripts/xray-cross-platform/m6/compatibility/posix/run-macos-roundtrip.mjs \
  --output "scripts/xray-cross-platform/m6/compatibility/posix/evidence/roundtrip/$PRODUCT_PLATFORM/roundtrip.json"
```

Keep `PRODUCT_PHASE=m4`, `GITHUB_JOB=product`, the existing `PRODUCT_PYTHON`, and
the same native account/HOME. No token is passed to this step. No workflow has
yet been modified to invoke it. Integration should add this command only after
the genuine A gate succeeds, retain the failed report as well as successful
reports, and upload only `roundtrip.json` (maximum 8 MiB) and the sibling raw
`environment.json`. The latter is written after current source and same-job
identities are verified, before any application launch, and is bound by its hash
in the roundtrip report. The existing
Mac A collector intentionally does not accept arbitrary roundtrip files in its
preparation directory. The new runner's root report already carries current
`sourceCommit`, `platformKey`, `runId`, `runAttempt` and committed `sourceSha256`;
a downloaded-artifact index can use the unmodified sibling environment for the
existing generic source binder. A partial early-failure report without an
environment does not establish source binding.

For integration, add a Mac-only test step for the commands in the checks
section, then a Mac-only runner step (suggested step timeout: 25 minutes), both
after `steps.mac_a_gate.outcome == 'success'`. Keep the existing Mac A steps and
upload unchanged. An explicit `!cancelled()` evidence-upload step may retain the
two named files after the runner has started, including failure. Name that
artifact `xray-m6-mac-roundtrip-<target>-<attempt>`, use 14-day retention and do
not glob `.runtime`, userData or package folders. This is an integration checklist;
the owner of `xray-product.yml` has not yet applied it.

## Reused interfaces

- Existing `inputs.mjs` supplies `stableState` and ASAR metadata reading.
- Existing M4 support supplies product/runtime inspection, exact process identity,
  application/core capture, stop observation and identity-scoped forced cleanup.
- Existing `xray-app-peers.mjs` and `networkServers.ts` supply the real VLESS/Reality
  peer, owned servers and authenticated SOCKS proxy. Authentication must succeed
  before that fixture records the accepted CONNECT target.
- Existing `process-observer.c` supplies read-only exact-PID executable and parent/
  child observation on macOS. It is compiled unchanged into the owned run folder.
- Existing `uiErrorCode` interprets the application's public error envelope, and
  the existing credential-free child-environment helper strips token/Git injection.

There is no copied Windows top-level loop or replacement application IPC.
`invokePublic` dispatches only a fixed list of already exposed
`window.multizen` methods. Package inspection and account/safeStorage observation
do not expose or replace a private application service. B's native host is used
only as an external read-only PID observer and to launch an independent controlled
test peer; it is never copied into A.

## Actual four-stage requirements

1. **A-create-unsupported:** use public IPC to create one encrypted VLESS node,
   two disabled instances, an authenticated SOCKS proxy and one ordinary profile.
   Preflight and an explicit enable attempt must return
   `XRAY_PLATFORM_UNSUPPORTED`. The ordinary route must authenticate and reach
   the controlled HTTPS origin; no Xray route is manufactured for A.
2. **B-enable-and-save:** first read A's unchanged stable data. Enable the saved
   instance, create Xray/chain/application profiles and select the instance for
   application traffic through public APIs. Verify all four saved routes using
   real `network.testSaved` traffic, including the VLESS peer and SOCKS auth where
   those routes require them. The other instance stays disabled.
3. **A-unsupported-rollback:** reopen the identical A and identical userData.
   Enabled intent, nodes, profiles, revisions, selected application instance and
   profile references must remain unchanged. Preflight/enable must reject as
   unsupported. Xray/chain/app route probes must return `XRAY_NOT_READY` with
   zero origin, VLESS-front and authenticated-exit target increments. Each
   rejection observation includes a bounded 250 ms window after the IPC response
   to catch queued loopback work; it is not an unbounded network audit. The ordinary
   route must still authenticate successfully. At least three exact owned-process
   observations must find no application-owned Xray runtime.
4. **B-restore-and-authenticate:** reopen the identical B without creating or
   replacing any node, credential, profile or setting. Preserve the configured
   state, restore a fresh runtime generation and successfully exercise all four
   saved routes with their existing credentials again.

Every launch checks the real executable, version, Electron/ABI, native architecture,
UID/EUID/HOME and `safeStorage.isEncryptionAvailable()`. Only one fresh owner-marked
userData is created. A single initial preference file disables unrelated automatic
updates, bootstrap, telemetry and startup registration; all business data uses
public APIs, and the preference file is never rewritten between stages. No database
is reset, edited, restored or migrated by the harness.

The same independent VLESS peer and a 1024-byte echo witness must survive every
stage. Successful B stages require observed host/core/guardian roles. Each stage
closes the application normally, observes all captured application descendants
and runtime roles stopped, and confirms owned listener ports can be rebound.
Failure cleanup may signal only captured PID/start identities; a forced close
or unknown cleanup outcome cannot earn a passing stage. Complete A and B bundle
inventories are checked before/after launches and again on exit.

These are application/data compatibility probes through the public network service.
They do not launch profile browser engines, test DMG/ZIP replacement semantics or
certify Gatekeeper, notarization or Developer ID trust. The Mac application trust
boundary remains the explicitly validated ad-hoc builds.

## Optional-to-the-general-contract ciphertext evidence used in this scenario

`ciphertext-snapshot.py` exports `snapshot(database, ids)` and provides:

```sh
python3 -B scripts/xray-cross-platform/m6/compatibility/posix/ciphertext-snapshot.py \
  --database '<owned-userData>/data/profiles.db' \
  --ids '<saved-VLESS-node-id>' '<saved-ordinary-proxy-id>' \
  --output '<new-owned-report.json>'
```

The caller must first prove all recorded application and runtime actors exited.
The helper requires an ordinary canonical database and sidecars, refuses any
nonempty WAL/rollback journal, and opens SQLite with `mode=ro&immutable=1` and
`query_only`. It queries only the selected `proxy_catalog.secret` blobs and
returns IDs, protocols, lengths and SHA256 values. It emits neither ciphertext
nor plaintext and performs no decryption. Database/sidecar bytes, identity, mode
and timestamps must remain identical during the read. Unknown state causes a
failure, never a checkpoint, repair or reset.

The runner compares those encrypted-column digests across its four clean closes
because **this specific scenario does not edit credentials or call a credential
replacement API after the first A stage**, and the audited persistence code has
no intended re-encryption transition. This is supplementary evidence, not a
general requirement that compatible versions can never re-encrypt a credential.
The main acceptance remains actual authenticated traffic, stable references,
unsupported/fail-closed outcomes and independent cleanup.

The returned schema is:

```json
{
  "status": "PASS_READ_ONLY_CIPHERTEXT_SNAPSHOT",
  "credentials": [{"id": "...", "protocol": "vless", "bytes": 64, "ciphertextSha256": "..."}],
  "databaseFiles": [],
  "databaseUnchangedDuringRead": true,
  "decryptionExecuted": false
}
```

`databaseFiles` contains the before/after-verified file metadata and whole-file
hashes. Whole database hashes may legitimately change **between** application
stages; only the two encrypted credential columns are compared across stages.
The standalone helper can also be called by a Windows B-D-B harness after its
own process cleanup; it does not impose any Windows package or lifecycle model.

## Current checks and delivery boundary

```sh
node --test scripts/xray-cross-platform/m6/compatibility/posix/roundtrip-contract.test.mjs
node --check scripts/xray-cross-platform/m6/compatibility/posix/run-macos-roundtrip.mjs
python3 -B -m unittest discover -s scripts/xray-cross-platform/m6/compatibility/posix -p test_ciphertext.py -v
```

Six JavaScript contract/entry tests and four SQLite fixture tests pass locally. They
reject missing traffic, wrong errors, hidden upstream attempts, lost enabled intent
or references, a reused generation, missing/forced cleanup, changed accounts,
replaced witnesses and unexpected credential rewrites in this no-edit scenario.
The four-stage native Mac runner itself remains **NOT_EXECUTED** until a new
same-job candidate is committed, integrated and run. The already successful
Mac ARM A preparation on 0bd81e3 does not change that status.

## First native roundtrip feedback and bounded follow-up

Run `47151034795`, candidate `c5a75471c34ba8676cdbc670ab7a20672a39d1158e6ff6244519cb739bdde287`,
executed both native Mac targets. Both genuinely launched A, obtained the first
window and observed the public bridge. Both then timed out at the original
combined `actual-runtime-account-storage` probe, before any fixture node/profile
creation. Normal close also timed out; saved owned actors were ultimately
observed stopped after forced cleanup. Intel additionally retained an individual
`PRODUCT_APPLICATION_IDENTITY_UNOBSERVABLE` observation. Both runs remain FAIL;
neither established credential interoperability or a completed four-stage cycle.

The follow-up separates pure account/runtime identity from a single native
`safeStorage.isEncryptionAvailable()` request. Original spawnargs and independently
read Electron command-line switches must both exclude `use-mock-keychain` and any
forced `password-store`. A timeout leaves availability null/unknown, records FAIL,
and is never automatically retried. A known unresponsive main skips another
normal-close request and proceeds to bounded owned cleanup; normal-exit outcome,
the forced-cleanup attempt and final independent stop observations remain separate.

Read-only diagnostics run on failure: `/usr/bin/sample` targets only the saved
PID/start/executable, with identity checked before and after; it samples call
stacks for one second and retains at most 64 KiB, never heap memory. A small
`CGWindowListCopyWindowInfo` helper records only visible windows belonging to the
owned application or a fixed authentication-agent allowlist. Titles can be
redacted/unavailable by macOS. It takes no screenshots, requests no permissions,
uses no accessibility automation and clicks nothing. `security` is restricted
to `list-keychains -d user`, `default-keychain -d user` and `show-keychain-info`;
there are no item/password reads, unlocks or configuration changes.

The existing M0 policy remains binding: CI uses its normal account Keychain, and
unavailable storage or an unanswered access prompt must remain a failure. The
Keychain-ACL explanation is still a hypothesis pending the separated probe and
native stack/window evidence. Playwright 1.60's generic loader contains mock/basic
switches, but its launcher injects that loader only without `executablePath`; this
runner passes a packaged executable explicitly. The new actual-switch observations
verify the executed path instead of treating the unused loader constants as proof.

Follow-up local checks:

```sh
node --test scripts/xray-cross-platform/m6/compatibility/posix/roundtrip-contract.test.mjs \
  scripts/xray-cross-platform/m6/compatibility/posix/mac-storage-diagnostics.test.mjs
```

The native CoreGraphics helper has not been compiled or executed locally on
Windows; its native compile result and hash will be retained by the next Mac job.
No old A source, ASAR, keychain ACL, global authentication policy or trust identity
is modified by this diagnostic change. A fix that requires interactive Keychain
authorization or another signing policy remains a separate evidence-based decision.
