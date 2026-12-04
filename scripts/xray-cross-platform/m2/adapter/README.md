# M2 process adapter acceptance

The adapter translates the frozen [host contract](../../m1/process-adapter-contract.md) into an owned process handle. This directory records adapter-level evidence; it does not establish packaged Electron, browser-chain, signing or release acceptance.

## Current local evidence

| Evidence | Result | Scope |
| --- | --- | --- |
| `windows-unit-tests.json` | 43 passed, 1 skipped, 44 total | Strict protocol parsing, lifecycle races, hard deadlines, owned filesystem cleanup |
| Desktop TypeScript | Passed | `tsc --noEmit -p apps/desktop/tsconfig.json` |
| `windows-native.json` | 6 native checks passed | Node 22.23.5, official Windows core, current C# host, true legacy C# host |
| `windows-native-crlf-failure.json` | Historical failure, retained | Exposed Windows Console.WriteLine CRLF; the parser now permits one trailing CR only for Windows stdout |
| POSIX native adapter | All four native targets passed 6/6 | Exact candidate and source bindings are recorded in [M2 results](../RESULTS.md) |

`windows-native.json` binds its actual adapter, protocol, harness, host and core SHA-256 values. Source changes require fresh evidence. The historical CRLF failure is not the final candidate result. The Windows-only skipped unit test creates an actual Unix-domain socket; it must run on POSIX.

The real Windows checks cover native capabilities, supervised `-test`, SOCKS readiness and normal cleanup, host SIGKILL plus independent identity cleanup, an occupied foreign port with its marker still readable, and true legacy serve. The legacy check uses the existing older executable, whose unsupported version query exits 2 without output. Independent configuration checking returns `XRAY_HOST_CAPABILITY_UNAVAILABLE`; it never launches an unowned bare core as fallback.

The POSIX-only sixth check starts an actual private HTTP UDS instance, renames its private directory, creates a replacement directory containing a foreign marker at the old path, and kills the host. It requires cleanup to remain unconfirmed and the marker to survive. The fixture removes its own two directories only after independently observing all saved actors stopped/replaced/missing; this is separate from application cleanup and cannot turn the expected cleanup failure into success.

## Run

From `<repo>` with a native Node 22 runtime and installed workspace dependencies:

```text
node scripts/xray-cross-platform/m2/adapter/run-native.mjs --core <official-core> --host <native-host> --output <report.json>
```

On Windows, add `--legacy-host apps/desktop/resources/xray/XrayHost.exe` to exercise the true older host. The native harness requires the core bytes locked in M0, copies both inputs into an isolated `.runtime` stage, builds the TypeScript adapter and verifier, and verifies a synthetic runtime manifest before launch. POSIX copied executable modes are set to 0755. No real node credentials or public endpoints are used.

Run unit tests from `<repo>/apps/desktop`:

```text
node node_modules/vitest/vitest.mjs run --config vitest.network.config.ts tests/network-xray-process-protocol.test.ts tests/network-xray-process-adapter.test.ts tests/network-xray-process-cleanup.test.ts
```

## Integration contract

- `checkConfiguration(assets, builder, options)` runs through the native supervisor and resolves only after cleanup.
- `startOwned(assets, builder, options)` publishes the actual HTTP or SOCKS5 endpoint only after protocol, identity, private directory and local protocol checks.
- `stopOwned(handle, options)` invalidates that generation and resolves only after cleanup is confirmed; otherwise it rejects with `XRAY_CLEANUP_FAILED`.
- `handle.closed` retains the final cleanup result and role identities. A failed result is not silently changed to success by a second stop call. A failed handle remains diagnostic evidence for the caller.
- `deadline` is an absolute `performance.now()` hard deadline covering version, asset revalidation, work and cleanup. Default check is at most 5 seconds of work plus 5 seconds of cleanup; serve is at most 10 plus 5. A caller's earlier deadline prevails, and work reserves cleanup time. An already-ready instance is not stopped when its original startup deadline passes.
- Queries terminate and settle at their deadline. Identity observations receive remaining time. A pending builder cannot block abnormal-exit cleanup or send configuration after cancellation.
- Only a POSIX `PORT_BIND_CONFLICT` terminal result with matching exit code 9, no ready endpoint, no cancellation, confirmed cleanup, no fixed requested port and remaining budget can expose `retryable: true`. The adapter does not itself retry; M3 owns the maximum-five-attempt, 30-second outer budget.
- Configuration stays in a single bounded stdin line; app-to-host stdin remains open for lifetime control. Temporary configuration buffers are cleared after their write completes or the session is invalidated. The adapter does not log raw core stderr or node credentials.

The runtime service, configuration builder, IPC, UI and packaged product acceptance remain outside this adapter change. The synthetic macOS manifest's signing mode is not signature validation. The upstream official-core request FIN limitation recorded in M0 remains unchanged.
