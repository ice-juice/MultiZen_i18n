# Intel normal K2a review

PASS_INDEPENDENT_INTEL_K2A_GRAPH_REVIEW for candidate a17515d55731f78e006797ef976af0bc50749698e0f9ea1a0d56eb051e893491, run 47315651996, attempt 1.

- K2a artifact 15832986643: ZIP SHA256 c12e409786a506919fb3ae52c9a5875ec8d18036cd01465022076a9395bd0320.
- Fixture artifact 15833735309: ZIP SHA256 63c73bf32742450b7d589fd877ed9149240a55d1222513524f1dde25bd1593e1.

Both complete downloads uniquely match the actual interim artifact listing. All 19 graph entries are retained without reserialization, and fixture/environment/recovery match the separate archive exactly. Production archive, plist, graph, export and creation-chain validators passed. All 411 declared source hashes match canonical candidate Git blobs; the 40 local validator modules match that candidate, with only recorded line-ending differences.

Each actual packaged A/B/D/A probe made one real safeStorage request, returned 83 encrypted bytes and decrypted successfully. Intel macOS, Electron 33.4.11, ABI 130, uid/euid, separate data directories, four actors per launch and the configured package paths were checked. No mock Keychain or password-store override is present. Unauthorized access returned -25293 and zero bytes. The exact three-stage identity chain, ACL/cdhash partition policy and persistent item reference passed. Normal cleanup, guardian observation and independent recovery confirm exact configuration restoration, Keychain deletion and actor shutdown.

This normal run recorded one owned-child process recheck, for PID 67880 during observe-tree. The first BSD query returned zero bytes with errno 3, while kill(pid,0) returned zero. The same active_fault_child Popen was live on the pre-query poll and newly reaped with return code zero after the failure. The one subsequent native query returned absent with kill(pid,0)=-1 and ESRCH=3. Complete expected identity, exact PID, poll transition and authorization fields were checked. Both fixed stderr strings were reconstructed and match their recorded lengths and SHA256 values, including the original failure. The original candidate code enforces the absolute deadlines and held-object identity; elapsed recheck timing and Python object identity are not independently reconstructed from the exported metadata.

The original interim UI metadata remains unchanged. The parent final observation reports Success in 32m 54s and preserves its own bytes. This result covers normal K2a only, not the new KF02 detached-group checkpoint or an injected fault. Reviewer actions did not execute native code, packages, Keychain operations, signals or network requests; runner package bytes and unexported per-probe audits were not reread. See independent-review.json and source-binding-review.json for full evidence and limits.
