# Extension library acceptance

The extension service stores program artifacts independently from profile state. This directory contains reproducible, isolated acceptance runners. The user workflow is documented in the [extension guide](../../apps/desktop/src/main/extensions/README.md).

Run from the repository root with the installed Node executable. On this Windows workstation, the version-manager shim references another version; use `C:/Users/hgc18/.nvmd/versions/26.8.1/node.exe` directly. SQLite runners use the installed Electron ABI, not the outer Node ABI.

```powershell
node packages/profile-manager/scripts/test-extensions.mjs
node scripts/extension-library/test-services.mjs
node scripts/extension-library/test-archive-integration.mjs
node scripts/extension-library/test-file-boundaries.mjs
node scripts/extensions/test-runtime.mjs
node scripts/extension-library/test-drivers.mjs
```

The foundation runner checks real SQLite/CAS/leases/transactions and v1–v4/v6 archives. Service tests use real files and include malformed archives, content/identity conflicts, cancellation, recovery and external-process ownership. Archive integration uses the actual service semantic verifier and controlled GC scheduling. Runtime and driver runners use real browser binaries with dedicated profiles and synthetic state; the driver runner exercises production driver startup/close paths.

`acceptance-fixtures.mjs` generates a local MV3 test extension and obtains pinned official Firefox signed packages. Downloaded fixtures are hash-verified and cached; no account or real tokens are used. `MULTIZEN_EXTENSION_SIGNED_XPI` and `MULTIZEN_EXTENSION_SIGNED_MV3_XPI` can specify local copies of the exact pinned packages.

The actual browser binary paths are configurable through each runner's environment variables. Existing P0 binary locations are local fallbacks only; browsers run with new task-owned profiles and do not use installed user profiles. A test-only native Firefox control channel is used to validate formal extension storage; it is not added to the production application.

`test-native-extraction.mjs` additionally requires explicit `MULTIZEN_EXTENSION_CHROME` and `MULTIZEN_EXTENSION_CRX_FIXTURE`. The latter must be the pinned Dark Reader 4.9.135 CRX with SHA-256 `0b7857ae92fd3aeab4292bb755aa0f108de6b68bc12f18d0c87fe757cdd40a9d`; its bytes are checked before launching. It exercises actual native registration, a higher residual directory, extraction into another store and original-ID CRX loading. No user profile is scanned.

The driver runner also checks an official signed uBlock 1.77.2 to 1.77.4 update and native version drift, and restarts its entire Electron test host to validate persisted Firefox state. Its optional name filter is `MULTIZEN_EXTENSION_DRIVER_FILTER` (pipe-separated substrings). Reports disclose every fixture and source hash; selective runs do not claim the unselected checks passed.

Camoufox 152 adds a changing `deBG` ancillary chunk to serialized Canvas PNGs on native browser restarts, including control runs with no user extensions. The extension fingerprint check separately records complete PNG hashes, chunks, raw pixels, Audio and saved identity snapshots. Passing this check means the stable observed fields, pixels, Audio and snapshots remain unchanged when extensions are added or removed; it does not claim byte-identical PNG serialization across native restarts.

UI checks from `apps/desktop`:

```powershell
node node_modules/vitest/vitest.mjs run --config vitest.extensions-ui.config.ts --maxWorkers=1
node node_modules/vitest/vitest.mjs run --config vitest.extension-runtime-recovery.config.ts --maxWorkers=1
node node_modules/vitest/vitest.mjs run --config vitest.extension-integration-review.config.ts --maxWorkers=1
node scripts/test-extensions-electron.mjs
node scripts/test-extensions-electron.mjs --executable <packaged-MultiZen.exe>
```

Real Electron checks use an independent `MULTIZEN_USER_DATA_DIR` and background offscreen rendering. Only OS file pickers are directed to owned fixtures; renderer, preload, IPC, service and SQLite remain real. Packaged checks assert `app.isPackaged`. Reports include screenshots, runtime errors, tasks and the precise execution scope.

`apps/desktop/scripts/prepare-extensions-acceptance.mjs --executable <absolute packaged exe> --data <absolute new data directory>` prepares four Chinese sample environments for manual acceptance. It refuses an existing profiles database and requires both kernels to have been copied into that independent directory. It does not launch any browser profile, set startup registration or enable updates/MCP. The real app is closed after the data, fixtures, report and screenshots are prepared.

For Node 26's older UI regressions, set `NODE_OPTIONS=--no-experimental-webstorage` in the test subprocess environment. Do not interpret this as a browser setting or a production requirement.

Raw test data remains under `.xiaojiu/`; do not commit browser databases, fetched packages, temporary bundles or node_modules. Record exact report paths and source/engine hashes in the final audit. Early exploratory failures remain available separately from the frozen candidate's results.
