# Jev application-network integration verification

This directory owns isolated D07 network evidence. Production source remains owned by the main integration agent.

## Executed checks

- `apps/desktop/tests/automation-network.test.ts`: **18 / 18 passed**, Node 22.23.5, Vitest 4.1.12. Actual `AutomationHost`, `AppNetwork`, `JevTransport`, credential/rules stores and SQLite journal; Electron sessions, browser execution and external responses are test ports.
- `run-electron.mjs`: **8 checks passed**, Electron 33.4.11 / Node 20.18.3. Actual Electron HTTPS requests, CONNECT proxy, `AppNetwork`, `JevTransport`, route bridge and isolated session. See [results-electron.json](results-electron.json) for captured evidence and source hashes.
- No request reached the real Jev service. The only accepted proxy destination is `api.typesafe.ai:443`, mapped to a loopback TLS fixture. The child trusts only that fixture's exact certificate and hostname. Other CONNECT requests, including any Chromium background request, are rejected and listed in the result.

| Contract | Evidence |
| --- | --- |
| Jev jobs and connection tests use the program route | Actual Host unit integration for system, direct, manual, catalog and Xray modes; actual Electron I/O for manual/catalog/Xray |
| Jev owns no independent proxy option | Host injects `appFetch`; requests carry the fixed endpoint and expected request options |
| Missing key or disabled profile preserves ordinary execution | Zero Electron fetches while ordinary action execution succeeds |
| Network revision revokes Jev only | Pending Jev request aborts; a separate ordinary batch and unrelated download finish |
| HTTP 401 applies to a credential across profiles and routes | Different profile policy revisions and a route change send no further requests; credential rotation restores them |
| Request/body errors release borrowed Xray usage | Success, HTTP error, malformed JSON, fetch failure, body deadline and caller cancellation |
| Invalid Xray generation fails closed | No request reaches the ordinary session or the reachable direct fixture |

The 401 test exposed that the initial implementation keyed authentication failure to the combined configuration revision. The integration agent separated credential authentication state from route state; the final tests validate that fix.

The Electron Xray test uses a generation/lease test double, with the real route bridge and Electron session. It does **not** launch or requalify the Xray daemon. System mode is applied without making an external system-proxy request. These results do not establish production Jev accuracy, latency, billing or DSH acceptance.

## Reproduction

Run the unit test from `<项目根目录>/apps/desktop` with the Node version matching the workspace SQLite native ABI:

```powershell
& <Node22可执行文件> node_modules/vitest/vitest.mjs run --config vitest.automation.config.ts tests/automation-network.test.ts
```

Run the Electron fixture from `<项目根目录>`:

```powershell
& <Node可执行文件> scripts/automation-implementation/network/run-electron.mjs
```

The runner creates its own temporary data directory under `apps/desktop`, launches no browser window, and closes only its own Electron process and local servers. It does not rebuild shared native modules or alter installed applications. The test certificate is local fixture material, not a machine trust-store installation.

## Windows external-rule application chooser boundary

The current production adapter was reviewed against the Windows Open With contract:

- `SHOpenWithDialog` uses `OAIF_EXEC | OAIF_HIDE_REGISTRATION` (`36`), so selection opens the fixed document and hides association registration.
- The PowerShell process runs STA with a hidden console. A document path is passed through a dedicated environment variable, not interpolated into executable code.
- HRESULT cancellation (`0x800704C7`) is mapped to `cancelled`; the caller supplies neither arbitrary executable paths nor another document path.
- A missing default association has a distinct failure and still leaves the explicit application chooser available. Unsupported platforms expose a file-manager recovery instead of an internal editor.

Existing rule tests cover this contract and compile-only P/Invoke evidence. **Real Windows picker interaction remains unverified in this session.** The integrated `computer-use` Skill requires native `xiaojiu_computer_use` tools and forbids shell/UIAutomation substitutes for application authorization. Those native tools were not available, so no chooser was opened, no system association was changed, and no user rule document was touched. A later native-tool run should select an application for an isolated Markdown fixture, read back its content, and separately cancel the chooser while checking that bytes and default associations stay unchanged.
