# Both Macs pass new-candidate normal K2a review

Result: `PASS_NORMAL_K2A_BOTH_ARCHITECTURES` for candidate `7fa3e1fb53b0dbec708087fc891b9b827ee82dd886a237899475ef494e432e8e`, product run `47282665988`, attempt `1`. This result comes from this candidate's downloaded originals; no prior normal K2a PASS was substituted.

| Target | K2a artifact | Fixture artifact | Real storage probes | Recorded process rechecks |
| --- | --- | --- | --- | --- |
| ARM | `15816439234` | `15815769828` | A → B → D → A, all successful | `0` |
| Intel | `15818036572` | `15817832326` | A → B → D → A, all successful | `0` |

Both normal archives contain 18 originals plus `proof.json`. All four downloaded ZIPs were uniquely identified by the actual GitHub artifact-list SHA256 values and checked for complete contents. Each separate fixture archive's three files are byte-identical to those in its normal export. The directories retain original ZIPs, metadata and extracted bytes without JSON/plist reserialization.

The existing production archive, plist, proof-graph, export and creation-chain validators passed on both targets. They rechecked original hashes, config/helper/environment/source bindings, the three intent/completion transitions, exact A/B/D ACLs and cdhash partitions, persistent item-reference continuity, sealed state and independent restoration. Additional checks inspected the actual storage results and actor identities rather than relying only on PASS labels. Each of the eight packaged probes made one real safeStorage request, produced 83 encrypted bytes and decrypted successfully, with no mock Keychain or password-store override. Both unauthorized reads returned OSStatus `-25293` and zero bytes.

All 411 reported source paths per architecture match canonical candidate Git blobs: 822 bindings in total. Both complete source maps are identical. Production `validateK2aPair` passed with all 411 paths required. The 40 local validator modules match the same candidate, 39 byte-for-byte and one with only CRLF/LF differences.

Both runs record normal cleanup, exact original configuration restoration, private-Keychain deletion and all owned actors stopped. Guardian independently confirms restoration, and independent recovery passes with all four verification flags true and `fixtureStatusModified=false`.

Both current fixtures explicitly contain `processRechecks: []`. This normal run did not exercise the newly reaped-child recheck branch. The separate, same-candidate SDK run `47282181382` has its own committed independent review of two genuinely exercised native rechecks; that distinct evidence is not counted as a recheck in this run. Neither result establishes the historical Intel failure's root cause.

The originals provide the normal K2a prerequisite evidence needed to proceed into same-candidate KF01 intake and fresh-job admission. The preserved final UI observation reports workflow Success in 27m 39s; it does not replace authenticated API verification of the run, attempt and artifact identity. This review grants no KF01, other fault-case, business or publication acceptance.

No native executable was rerun during review, no runner package files were reread and the export does not include every per-probe audit file. Runtime policy stability is supported by the source-bound mandatory checks and recorded outcome; unexported audits were not reconstructed. App-first system-item creation, existing-login-item upgrades and Developer ID no-prompt behavior remain outside this scenario. Detailed checks and limits are in `pair-review.json` and each target's `independent-review.json` and `source-binding-review.json`.
