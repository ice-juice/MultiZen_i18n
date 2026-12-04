# Genuine POSIX baseline A

This directory prepares the two native macOS A applications from immutable
`6ff86bcc19811531477c9e3edd3fbfb38cb40ca69e7bfe8b93ae56d6250a06ee`.
It does not yet implement POSIX A → B → A → B acceptance, an installer update,
historical released-package reproduction, or publication.

## Evidence and decisions

`source-audit-338531f.json` is an actual read-only Git-object audit against B
`338531f9f2a33bb3a3b617b84f7f8302375138966e4e3cd6f070946e6b66eda6`.
It records 465 regular source entries, 10 line-specific findings, 8 byte-identical
persistence/encryption files, and unchanged inspection-repository HEAD/refs.
These are source facts, not successful native launches or secret decryption.

The original POSIX build runs electron-vite, its workspace-link strip script and
electron-builder. It does not prepare the Windows Xray binaries. The Windows
preparer uses csc.exe; the old isolated package stage uses robocopy, --win and
x64-only SQLite rebuilding. Neither is used here.

The old app remains version `0.4.6`, product `MultiZen`, appId
`com.multizen.desktop`. The old lock resolves Electron `33.4.11`, builder
`25.1.8`, SQLite `11.10.0` and signer `1.3.1`; the old builder YAML instead says
Electron `33.2.0`. Its `mac.identity: "-"` also triggers a certificate lookup in
builder 25.1.8, not ad-hoc signing. The pinned builder tests exercise that behavior
and confirm that an explicit `--dir --arm64` target does not inherit the old
Linux default AppImage x64 target. This proves target selection only.

The task's approved external build/packaging choices are:

- Extend the unchanged old YAML with the old lock's own Electron `33.4.11` and
  its private Electron distribution, native architecture, owned output and
  `publish: null`; invoke the builder with `--publish never`.
- Set `mac.identity: null` in that external task config and separately seal the
  complete A bundle with the old lock's `@electron/osx-sign@1.3.1`, identity `-`,
  identity validation disabled, automatic entitlement/plist modification and
  provisioning-profile embedding disabled, hardened runtime disabled and no
  timestamp server. The old tracked config is unchanged.
- Record before/after bundle inventories and every Mach-O digest. The file-level
  difference audit permits changes only in identified Mach-O files and
  `_CodeSignature` entries; it does not compare normalized Mach-O code regions or
  prove that only signature bytes changed. App ASAR, compiled main,
  Info.plist, other resources, architectures, executable bits and link targets
  must remain unchanged. Run actual `codesign --verify --deep --strict` and
  require actual identity output `Signature=adhoc` and the original appId.

This is a genuine old-source application rebuilt with explicit task packaging
parameters. It is not claimed to be byte-identical to any historical Mac download,
Developer ID trusted, notarized, or accepted by Gatekeeper.

## Native preparation entry

Only hosted native `darwin-arm64` / `darwin-x64` jobs with Node `22.23.5` may run
`prepare-macos-baseline.mjs`. A current-source successful M4 product gate and
candidate receipt must already exist in the **same job and attempt** at
`scripts/xray-cross-platform/evidence/m4/product-ci/<target>/`. GITHUB_SHA must
equal HEAD, all preparer files must already belong to that commit, the genuine
old SHA256 Git object must be available, and PRODUCT_PHASE remains `m4`.
The caller must fetch history if needed before entering this module. This module
never changes repository refs, switches checkout, stages, commits or publishes.

From the verification repository root, after that job's existing M4 gate:

```sh
node scripts/xray-cross-platform/m6/compatibility/posix/prepare-macos-baseline.mjs \
  --target "$PRODUCT_PLATFORM" \
  --output "scripts/xray-cross-platform/m6/compatibility/posix/evidence/$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT/$PRODUCT_PLATFORM/baseline.json"
```

The module creates a fresh owner-marked `RUNNER_TEMP/m6-mac-a-*` directory and
exports A with `git archive`. Every tracked file's bytes and executable mode are
checked against its original SHA256 Git blob. It installs the original Yarn
4.5.0 lock with scripts disabled, runs the old Electron installer privately,
then invokes the old app's original vite and link-strip operations. It runs the
old builder's native `--dir` operation and the independent ad-hoc signing stage.
Every subprocess has a bounded deadline and owned POSIX process group.

