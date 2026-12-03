import { app } from "electron";
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { appNetworkSession, applyAppProxy, closeAppNetwork, setAppProxyCatalogResolver, testAppProxy } from "../src/main/AppNetwork";

const data = process.env.MULTIZEN_APP_PROXY_PROBE_DATA;
const output = process.env.MULTIZEN_APP_PROXY_PROBE_REPORT;
if (!data || !output) throw Error("Isolated probe paths required");
app.setPath("userData", join(data, "electron"));
app.whenReady().then(async () => {
  const report: Record<string, unknown> = { startedAt: new Date().toISOString(), checks: [],
    boundaries: ["Real Electron updater session and application catalog-route resolver; independent userData.",
      "The test resolver supplies a credential-free localhost SOCKS5 entry; no existing proxy catalog, settings, or profile data is opened.",
      "One request to the fixed GitHub latest-release endpoint; no fallback, automatic retry, browser launch or installer."],
    runtime: { electron: process.versions.electron, node: process.versions.node } };
  const checks = report.checks as string[];
  try {
    setAppProxyCatalogResolver(id => {
      assert.equal(id, "isolated-local-socks5");
      return { type: "socks5", host: "127.0.0.1", port: 10808 };
    });
    await applyAppProxy({ appProxyMode: "catalog", appProxyUrl: "", appProxyId: "isolated-local-socks5" });
    const resolved = await appNetworkSession().resolveProxy("https://api.github.com/repos/ice-juice/MultiZen_i18n/releases/latest");
    assert.equal(resolved, "SOCKS5 127.0.0.1:10808");
    report.resolvedProxy = resolved;
    checks.push("Electron resolves the application catalog choice to the requested SOCKS5 endpoint without DIRECT fallback");
    const result = await testAppProxy(); report.response = result;
    assert.equal(result.httpStatus, 404); assert.equal(result.outcome, "release-unavailable");
    assert.ok(result.latencyMs >= 0);
    checks.push("Real GitHub HTTP 404 is reported as reachable with no accessible latest release, not APP_PROXY_TEST_FAILED");
    report.result = "PASS";
  } catch (error) {
    report.result = "FAIL";
    report.failure = { message: error instanceof Error ? error.message : "Probe failed", errorCode: (error as { errorCode?: string })?.errorCode };
  } finally {
    await appNetworkSession().closeAllConnections(); await closeAppNetwork();
    report.finishedAt = new Date().toISOString();
    writeFileSync(output, JSON.stringify(report, null, 2));
    app.exit(report.result === "PASS" ? 0 : 1);
  }
});
