# Extension library acceptance

The extension service stores program artifacts independently from profile state. This directory contains reproducible, isolated acceptance runners. The user workflow is documented in the [extension guide](../../apps/desktop/src/main/extensions/README.md).

Run from the repository root with the installed Node executable. On this Windows workstation, the version-manager shim references another version; use `C:/Users/hgc18/.nvmd/versions/26.8.1/node.exe` directly. SQLite runners use the installed Electron ABI, not the outer Node ABI.

```powershell
node packages/profile-manager/scripts/test-extensions.mjs
node scripts/extension-library/test-services.mjs
node scripts/extension-library/test-archive-integration.mjs
node scripts/extensions/test-runtime.mjs
node scripts/extension-library/test-drivers.mjs
```

The foundation runner checks real SQLite/CAS/leases/transactions and v1–v4/v6 archives. Service tests use real files and include malformed archives, content/identity conflicts, cancellation, recovery and external-process ownership. Archive integration uses the actual service semantic verifier and controlled GC scheduling. Runtime and driver runners use real browser binaries with dedicated profiles and synthetic state; the driver runner exercises production driver startup/close paths.

`acceptance-fixtures.mjs` generates a local MV3 test extension and obtains pinned official Firefox signed packages. Downloaded fixtures are hash-verified and cached; no account or real tokens are used. `MULTIZEN_EXTENSION_SIGNED_XPI` and `MULTIZEN_EXTENSION_SIGNED_MV3_XPI` can specify local copies of the exact pinned packages.

The actual browser binary paths are configurable through each runner's environment variables. Existing P0 binary locations are local fallbacks only; browsers run with new task-owned profiles and do not use installed user profiles. A test-only native Firefox control channel is used to validate formal extension storage; it is not added to the production application.

UI checks from `apps/desktop`:

```powershell
node node_modules/vitest/vitest.mjs run --config vitest.extensions-ui.config.ts --maxWorkers=1
node node_modules/vitest/vitest.mjs run --config vitest.extension-runtime-recovery.config.ts --maxWorkers=1
node scripts/test-extensions-electron.mjs
node scripts/test-extensions-electron.mjs --executable <packaged-MultiZen.exe>
```

Real Electron checks use an independent `MULTIZEN_USER_DATA_DIR` and background offscreen rendering. Only OS file pickers are directed to owned fixtures; renderer, preload, IPC, service and SQLite remain real. Packaged checks assert `app.isPackaged`. Reports include screenshots, runtime errors, tasks and the precise execution scope.

For Node 26's older UI regressions, set `NODE_OPTIONS=--no-experimental-webstorage` in the test subprocess environment. Do not interpret this as a browser setting or a production requirement.

Raw test data remains under `.xiaojiu/`; do not commit browser databases, fetched packages, temporary bundles or node_modules. Record exact report paths and source/engine hashes in the final audit. Early exploratory failures remain available separately from the frozen candidate's results.
