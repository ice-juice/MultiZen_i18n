# Fingerprint consistency A–D

This work fixes identity persistence, engine startup consistency, legacy migration,
and archive restoration. Publication and installer acceptance are a separate phase.

## Identity contract

- `FingerprintConfig.seed` is saved at creation. `identity` contains a schema,
  revision, generator version, the final CloakBrowser seed and engine snapshots.
- Each snapshot contains native identity properties, its source persona, adapter
  version and kernel resource identity. Runtime paths, credentials and current
  network addresses must not enter the portable snapshot.
- Launching reuses a saved snapshot. Changing locale or screen updates only its
  dependent groups; regenerating uses a new seed. Noise, hardware and selected
  privacy policy are not independently randomized on every launch.
- Profile changes use an independent expected revision. Snapshot persistence is
  a compare-and-swap write and cannot overwrite edits made during startup.
- Stable runtime results depend on the saved snapshot and compatible resources.
  Camoufox's first BrowserForge sample is not a promise that a seed alone can
  reconstruct every property on another generator version.

## Engine boundaries

Windows x64 is the acceptance target. CloakBrowser uses verified native language
flags for the first page, iframes and workers. Its native session restore remains
in use; a later CDP locale patch must not create a second locale inside pages.
The actual executable version is read without opening an uncontrolled browser.
Installation metadata, executable metadata and the running protocol version are
checked. A controlled local probe validates a kernel/locale combination before
the user's environment opens.

Camoufox stores complete native configurations, including full GPU capability
data and deterministic Canvas/audio/font seeds. It removes independently sampled
window geometry and uses `viewport: null`. The screen and available area are one
consistent group. Windows DPR values other than the verified DPR 1 are rejected.
Production startup checks the blank page's geometry, attempts one native resize
if needed, and stops before external navigation if the window remains unsupported.
Headless tests explicitly exclude that headful geometry claim.

Fixed timezone is the default. Following a proxy is explicit and requires a
successful full-route geography result. Probe errors cannot silently change the
identity. Existing font and WebRTC policy capability gates remain in force.

## Migration and user actions

Legacy CloakBrowser's effective seed is materialized before an archive ID can
change. Legacy Camoufox identities without a saved snapshot require a first
stabilization, which is shown in the editor rather than described as a lossless
recovery of the previous random session.

Archive v6 preserves complete identity metadata, saved engine snapshots and
immutable extension dependencies. This delivery accepts v1–v4 through their
explicit migration paths and v6 directly; transitional v5 is explicitly excluded.
Unsupported or conflicting identity information is rejected before browser
files are extracted.

The identity history action restores configuration only, not cookies or a
browser binary. It requires a stopped environment and an expected revision. A
new identity copy has new noise and an empty browser data directory. Export
reserves the stopped profile against both launches and profile writes.

## Verification entry points

Use an installed Node executable. In the implementation environment the project's
`.nvmdrc` points to an unavailable Node version, so the tests were invoked with a
real Node executable path. SQLite acceptance runs under the installed Electron
ABI and uses owned temporary databases, never a user's profile database.

- `scripts/fingerprint-consistency/baseline.mjs`: frozen pre-fix configuration
  reproduction; requires the task's baseline manifest/source directory.
- `packages/profile-manager/scripts/test-identity.mjs`: identity, CAS, migration,
  archive, history and empty-data copy acceptance.
- `scripts/fingerprint-consistency/run-chromium-driver-acceptance.mjs`: isolated
  real Chromium driver restart/session acceptance.
- `scripts/fingerprint-consistency/camoufox.mjs`: isolated Camoufox native and
  production-driver restart, search adoption and proxy policy acceptance.
- `apps/desktop/vitest.fingerprint-chromium.config.ts`: startup failure/seed tests.
- `apps/desktop/vitest.camoufox-identity.config.ts`: Camoufox group/seed tests.
- `apps/desktop/vitest.fingerprint-ui.config.ts`: overlapping autosaves, revision
  conflicts and history actions.
- `apps/desktop/vitest.fingerprint-review.config.ts`: independent editor regression.
- `scripts/font-webrtc-preflight/model-tests.mjs`: existing privacy/actual MCP
  dispatch acceptance, extended with explicit timezone policy coverage.

Evidence is kept under `.xiaojiu/fingerprint-consistency/`. Reports distinguish
configuration generation, actual headless engine execution, production driver
execution and headful/installer acceptance. Browser test processes use dedicated
profiles and local fixtures. No external anti-bot score is asserted.
