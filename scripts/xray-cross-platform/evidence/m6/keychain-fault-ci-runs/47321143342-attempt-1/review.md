# KF04 passes both original cases on candidate a17515d

Candidate a17515d55731f78e006797ef976af0bc50749698e0f9ea1a0d56eb051e893491, run 47321143342, attempt 1; prerequisite normal K2a run 47315651996. Both target original cases pass PASS_RECOVERY_VERIFIED on their first execution, without a later collection repairing a failed first report. The final browser run observation is Success in 43m 58s.

| Target | Original artifact | Signal order and PIDs | Registered actors stopped | Visible job duration |
| --- | --- | --- | --- | --- |
| ARM | 15837159707 | guardian 80241, then owner 80234 | 20 | 17m 19s |
| Intel | 15837842119 | guardian 5871, then owner 5864 | 20 | 38m 47s |

Both exact ZIPs are preserved, each containing 97 entries. Production decoder acceptance, independent reductions of the original case and collection, and equality to the original reduction were checked using isolated copies of the exact a175 candidate modules. All 411 source paths per architecture match canonical Git blobs, 822 bindings in total, and both source maps are equal. Each 40-module execution closure was checked before and after review. The prior authenticated API metadata and nested normal K2a ZIPs match the independently retained prerequisite originals; current-job normal K2a and recovery are also verified by the production graph validators.

Each target records only guardian and owner as victims, with one SIGKILL each in that order. Both have two prior identity observations, an action-time identity observation, an exact stopped record and later native absence. Owner observation begins after the guardian signal. No worker-native-ready tree or worker probe is asserted. The guardian was killed before restoration and guardian.json is correctly absent; no guardian recovery result is invented. Original fixture bytes remain RUNNING with NOT_EXECUTED native gate, as expected for the intentional interrupted fixture.

The complete three-stage Keychain identity chain, exact ACL/cdhash partition policy, immutable stop witness and original configuration pass their raw-byte relationships. Final owner/guardian identities agree with the witness, no unregistered launch remains, all 20 registered actor identities per target are absent, all 20 journal-listed groups per target are empty, the original configuration is restored and the private Keychain is absent. Independent recovery is explicit and matches the original case's embedded recovery.

Original artifact-list and per-job UI bytes are retained. All five selected normal/fault steps display success for both jobs. Individual step durations were not present in these UI captures and are not inferred. Browser observations do not replace the authenticated current-run/API job admission required for later business qualification. Other fault cases, the complete fault matrix, K3 business behavior and publication are outside this result.

This review executed no native binary, package, Keychain action, signal, CI trigger or network request. Historical failed or differently scoped runs remain unchanged. See pair-review.json, both independent-review.json files and the original inventories for exact hashes and verification boundaries.
