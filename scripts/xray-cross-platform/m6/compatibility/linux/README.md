# Genuine Linux A preparation — frozen implementation, native run pending

This independent module prepares the original `6ff86bcc19811531477c9e3edd3fbfb38cb40ca69e7bfe8b93ae56d6250a06ee`
application for Linux x64 or ARM64. No Linux native build, sudo helper operation,
GUI, keyring or compatibility roundtrip has been executed by this implementation
yet. Eight Node contract/file-fixture tests and three Python helper-input tests
pass locally. Existing POSIX, Windows, M5, workflows and progress are unchanged.

## Verified old-source build choices

The genuine old `build:linux` command is electron-vite, the original workspace-link
strip script and electron-builder. It does not call the Windows csc.exe Xray
preparer. The app remains `@multizen/desktop`, product `MultiZen`, version `0.4.6`,
appId `com.multizen.desktop`. The old lock resolves Electron `33.4.11`, builder
`25.1.8`, SQLite `11.10.0` and Yarn `4.5.0`; the unchanged old builder YAML says
Electron `33.2.0` and defaults Linux AppImage to x64.

Actual pinned-builder probes confirm the original scoped package name becomes
`@multizendesktop` on Linux. The explicit `--linux --arm64 --dir` target selects
only ARM64 despite that old default. Preparation extends the unchanged YAML with
the old lock's private Electron distribution/version, native directory output and
`publish: null`, and also passes `--publish never`. It does not reproduce a
historical AppImage or claim historical archive byte equality.

`prepare-linux-baseline.mjs` requires the declared hosted Ubuntu 22.04 x64 or
24.04 ARM64 job, native Node 22.23.5, ordinary UID, `PRODUCT_PHASE=m5`,
`GITHUB_JOB=linux-product`, current-source identity and the same-job successful
M5 `prepared-runtime.json`. It runs **before** `XRAY_M5_SESSION_ID` exists, so
building A does not hold the private desktop/keyring session open. The current
verifier sources and M5 private Electron/SQLite/helper inputs are bound and
rechecked; all physical workspace `.node` files are guarded.

A new owner-marked `RUNNER_TEMP/m6-linux-a-*` tree receives an immutable Git
archive. Every old tracked blob and executable bit is checked, including source,
lock and config. Dependencies install under the original immutable old lock with
scripts skipped; the old private Electron installer, original vite and original
strip script then run. Native packaging uses only that old tree. No B payload,
main, host/core or ASAR is copied into A. Tracked source is checked after success
and after a failed build. HEAD/refs remain unchanged.

`package.mjs` checks the complete directory, original ASAR/main/version, native
ELF64 little-endian executable/helper/addons, and the old three-file Xray resource
set (`LICENSE`, `NOTICE.txt`, `manifest.json`). The old POSIX runtime is still
unsupported; the module never manufactures an Xray host/core for it.

## Exact helper operation and evidence boundary

`baseline-helper.py` imports existing M5 proof readers and M0's reviewed
`PRIVILEGED_OPERATION`. Only the newly built A's exact `chrome-sandbox` leaf can
be configured. Its bytes must equal the same-job already verified official
Electron 33.4.11 helper; the A Electron executable must also equal that official
runtime. Owner marker, old/current commits, run/attempt, architecture, expected
output path, ASAR, canonical path and single-link file identity are checked.

The existing privileged operation uses one `O_NOFOLLOW` descriptor, rechecks
device/inode/size/SHA256 and changes only its owner/group to root and mode to
4755. Complete before/after package inventories permit **only** that helper's
UID/GID/mode to differ. All file bytes, other ownership/modes, ASAR/main and links
must remain identical. Global namespace-policy snapshots and existing M5 private
inputs must remain equal. There is no AppArmor policy modification here.

The actual packaged A Electron subsequently runs **as Node only**, directly loads
its packaged SQLite native addon and must report Electron 33.4.11, ABI 130 and the
target Linux architecture. This does not open the application's main or database.
`PASS_GENUINE_LINUX_BASELINE_PACKAGE` retains `applicationLaunched:false`,
`sandboxRuntimeVerified:false`, `safeStorageVerified:false`,
`appArmorGrantObtained:false`, `sessionBound:false` and
`compatibilityResult:NOT_EXECUTED`. The helper permission is preparation evidence,
not a claim that the sandbox or keyring has worked in A.