The completed bundle must contain native matching-architecture Mach-O files,
the old unchanged ASAR/main and the original SQLite addon. The packaged A
Electron then runs **as Node only** and directly loads that native SQLite addon,
requiring Electron `33.4.11`, ABI `130`, the real target architecture, and the
native Database export. The main application and any profile database are not
opened. `applicationLaunched` remains false.

Before exit, the module rechecks old tracked source (also after a build failure),
the verification worktree's physical native modules, B's executable/ASAR/runtime
manifest/core/host/SQLite hashes, B's receipt, and verification HEAD/refs. The
private A directory is retained for same-job continuation; it is never populated
from B's application payload. The report directory retains bounded command logs,
the original source manifest, both bundle inventories, signing identities and
ABI evidence. Each file is written without overwriting an existing artifact.

`PASS_GENUINE_MAC_BASELINE_PACKAGE` means those preparation checks passed.
It explicitly carries `compatibilityResult: NOT_EXECUTED`. No native Mac result
has been produced by the local Windows-only contract/fixture tests.

## Required roundtrip integration

Keep the prepared A and already accepted B on the same native job, OS account,
keyring, owned userData and controlled authenticated proxy/origin fixture.
Use the actual UI bridge/public IPC. Do not patch ASAR/main, replace IPC handlers,
edit databases, reset userData or provide a plaintext secret backend.

1. **A-create-unsupported:** create real encrypted proxy credentials, a VLESS
   node and a disabled instance through existing public APIs. Verify an ordinary
   authenticated profile proxy. Actual preflight/enable must report
   `XRAY_PLATFORM_UNSUPPORTED`; A cannot persist a ready Xray route itself.
2. **B-enable-and-save:** reopen that userData, enable the saved instance, save
   profile Xray/chain and application selections, and prove real credential-backed
   traffic through both accepted browser engines.
3. **A-unsupported-rollback:** fully stop B and reopen the identical A. Confirm
   enabled intent and all selected references persist. Actual preflight/action
   must report unsupported. Selected Xray/app/chain routes must fail closed with
   not-ready outcomes and zero controlled-origin hits, while ordinary proxy
   authentication still works. Confirm no A-owned Xray core/host was spawned.
4. **B-restore-and-authenticate:** fully stop A and reopen identical B. Confirm a
   fresh runtime generation, preserved intent/references and authenticated traffic
   using the persisted credentials without recreating secrets.

Observe per-stage owned process/listener cleanup, redact secrets in retained
reports, hash both packages before and after every stage, and keep source/package,
job/attempt, safeStorage and traffic evidence bound to the same run. B's native
host may serve as an external read-only OS observer; it must never enter A's
application payload. Source equivalence alone does not establish these outcomes.

Linux preparation is not implemented here yet. Its later adapter requires the
same genuine source export and native old-lock build, actual ELF/native-addon
checks, and the existing same-session D-Bus/Secret Service/AppArmor lifecycle.
The contract's Linux target map is a planning/selector guard, not Linux A evidence.

## Same-job M4 CI integration

`ci-workflow-snippet.yml` is a directly mergeable seven-step array for the two
Mac entries of the existing `xray-product.yml` matrix. Insert it immediately
after the existing full M4 validate step. Add the POSIX directory to the push
path filter, set the product job's `PRODUCT_PHASE: m4`, and increase its overall
timeout to 90 minutes to accommodate both existing M4 work and the bounded old
source build. The snippet does not create another product workflow. The existing
M4 upload and Windows steps remain independently owned by their integration task.
The snippet itself is contract-tested but has not been dispatched on a Mac.

