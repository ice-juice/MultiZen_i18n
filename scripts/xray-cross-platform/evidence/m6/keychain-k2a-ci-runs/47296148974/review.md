# Both Macs pass normal K2a original-graph review

`PASS_NORMAL_K2A_BOTH_ARCHITECTURES` for candidate `18a40a70170865096c4d5735cd8fc709a0aae033634449fc99e17f2dd823dbdd`, run `47296148974`, attempt `1`. This independent conclusion uses both targets' current originals, not a prior candidate's PASS.

| Target | K2a artifact | Fixture artifact | Real native storage sequence | Recorded process rechecks |
| --- | --- | --- | --- | --- |
| ARM | `15823836554` | `15823117277` | A → B → D → A, all successful | `0` |
| Intel | `15824592667` | `15825491548` | A → B → D → A, all successful | `0` |

Each target's complete 19-entry graph, both original ZIPs and exact artifact-list metadata are preserved. Production archive/plist/graph/export/creation-chain validators passed, including immutable record hashes, identity and persistent-reference continuity, exact ACL/partition policy, sealed configuration and restoration. The actual eight safeStorage results, application identities, four actors per launch, absence of mock/password-store overrides and unauthorized zero-byte denial were inspected beyond the PASS labels.

Normal cleanup, guardian observation and independent recovery all pass on both Macs, including exact original configuration, private-Keychain deletion and all owned actors stopped. Both fixtures explicitly record an empty `processRechecks` array. Neither normal run is claimed to have exercised the recheck exception or the post-injection stop-witness path.

All 411 source hashes per target match this candidate's canonical Git blobs: 822 bindings. Both maps are identical. Production `validateK2aPair` passed with all 411 paths required. The current local validator modules were also compared with this same source candidate.

The normal K2a originals satisfy the local evidence prerequisite for proceeding to same-source KF01. At the initial pair review, the supplied browser observation still reports `In progress`; final run completion and authenticated API intake remain separate prerequisites. `interim-ui-observation.json` and `pair-review-interim.json` preserve that distinction. No fault, business or publication acceptance is granted here, and the historical 7fa failures remain unchanged.

The subsequent final browser observation reports workflow Success in 45m 8s, 19 artifacts and all three jobs completed. Its four normal K2a/fixture artifact URLs and SHA256 values still match the reviewed originals. `final-ui-observation.json` preserves that observation's raw bytes and `pair-review.json` links both interim and final metadata without overwriting them. Authenticated API intake and the fresh KF01 job remain independently required.

Review did not execute native code or reread runner package bytes. Per-probe audit files absent from the export were not reconstructed; runtime policy stability relies on source-bound mandatory checks and recorded outcomes. Application-first system-item creation, existing login-item upgrades and Developer ID no-prompt behavior remain outside the scenario. Per-target reviews and machine-readable binding reports document the original hashes and scope.
