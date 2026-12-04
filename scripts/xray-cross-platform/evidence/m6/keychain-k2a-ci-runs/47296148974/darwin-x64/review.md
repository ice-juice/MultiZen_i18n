# Intel normal K2a review

`PASS_INDEPENDENT_INTEL_K2A_GRAPH_REVIEW` for candidate `18a40a70170865096c4d5735cd8fc709a0aae033634449fc99e17f2dd823dbdd`, run `47296148974`, attempt `1`.

- K2a artifact `15824592667`: ZIP SHA256 `7a7ae18396e8d9148399d14a1f0c667dafbf59873b56b9c3ebbc42716f750273`.
- Fixture artifact `15825491548`: ZIP SHA256 `624f2ada04a6e764557afc9c428663302213cc926572cf893d9bfd4b81a3d59a`.

Both complete downloads uniquely match the actual interim artifact listing. The normal archive contains 18 originals plus `proof.json`; the separate fixture/environment/recovery files match its corresponding entries byte-for-byte. Raw entries, both ZIPs and the metadata are preserved without reserialization.

Production archive, plist, proof-graph, export and identity-chain validators passed. They checked the complete three-step creation chain, predecessor/intent hashes, exact A/B/D ACL and three cdhash partitions, persistent item-reference continuity, sealed settings and recovery bindings. All 411 source hashes match this candidate's canonical Git blobs, and the 40 local validator modules match that candidate with only recorded line-ending differences.

The packaged A → B → D → A results each contain one real safeStorage request, 83 ciphertext bytes and a successful decrypt roundtrip. Intel macOS, Electron 33.4.11, ABI 130, matching uid/euid, separate data directories, four actors per launch and configured package-path bindings were checked. No mock Keychain or password-store override is present. All probe cleanups succeeded. Unauthorized access returned OSStatus `-25293` and zero bytes.

Normal cleanup restored the exact original configuration, deleted the private Keychain and stopped owned actors. Guardian independently confirms restoration; independent recovery passes all four verification flags without modifying the fixture status. `processRechecks` is present and empty.

This result covers Intel normal K2a and contributes to the separate two-target original-graph check. It does not demonstrate the new post-injection stop-witness path. Review did not rerun native code, reread runner packages or compare unexported per-probe audits. The original metadata records the run as in progress; it is artifact-download provenance, not final completion or authenticated API intake. Previous failure and acceptance scopes are unchanged.