`mac-baseline-ci.mjs record` checks the completed same-job/attempt M4 native
environment, all 14 aggregate gates, the 22 ordinary and 9 shared checks and
their exact candidate package identities. It keeps copies of those five raw M4
reports, records their hashes, checks the current verifier's own committed
source, and writes its own raw `environment.json`. That environment's
`sourceCommit`, `platformKey`, `runId`, `runAttempt` and `sourceSha256` describe
the **current** validation code and native job. The old commit appears only as
`baselineSourceCommit`; it never replaces current-source provenance. The raw
environment is compatible with `review-ci-source-binding.py`.

The adapter's `fetch` action reuses `../baseline-ci.mjs`'s existing exact-object
fetch helper. It accepts only the same repository origin
`https://github.com/ice-juice/MultiZen_i18n` (optional `.git` suffix), verifies
SHA256 object format, snapshots HEAD/refs, and requests only:

```sh
git fetch --no-tags --no-prune --no-write-fetch-head --no-recurse-submodules \
  --no-auto-maintenance --refmap= origin \
  6ff86bcc19811531477c9e3edd3fbfb38cb40ca69e7bfe8b93ae56d6250a06ee
```

Only that workflow step receives the read-only `GH_TOKEN`. It enters the fetch
child's in-memory HTTP header configuration, never the command line or reports;
the credential helper is disabled. An additional allowlisted child environment
removes inherited tokens, trace settings, arbitrary Git configuration and code
injection variables from every other Git/test/build child. The prepare action
also refuses an inherited GH_TOKEN, GITHUB_TOKEN or engine token. HEAD/refs and
the exact fetched object are checked again at the final gate.

The remaining actions are `test`, `prepare`, `gate`, and `collect`. Reports live
under `posix/evidence/ci/<target>/`; they are never used as another target's
inputs. `gate` rechecks source and M4 bindings, actual signature and ABI command
results, original source files, external builder configuration, signing
inventories, current A package, native-workspace protection and B's six package
hashes. The strongest result is `PASS_GENUINE_MAC_BASELINE_PREPARATION` with
`compatibilityResult: NOT_EXECUTED`, `applicationLaunched: false` and
`roundtripExecuted: false`. Missing test/fetch/preparation stages remain explicitly
`NOT_EXECUTED`; a failure cannot be promoted by workflow success or package
preparation alone.

Gate and collection steps run after earlier failures when recording succeeded
and the job was not cancelled. Collection validates every source file before
copying into a fresh `posix/.runtime/ci-upload/<target>/` directory. Its fixed
filename allowlist accepts only JSON evidence and bounded command logs, rejects
links/hardlinks and any unknown file, and verifies copied bytes. Each JSON is at
most 8 MiB, each log at most 4 MiB plus 8 KiB, and the complete upload including
its SHA256 index stays within 64 MiB. No package, source export, binary, keyring
or userData tree is uploaded. The 14-day artifact is named
`xray-m6-mac-baseline-<target>-<attempt>` and contains the unmodified current raw
environment at its root for the common downloaded-evidence binder.

Changes after the initial eight-file freeze: the preparer exports its two
read-only source/B-package inspection helpers for gate reuse; signing receipt,
test wording and this document explicitly describe a **file-level** Mach-O
difference audit; the CI adapter, its tests and the merge snippet are new. No
application source, original baseline object, product workflow or Windows
compatibility module was edited by this task.

## Local checks

```sh
node --test scripts/xray-cross-platform/m6/compatibility/posix/contract.test.mjs \
  scripts/xray-cross-platform/m6/compatibility/posix/mac-package.test.mjs \
  scripts/xray-cross-platform/m6/compatibility/posix/mac-baseline-ci.test.mjs
node --check scripts/xray-cross-platform/m6/compatibility/posix/prepare-macos-baseline.mjs
node --check scripts/xray-cross-platform/m6/compatibility/posix/mac-baseline-ci.mjs
```

The tests use installed pinned builder dependencies and owned temporary file
fixtures. They do not execute native signing, the old application's main process,
credential decryption or any upgrade/rollback stage. Workflow integration and
native runs remain separate work; this module does not alter existing workflows.
The complete local suite currently passes 22 tests. The admission helper was
also exercised against retained actual M4 Intel attempt-2 and ARM attempt-1
reports from run 47119070198; that verifies report compatibility, not a new run.