## Proposed CI preparation placement

After the existing M5 `prepare` step and before its `session` step:

1. Run the local contract/fixture checks below.
2. In a separate step with only read-only `GH_TOKEN`, run
   `node scripts/xray-cross-platform/m6/compatibility/linux/baseline-ci.mjs fetch`.
   This reuses the existing exact same-repository object fetch, no tags/refmap,
   no FETCH_HEAD write, unchanged HEAD/refs, fetch-only HTTP header and credential
   helper disabled. Token/trace/config injection is stripped from other children.
3. Without a token, run the same entry with `prepare`. No explicit current B
   receipt is required yet because B's product suite follows inside M5's session.
4. Retain diagnostics with `collect`, including on a build failure. Upload only
   `linux/.runtime/ci-upload/<target>/` using `include-hidden-files:true` and
   14-day retention. The collector has a fixed JSON/log allowlist, 8 MiB JSON,
   approximately 4 MiB log and 64 MiB aggregate limits; it does not upload source
   exports, packages, binary artifacts or userData. An early failure without raw
   environment is marked as missing provenance, not given a fabricated binding.

Raw `environment.json` contains the current `sourceCommit`, `platformKey`, run,
attempt and `sourceSha256`; the genuine old commit remains separately named.
The preparation commands have a combined timeout ceiling of about 43 minutes,
plus file inventories. A proposed 50-minute preparation step and corresponding
job extension can cover that stage without extending the private-session timer.
These are integration suggestions only; no workflow was edited or dispatched.

## Future same-session A-B-A-B hook and required M5 interface

The roundtrip cannot be a later ordinary workflow step: the present `session`
wrapper closes its private D-Bus/keyring when its child returns. A future hook
must execute inside `run-linux-ci.py`'s `validate` branch, after complete unpacked
validation and the requested AppImage stage have successfully finished, before
returning to `desktop-session.py`. It must admit the exact frozen A receipt and
current B candidate and preserve the same OS account/HOME/userData, session ID,
D-Bus-address digest, display and private XDG paths. `assertFutureSession` exposes
the narrow receipt/environment-continuity checks; it is not runtime acceptance.
Actual live Secret Service access, non-basic_text storage, credential-backed
traffic, unsupported rollback and owned cleanup still require native execution.

The M5 owner confirmed there is **no existing generic A/B policy entrypoint**.
The current mounted coordinator accepts only its fixed FUSE Electron and two
Cloak matrix leases; its mounted-path whitelist must remain unchanged. For
restricted ARM, a future M6 coordinator needs a constrained internal
`ProfileSpec`/`Ops` bound to the two exact A/B executable paths and original
receipts, with an explicit four-stage grant/observe/release order. Reuse the
existing `PolicyLease`, `RevisionLedger`, canonical flock, compiled/kernel policy
binding and unknown-state failure behavior. `NativeOps.observe_owned_main` can
supply the read-only PID/start/executable/flag check, but its current request
validator cannot authorize arbitrary A/B paths. Native-userns x64 can proceed
without an Electron AppArmor lease only after its real preflight establishes that
route. No bypass flags or global sysctl changes are an alternative.

Required later patches belong to the M5/workflow owner: the in-session hook,
strict A/B coordinator inputs and sequence, native runtime evidence, complete
cleanup, and bounded session/job budget extension for the four-stage run. This
delivery does not modify those interfaces or declare them complete. The old
source must remain untouched and its Linux Xray behavior must remain honestly
unsupported on A stages.

## Local verification

```sh
node --test scripts/xray-cross-platform/m6/compatibility/linux/contract.test.mjs
python3 -B -m unittest discover -s scripts/xray-cross-platform/m6/compatibility/linux -p test_helper.py -v
node --check scripts/xray-cross-platform/m6/compatibility/linux/prepare-linux-baseline.mjs
node --check scripts/xray-cross-platform/m6/compatibility/linux/baseline-ci.mjs
```

The tests exercise real builder target/name behavior, ELF refusal rules, helper-only
metadata changes, same-job/current-source prerequisites, private-session continuity,
bounded collection and helper input provenance. Python fixtures explicitly forbid
subprocess execution while exercising their read-only guard. Native Linux A
preparation and Linux A-B-A-B remain **NOT_EXECUTED**. Work on further Linux
integration is paused while the current native Mac roundtrip feedback is diagnosed.
