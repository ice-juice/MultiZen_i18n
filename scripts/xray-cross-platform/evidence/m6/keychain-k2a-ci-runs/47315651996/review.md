# Both Macs pass current-candidate normal K2a review

PASS_NORMAL_K2A_BOTH_ARCHITECTURES for candidate a17515d55731f78e006797ef976af0bc50749698e0f9ea1a0d56eb051e893491, run 47315651996, attempt 1. This conclusion uses this candidate's complete original archives, not earlier PASS results.

| Target | K2a artifact | Fixture artifact | Actual storage sequence | Recorded process rechecks |
| --- | --- | --- | --- | --- |
| ARM | 15830404170 | 15831213142 | A/B/D/A, all successful | 0 |
| Intel | 15832986643 | 15833735309 | A/B/D/A, all successful | 1 |

All four ZIPs uniquely match the supplied artifact SHA256 values. Each 19-entry normal graph is preserved byte-for-byte; each separate three-file fixture archive matches its graph. Production archive/plist/graph/export/creation-chain validators passed, including immutable record hashes, exact identities, persistent references, ACL/partition policy, sealed settings and independent restoration. Actual packaged storage results and actor identities were checked beyond their PASS labels: all eight calls returned 83 encrypted bytes and a successful roundtrip, without mock Keychain or password-store overrides. Unauthorized reads returned zero bytes and -25293 on both targets.

Normal cleanup, guardian observation and independent recovery pass for both Macs: original configurations match exactly, private Keychains were deleted, owned actors stopped and fixture statuses remained unchanged. All 411 source paths per target match canonical Git blobs, 822 bindings in total. Both maps are identical, and production validateK2aPair passed with every reported source path required. Forty local validator modules were also bound to this candidate.

ARM records no process recheck. Intel records one genuine normal-run recheck for PID 67880: native BSD identity initially unavailable, the exact owned Popen newly reaped, then a single native absence observation with ESRCH. Original first-failure and second-observation stderr lengths and hashes were independently reconstructed and verified. This is distinct from prior SDK evidence. It does not show that the new KF02 detached-group logic was exercised, and it does not diagnose historical process failures. Source-bound deadline/object-identity enforcement is distinguished from metadata that can be checked directly.

The original per-target interim artifact-list metadata remains unchanged. final-ui-observation.json preserves the later workflow Success observation, duration 32m 54s, 19 artifacts and three completed jobs. Its four relevant artifact IDs, URLs and SHA256 values match the reviewed originals. This browser observation does not replace authenticated API intake for a subsequent fault job.

The normal-original prerequisite for same-candidate fault validation is satisfied. Each actual fault injection, recovery and whole-run admission remains independently required; business and publication acceptance are not granted. Historical KF02 failures are preserved. Review performed no native/package execution, Keychain action, signal or network request and did not reread runner package bytes or unavailable per-probe audits. pair-review.json and each target's detailed review record the evidence and limits.
