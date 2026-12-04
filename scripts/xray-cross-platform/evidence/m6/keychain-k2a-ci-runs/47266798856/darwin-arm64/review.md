# ARM normal K2a independent review

Result: `PASS_INDEPENDENT_ARM_K2A_GRAPH_REVIEW` for candidate `03eccf4252986472fb5093578d3c3a71f2501b0e7283d334a41847c36da54fff`, product run `47266798856`, attempt `1`, `darwin-arm64`.

The uniquely matching, complete downloads were verified against the supplied artifact listing:

| Original artifact | ID | ZIP SHA256 |
| --- | --- | --- |
| Normal K2a graph | `15809253656` | `74a120c4a7c8cf961e56893c3993d6b40b9a16df21bbe6669cf8c61f239f0cfc` |
| Fixture/environment/recovery | `15809508637` | `7e28918cd0ea255037603dcf0306753487b6579701a15801f4308744b1cd1ba9` |

`artifact.zip`, `fixture-artifact.zip` and `artifact-list-metadata.json` preserve their original bytes. The normal export contains 18 originals plus `proof.json`, 19 ZIP entries in total. The separate fixture archive's three files are byte-identical to those in the normal export. All raw entries are preserved without JSON/XML reserialization.

The existing production `decodeK2aArchive`, `validateMetadataPlists`, `proofGraph`, `validateProofGraph`, `validateExport` and `validateCreationChain` all passed. This rechecks fixed ZIP names and bounds, each original's digest, JSON/plist config equality, config/helper/context bindings, all six immutable transition records and their predecessor/intent hashes, item/reference continuity, exact A/B/D ACLs and three cdhash partitions, the sealed state, and the original/cleanup/guardian/recovery graph. All 410 reported source hashes match canonical candidate Git blobs. The 40 locally imported validator modules were compared with that same candidate: 38 byte-identical, two differing only in CRLF/LF line endings.

The embedded native probe results were checked beyond their PASS strings. The order is A → B → D → A. Each records one real safeStorage call, encryption available, an 83-byte ciphertext and a successful decrypt roundtrip. Each reports a packaged MultiZen process on ARM macOS, Electron `33.4.11`, ABI `130`, the expected uid/euid, no mock Keychain or password-store switch, a distinct isolated data directory and four captured actors bound to its configured bundle. Their close checks succeeded. The unauthorized helper read returned OSStatus `-25293` and zero bytes. The sealed native settings digest matches the exact public no-timeout line; sleep locking is false. The three identity transitions retain mode `0600` and their verified predecessor/semantic continuity, including legitimate recorded inode replacements.

Cleanup was normal (`abnormalOwnerExit=false`), restored the original configuration exactly, deleted the private Keychain and stopped all owned actors. Guardian independently confirmed restoration. Recovery is `PASS_INDEPENDENT_KEYCHAIN_RECOVERY`, with all four verification flags true and `fixtureStatusModified=false`; its environment/config/helper/source bindings also match the originals.

This is a read-only review of ARM normal K2a evidence. No native program was rerun and the runner's package files were not reread. The export does not include every per-probe `audit-*.json`; runtime policy stability is supported by the source-bound mandatory checks and reported outcome, rather than an offline comparison of those unexported audits. The preserved browser listing is artifact-download provenance, not the authenticated two-architecture intake manifest required for subsequent fault/business admission. Intel, fault cases, business roundtrip/disabled behavior, first system-item creation by the app, existing login-item upgrade and Developer ID no-prompt behavior are outside this result. Original evidence and statuses from earlier failures remain unchanged.

`independent-review.json` records the checks and limits; `source-binding-review.json` records all source and validator comparisons. The reviewer scripts and transient results remain under `scripts/xray-cross-platform/m6/.runtime/k2a-review-47266798856/`.
