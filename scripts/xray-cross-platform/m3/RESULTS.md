# M3 runtime, UI and native protocol integration

Historical M3 acceptance is complete. The latest five-target passing regression is run [47119070166](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47119070166), commit `338531f9f2a33bb3a3b617b84f7f8302375138966e4e3cd6f070946e6b66eda6`. This regression follows bounded public snapshot/title reads, early document observation and late-handle cleanup. It also includes asset validation before the unchanged encryption preflight and a stop-time reset test that still requires observed socket closure and an exclusive port rebind. Each POSIX target passed 176 network tests; Windows passed 170 with six named POSIX-only skips. All targets passed 18 automation, six native runtime and 55 real protocol checks. Download hashes and 271 declared source paths were verified in [the source-binding report](../evidence/m3/ci-runs/47119070166/source-binding-review.json).

A later regression, run [47186164313](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47186164313), candidate `60ece3bd89c0e5d16511a0bbc185f634148d5832e9d502f46b959151a4b55505`, retains four raw gate FAIL reports: macOS x64, Linux arm64/x64 and Windows x64. Every report failed only the network gate's stale `176` total / `27` runtime expectations. Commit `138f491` added the two `Windows=false/true` refused-enable cases, with no prior case removed. The actual reports contain 178 tests in 14 files and 29 passing runtime cases; POSIX passed all 178, and Windows passed 172 with the same six named skips. macOS arm64 has no report in this four-target run.

`run-ci.py` now requires exactly 178 tests and the exact 29 runtime names, keeping the file set, named platform skips, six native runtime and 55 protocol requirements. Seven pure gate tests and [four read-only report replays](network-gate-review-47186164313.json) pass. This re-evaluation neither rewrites historical gate results nor establishes a new full CI pass; a new candidate still requires native execution.

The new test import also exposed a source-recording gap: `disabled/runtime-contract.mjs` imports `compatibility/inputs.mjs`, which imports `m4/product/support.mjs`. Those three local modules were absent from the later run's declared source map. The next M3 environment includes their real file hashes and the gate test source, with unchanged-source checks before/after validation. The optional `runtimeVerifier` dynamic build in `support.mjs` is not called by the new state assertions; its `XrayAssetVerifier.ts` entry and local TypeScript dependencies are already included by the desktop-source capture. Historical source-binding claims cover only the source entries actually declared at that time.

The original M3 acceptance was run [47033572392](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47033572392), commit `8c6e694dbf78b0b2e0e9c134fcd0c629cc191428fa7ae42f831f8ce465c7dfe3`; M2 passed its independent five-platform gate on that same original commit. Packaged application, browser and installation acceptance remain M4–M6; the latest regression is not a final common-candidate release gate.

The following table records the original run `47033572392`, not either later regression.

| Platform | Network tests | Automation network | Native runtime | Actual VLESS protocols |
| --- | --- | --- | --- | --- |
| macOS arm64 | 173 passed | 18 passed | 6 passed | 55 passed |
| macOS x64 | 173 passed | 18 passed | 6 passed | 55 passed |
| Linux arm64 | 173 passed | 18 passed | 6 passed | 55 passed |
| Linux x64 | 173 passed | 18 passed | 6 passed | 55 passed |
| Windows x64 | 167 passed, 6 POSIX-only skips | 18 passed | 6 passed | 55 passed |

The exact skipped test names, runtime case names, protocol case names, endpoint types, process cleanup and candidate hashes are strict CI gates. Desktop TypeScript passed on each runner. The [download receipt](../evidence/m3/ci-runs/47033572392/verified-downloads.json) verifies artifact SHA-256 against the authenticated run page; the independent [source review](../evidence/m3/ci-runs/47033572392/source-binding-review.json) binds 258 source paths to committed Git blobs and documented checkout newline conversion.

## Integrated behavior

`VlessRuntimeService` uses verified resources and supervised configuration/start/stop operations. POSIX generations expose HTTP endpoints backed by private UDS; Windows retains SOCKS5. Existing route resolution and browser-facing SOCKS bridges consume the typed endpoint. Startup queue, check, retries and cleanup share a bounded thirty-second budget. Cleanup failure retains the handle or role evidence and blocks replacement/deletion.

Enabled instances remain independent of consumers. Releasing the final lease does not stop an enabled instance. Active consumers prevent stop/restart, revision snapshots remain stable until restart, and generation loss aborts established routes. Capability policy applies to startup, restore, testing, inspect/acquire and lease assertions. UI capability and preflight states are separate; unavailable execution preserves nodes, editing and saved selections. The three language resources cover all current runtime error codes.

The main process resolves packaged resources from its own resources directory. Development receives only an explicitly prepared stage through the controlled launcher. Packaged mode ignores that development override. The instance deletion guard includes pending transitions and unconfirmed owned resources. Shutdown attempts Xray cleanup even if transport/application-network cleanup throws.

## Native protocol evidence and boundaries

Each native target executes real official-core TLS, WS/TLS, REALITY and existing Vision combinations, authenticated/unauthenticated HTTP and SOCKS chains, bad UUID/CA/SNI/key/short-ID and wrong exit-proxy-password rejection. Three shared instances serve six consumers; revision/restart and isolated core failure are checked. All six direct test peers and twenty-one supervised production clients are confirmed stopped. No real user credentials or public proxy nodes are used.

The TLS tests add the controlled CA only through their test-side adapter builder; production TLS verification and system trust remain unchanged. REALITY uses the unmodified production configuration builder. Mac protocol tests use a genuinely ad-hoc-signed, finalized schema2 stage, with original and final digests recorded separately; this is not an outer application signature or notarization claim.

The native runtime harness uses a fixture catalog/encryption provider. Its `storage:true` is not new proof of a real OS key store. Automation tests use a private Node 22 / ABI 127 SQLite 11.10.0 copy and verify that application Electron dependencies remain unchanged. Real packaged Electron / ABI 130, system encryption, browser executables, update downloads, installation, minimum OS and rollback still require the corresponding product evidence. Two historical local Windows startup timeouts remain in the [runtime record](runtime/README.md); subsequent native passes are not a general cold-start reliability guarantee.
