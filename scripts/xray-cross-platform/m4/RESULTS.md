# M4 native candidate acceptance

M4's current native product, signature and installation scope is complete. Candidate `338531f9f2a33bb3a3b617b84f7f8302375138966e4e3cd6f070946e6b66eda6` passes all three platform product gates in [run 47119070198](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47119070198): Windows and ARM Mac on attempt 1, Intel Mac on attempt 2. Intel Mac also satisfies that portion of M5. All accepted artifacts were downloaded, hash-verified and bound to 319 source paths.

Each target passes fourteen aggregate gates, ordinary 22 and shared 9. Actual NSIS or DMG/ZIP installation, package signatures where applicable, read-only resource preservation, startup/system encryption/native ABI, component/fault checks and invalid-package rejection are included. The packaged product itself runs the browser matrices; core-only or source-only results do not substitute for those gates.

The independent packaging/signing mechanisms pass on Windows in run 47119070293 attempt 1 and ARM Mac in attempt 2. The first Mac mechanism job was never allocated a hosted runner. Its retry artifact is separately preserved and binds 33 source paths. Relevant receipts are in `product-run-47119070198.json`, `product-run-47119070198-attempt-2.json`, `packaging-run-47119070293.json` and `packaging-run-47119070293-attempt-2.json`.

Intel Mac's first ordinary Chromium cold start missed the unchanged fifteen-second CDP page-readiness budget; the shared matrix passed. The unchanged-source retry passed fully. The first failed report remains intact, and no reliability fix or identified cause is inferred from the retry. See [the run review](review-47119070198.md).

This acceptance does not close Linux AppImage, upgrade/rollback, release aggregation or publication. Mac signatures are ad-hoc, not Developer ID or notarization evidence. macOS 13 remains the explicit user-deferred real-machine target; the hosted systems do not prove that minimum or raise it to 15. No release, version tag or main merge was performed.

A later same-job compatibility candidate `0bd81e350a22f895d8d4e799860b51612eab3cbcb9b35f272dfd9b1c84aac512` repeats all three native product/installation gates on attempt 1 in run 47142913114. Its independently imported receipt `product-run-47142913114.json` binds 319 source paths. See [the M6 review](../m6/review-47142913114.md) for the separately scoped Windows roundtrip and Mac baseline results.
