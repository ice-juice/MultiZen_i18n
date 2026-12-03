# M4 product candidate work

Status: in progress. The package/signature mechanism gate has passed on macOS arm64 and Windows x64. This is separate from the complete product gate: actual browsers, installed artifacts, minimum OS and upgrade/rollback remain required.

Latest actual product evidence: [run 47078653445 review](review-47078653445.md). Both native Macs passed installation cold-start checks, all six package-runtime rejections and the shared nine-check matrix; ordinary validation completed twenty checks before failing the Camoufox network-error observation. Windows reached real ZIP extraction and rejected Unicode entry names. Neither result completes M4. The five-target M3 regression passed run 47071439406; it does not replace installed product acceptance. [The previous product review](review-47065343804.md) is preserved separately.

## Package/signature mechanism

Final mechanism run [47037806063](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47037806063) passed on commit `56f15770d820fa958890641a09956beac7ef84f1eed96269c258ed9d2a1d91e9`. Both targets passed eleven packaging unit tests. Windows passed two native fixture checks; macOS passed four, including strict inner/outer signature verification and the negative seal check. The modified copy differs by one whitespace byte in its runtime manifest: parsed metadata and executable hashes remain the same, while outer signature verification fails. The original candidate still verifies and starts in real Electron 33.4.11.

[Downloaded artifacts](../evidence/m4/packaging-ci-runs/47037806063/verified-downloads.json) were compared against the exact run-page digests. [Source bindings](../evidence/m4/packaging-ci-runs/47037806063/source-binding-review.json) independently match twenty-six committed paths. This proves the ad-hoc signature sequence, not Developer ID trust or notarization.

The [first run](../evidence/m4/packaging-ci-runs/47036489815/verified-downloads.json) passed Windows but failed macOS before signing. `builder-util` defaults to hardlinking files on non-Windows CI, which conflicts with the required single-link resource files. The controlled builder child now receives `USE_HARD_LINKS=false` before module loading. The strict file/link validation remains enabled, and the corrected native run passed.

## Actual application work

The full application uses an independent app directory and normal native-module rebuilding. A local Windows candidate exposed that electron-builder could still discover the outer monorepo through `yarn.lock`, then rebuild SQLite outside its app copy. The workspace comparison rejected that result. The explicitly observed newly created desktop binding was retained in the task's recovery directory and removed from its original path by a move; the profile-manager binding had no complete before-state evidence and was preserved in place. This occurred only in the isolated development worktree, not the user's original repository.

The build path now uses an explicit `buildPath=projectRootPath=appDir` rebuild followed by builder packaging with automatic rebuilding disabled. Five isolation regressions exercise the actual rebuild library, including ancestor workspace discovery. The final local Windows package retained all 28 worktree native bindings unchanged and passed three actual product startup/storage/exit checks. Its ordinary and shared browser matrices remain separate gates.

Actual product and real-Electron component harnesses use isolated user data, verified task-owned browser copies and controlled local VLESS peers. Historical attempts and failures are retained in `product/evidence/`. Source fixtures, unpacked product execution, browser execution and installation are reported separately. A fresh final package must be bound to its own executable, app archive, runtime manifest, core, host and browser inventories before its evidence counts toward M4.

## First actual product CI

Run [47042351097](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47042351097), commit `0e5b13593e247fe8bff05ba2728537613ac72068c72f72415e6d9b7177ad4e9f`, failed on both targets. Both report ZIPs were downloaded through the authenticated run page, matched its SHA256 digests, and independently bound 287 source paths to that commit. See [download receipt](../evidence/m4/product-ci-runs/47042351097/verified-downloads.json) and [source review](../evidence/m4/product-ci-runs/47042351097/source-binding-review.json).

Both native isolated builds, five rebuild isolation regressions, three actual product smoke checks and seven real Electron component checks passed. macOS also passed strict product signature verification before and after execution. Fresh browser preparation exited during the first manifest fetch, so neither real-browser matrix ran; this is not a product acceptance pass. The preparation harness had hidden its child's error behind an exit-code assertion. A private Electron reproduction retained the response and identified GitHub's anonymous API limit (`HTTP 403`, remaining `0`).

The next run uses the existing read-only GitHub job token only for the exact CloakBrowser releases metadata GET inside the preparation fixture. The runner removes it from its environment before spawning build or product processes; the preparation wrapper and Electron fixture clear it before starting their children. Other URLs and methods lose Authorization, including asset-download redirects. Diagnostics redact the token and retain only selected response headers. Three real-child runner tests and twelve fixture authorization cases cover this boundary. The application's production download route and TLS validation remain the same; full authenticated native downloads still require the next CI result.

The Windows aggregate gate additionally omitted `.cs` from its source snapshot and raised `KeyError` for `XrayHost.cs`. The snapshot now includes C# and checks all required product source paths immediately. This fixes the evidence collector; it does not change the host executable or retroactively turn the failed run into a pass.

## Native installation and fault run

Run [47050083401](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47050083401), commit `20acd8dfe4563ad5c7c82abeaecac91147994911e940d2be3cc1d620a4d97af7`, is still an overall failure. Its [downloaded reports](../evidence/m4/product-ci-runs/47050083401/verified-downloads.json) matched the run-page SHA256 digests.

The macOS arm64 job passed the full normal DMG/ZIP build, original and installed application signatures, both task-directory installations, cold startup from read-only Chinese/space-containing paths without system Node on the product PATH, and all five ready-phase product faults. The independent healthy routes and task-owned external witnesses remained usable; owned processes and ports were reclaimed. Directory installation took 28.2 seconds and the five fault cases took 11.9 seconds on this runner. These timings are observations, not general performance promises. This is ad-hoc signing evidence, not Developer ID trust or notarization.

Authenticated engine metadata retrieval worked. The next blocker is the production resolver's single page of thirty releases: that page had no `cloakbrowser-darwin-arm64.tar.gz` asset (latest tag `chromium-v158.0.8127.36.1-pro`). No browser matrix ran. The historical aggregate's installation-preservation check only established unchanged installed bytes after the phases that executed; the next gate additionally requires both browser phases to pass before it can describe post-matrix acceptance.

Windows stopped in a pure installation guard test before product building. A relative symlink written with POSIX slashes was invalid to Windows path resolution. The test now creates a native relative link, proves its target is outside the app, and checks the verifier's correct platform-specific rejection category. The verifier itself is unchanged.

The final local Windows ordinary attempt is also retained as a failure: it reached six positive cases after a roughly 27-minute preparation, then its browser observer incorrectly required a nonzero Firefox IPC PID. Production intentionally returns `pid: 0` for that informational field. The corrected harness resolves the actual Firefox main process through its saved product parent, exact copied executable and start identity. A targeted local diagnostic passed; full acceptance requires the next native CI matrix.
