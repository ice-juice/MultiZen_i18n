# M3 runtime integration evidence

`VlessRuntimeService` now uses the verified asset bundle and supervised process adapter. It retains the actual endpoint from the owned generation: HTTP on POSIX and SOCKS5 on Windows. `config.ts` selects private HTTP UDS or loopback SOCKS without changing VLESS transport, TLS, REALITY or credential fields.

## Behavior and integration

- A startup has one monotonic 30-second budget, including queue wait, preflight, supervised check, up to five strictly eligible retries and cleanup. At most two startups execute concurrently; the bounded queue accepts at most 32 waiters. Application shutdown cancels pending verification/queued work and bounds cleanup.
- Enabled instances remain independent of consumers. Releasing the final lease leaves the instance running. Stop and restart reject active consumers. A node revision stays pending until a new generation starts; check and serve use one node snapshot.
- Adapter invalidation immediately aborts the generation and its leases. Cleanup success permits removal; failed cleanup retains the owned handle or startup completion metadata, reports `XRAY_CLEANUP_FAILED`, and prevents replacement, deletion and false stopped state. Shutdown preserves saved enabled intent.
- Preflight, enable, restart, restore, draft tests, inspect, acquire and existing lease assertions obey the release policy. Disabled/unsupported platforms do not launch a process or silently change a saved route to direct. Stop remains available for cleanup. Specific secret/asset errors remain classified without raw diagnostics.
- A real legacy Windows resource bundle can use the explicitly limited legacy serve path when independent check is unavailable. New-schema resources cannot use that exception; there is no bare-core check fallback.

The constructor remains compatible with a directory string and also accepts an async trusted resource resolver. `main/index.ts` must use `xrayResourceDirectory` for packaged/prepared development resources. The instance-store deletion guard must include `runtime.hasOwnedResources(id)` alongside its existing application selection guard. These integration edits are owned by the parent workstream.

## Evidence

| File | Result | Meaning |
| --- | --- | --- |
| `windows-network-tests.json` | 167 passed, 6 Windows platform skips, 173 total, 14 files | All network-prefixed suites, including 25 new runtime/config tests and existing UI/tunnel/protocol coverage |
| `windows-native.json` | 6 native checks passed | Real Windows host, official core, adapter and runtime service under Node 22.23.5 |
| `windows-native-repeat-1/2/3.json` | 6 checks passed in each of three fresh stages | Repeat evidence for the same current sources; first check output appeared after 2.57, 2.33 and 2.89 seconds respectively |
| Desktop TypeScript | Passed | `tsc --noEmit -p apps/desktop/tsconfig.json` |
| `windows-automation-network-tests.json` | 18 passed | Existing AppNetwork and AutomationHost routing, lease, cancellation and generation regressions with a private Node-ABI SQLite fixture |
| `windows-node-sqlite.json` | Node 22.23.5 / ABI 127 / SQL answer 42 | Exact better-sqlite3 11.10.0 upstream prebuilt binding, package/binary hashes and explicit loader path; existing dependency ABIs were not modified |
| POSIX native runtime | Four native targets passed 6/6 | See the exact commit, artifact and source bindings in [M3 results](../RESULTS.md) |

The 25 runtime tests include actual TCP payload forwarding through `ProfileNetworkService` and its SOCKS bridge with a controlled HTTP endpoint in xray, chain and app modes. Native supervision and catalog calls are fixtures in those unit tests; the actual fixture sockets establish that the typed HTTP endpoint reaches the existing routing stack and generation loss closes established connections. They do not prove an actual VLESS remote node or browser executable.

The native harness uses real verified official core and native host inputs. It covers preflight, two shared consumers with stop refusal, zero-consumer persistence, revision/restart, isolated draft testing, host death and lease invalidation, enabled restore, and confirmed shutdown. Its catalog/encryption provider is a fixture, so `storage:true` only describes that injected provider. No public VLESS destination is contacted, no real credentials are used, and this does not replace SQLite, system key-store, packaged Electron, browser or signing acceptance.

Earlier failures are retained. `windows-native-concurrent-failure.json` records a check timeout while a broad parallel test run was executing, and `windows-native-prepare-timeout.json` records a later prepare timeout. The instrumented current-source run and three fresh-stage repeats passed without extending deadlines. The root cause of the earlier timeouts is not established; these repetitions do not replace the complete cold-start reliability gate. `windows-broad-tests-environment-failure.json` records the initial invocation that omitted the fixture CA and inherited the base config's unrelated suites. Its failures include TLS trust, a missing Electron installation and an unrelated build timeout. The final network report uses the repository's CA wrapper and an explicit network test filter; it does not claim all base suites passed.

`windows-automation-network-dependency-failure.json` preserves the first run's ten missing-binding failures. The final 18/18 run uses the existing `MULTIZEN_TEST_SQLITE_MODULE` test-only alias to a private module under this work package's `.runtime`, not the desktop Electron binding. The exact official prebuilt URL and recorded digests are in `windows-node-sqlite.json`; recording a downloaded digest is not an independent upstream checksum. The private Node fixture must never be copied into an Electron application.

## Commands

From `<repo>/apps/desktop` with Node 22:

```text
node scripts/test-network.mjs tests/network --maxWorkers=2 --reporter=default --reporter=json --outputFile.json=../../scripts/xray-cross-platform/m3/runtime/windows-network-tests.json
```

For the automation network regression, set the child process's `MULTIZEN_TEST_SQLITE_MODULE` to the absolute `lib/index.js` of a verified Node-ABI 11.10.0 module, then run:

```text
node node_modules/vitest/vitest.mjs run --config vitest.automation.config.ts tests/automation-network.test.ts --maxWorkers=2
```

From `<repo>` on the matching native platform:

```text
node scripts/xray-cross-platform/m3/runtime/run-native.mjs --core <official-core> --host <native-host> --output <report.json>
```

The native report binds runtime/config/adapter/verifier/platform/release-policy/harness and input binary hashes. It uses an isolated `.runtime` copy and a synthetic runtime manifest. A synthetic macOS signing field is not signature verification. Re-run affected evidence whenever its candidate inputs change.
