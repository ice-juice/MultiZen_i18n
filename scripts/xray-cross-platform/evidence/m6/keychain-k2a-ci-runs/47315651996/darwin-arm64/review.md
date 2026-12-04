# ARM normal K2a review

PASS_INDEPENDENT_ARM_K2A_GRAPH_REVIEW for candidate a17515d55731f78e006797ef976af0bc50749698e0f9ea1a0d56eb051e893491, run 47315651996, attempt 1.

- K2a artifact 15830404170: ZIP SHA256 07e1d948e45b4c68fdfbf1968e880bee47c3c834c1d6c6636b6bf96ef216f133.
- Fixture artifact 15831213142: ZIP SHA256 96fd3e93f1d4723a034e03589cda0ffc52361c5442743fe8df1b11816d29e25f.

Both complete downloads uniquely match the actual interim artifact listing. The normal archive contains 18 originals plus proof.json; fixture/environment/recovery from the separate archive match the corresponding original entries exactly. Raw bytes, both original ZIPs and interim metadata are preserved without reserialization.

The existing production archive, plist, graph, export and creation-chain validators passed. They check the full three-step identity chain, predecessor and intent hashes, exact A/B/D ACLs and cdhash partitions, persistent item continuity, sealed settings and restoration bindings. All 411 source hashes match this candidate's canonical Git blobs; all 40 local validator modules match the candidate with only line-ending differences where recorded.

The packaged A/B/D/A observations each record one real safeStorage request, 83 encrypted bytes and a successful decrypt roundtrip. ARM macOS, Electron 33.4.11, ABI 130, matching uid/euid, distinct data directories, four actors per launch and their configured package paths were checked. No mock Keychain or password-store override is present. All probe cleanups succeeded. Unauthorized access returned OSStatus -25293 and zero bytes.

Normal cleanup exactly restored the original configuration, deleted the private Keychain and stopped owned actors. Guardian and independent recovery pass; all four recovery verification flags are true and fixtureStatusModified is false. processRechecks is present and empty.

This is ARM normal K2a evidence only. Intel, final run completion, authenticated prerequisite intake and actual KF02 worker injection remain separate. The normal run does not establish that the new detached-application-group checkpoint logic has executed successfully. Historical KF02 failures and previous candidates' scopes are unchanged.

No native code, package, Keychain operation, signal or network request was executed by the reviewer. Runner package bytes and unexported per-probe audits were not reread. See independent-review.json, source-binding-review.json and original metadata for exact hashes, checks and limits.
