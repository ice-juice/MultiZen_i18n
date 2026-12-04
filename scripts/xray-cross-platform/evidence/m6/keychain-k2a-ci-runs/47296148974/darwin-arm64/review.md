# ARM normal K2a review

`PASS_INDEPENDENT_ARM_K2A_GRAPH_REVIEW` for candidate `18a40a70170865096c4d5735cd8fc709a0aae033634449fc99e17f2dd823dbdd`, run `47296148974`, attempt `1`.

- K2a artifact `15823836554`: ZIP SHA256 `2de74b0d96e28e0480a95274c72a1706fbcb99cc64499846a66d2a4dbf80bc9a`.
- Fixture artifact `15823117277`: ZIP SHA256 `59609e60663bfad9eedac43c4c4112de039c6382fe49b086dd37f92650ef7337`.

Both complete downloads uniquely match the actual interim artifact listing. The normal archive contains 18 originals plus `proof.json`; the separate fixture/environment/recovery files match its corresponding entries byte-for-byte. Raw entries, both ZIPs and the original metadata are preserved without reserialization.

Production archive, plist, proof-graph, export and identity-chain validators passed. They checked the complete three-step creation chain, predecessor/intent hashes, exact A/B/D ACL and three cdhash partitions, persistent item-reference continuity, sealed settings and recovery bindings. All 411 source hashes match this candidate's canonical Git blobs, and the 40 local validator modules match the same candidate with only permitted line-ending differences where recorded.

The actual packaged A → B → D → A results each contain one real safeStorage request, 83 ciphertext bytes and a successful decrypt roundtrip. ARM macOS, Electron 33.4.11, ABI 130, matching uid/euid, separate data directories, four actors per launch and configured package-path bindings were checked. No mock Keychain or password-store override is present. Probe cleanup succeeded. The unauthorized helper read returned OSStatus `-25293` and zero bytes.

Normal cleanup restored the exact original configuration, deleted the private Keychain and stopped owned actors. Guardian independently confirms restoration; independent recovery passes all four verification flags without modifying the fixture status. `processRechecks` is present and empty.

This result covers ARM normal K2a only. It neither grants a two-architecture prerequisite nor demonstrates the new post-injection stop-witness path; those require separate Intel and fault evidence. Review did not rerun native code, reread runner packages or compare unexported per-probe audits. The preserved interim UI metadata reports an in-progress run and serves only as artifact-download provenance, not authenticated API intake. Previous candidates' PASS/FAIL scopes remain unchanged.
