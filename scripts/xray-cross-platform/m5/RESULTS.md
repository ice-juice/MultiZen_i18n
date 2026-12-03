# M5 current native product scope accepted

The additional native product targets are accepted within their recorded CI environments. Intel Mac product/DMG/ZIP validation is recorded in [M4 results](../m4/RESULTS.md). Both Linux architectures pass complete unpacked and actual mounted AppImage product suites on candidate `b25e750a4c5885e3b8b33f6272119ed3da22451f46e8fa7cadb13f32c12d4f0a`, [run 47149816497](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47149816497): ARM64 attempt 1 and x64 attempt 2. Each evidence set is authenticated by its exact artifact digest and bound to 365 committed source paths.

Each Linux target passes fourteen unpacked aggregate gates, ordinary 22 and shared 9, followed by an actual read-only FUSE mount, AppRun cold start, mounted ordinary 22 and mounted shared 9. Two fresh engine caches and the real mounted executable are recorded. Real browser sandbox observations, candidate preservation, PID/start ownership, private desktop/keyring cleanup and ordinary owner unmount pass; cleanup errors are empty. ARM's single policy coordinator retains the exact six-mutation lease sequence and confirms removal. Neither force/lazy unmount nor sandbox bypass is accepted.

x64 attempt 1 failed its unchanged twenty-second initial unpacked page-readiness condition before any ordinary check or AppImage execution. The same-source failed-job-only retry passed. Both attempts remain preserved; the retry does not establish a root cause or fix for the initial readiness failure. See [the first-attempt review](review-47149816497.md).

Receipts: `product-run-47149816497.json` and `product-run-47149816497-attempt-2.json`. Earlier smoke-only acceptance is retained separately in [review-47140704475.md](review-47140704475.md).

This scoped milestone does not prove macOS 13, the application's existing UI renderer sandbox, upgrade/rollback, trusted signing or a complete release candidate. macOS 13 remains the user's explicitly deferred real-machine target. M6 still requires its own compatibility results and five targets from the same final source/toolchain and retained tested bytes. No release, tag or main merge has occurred.
