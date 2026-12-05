/** Opt-in real CloakBrowser + production driver and route bridge.
 * All proxy peers and HTTP responses are loopback fixtures; no public lookup
 * or VPN configuration is changed. The registry/geo result only avoids downloads. */
import { afterAll, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { ChromiumBrowserDriver } from "../src/main/ChromiumBrowserDriver";
import { ProfileNetworkService } from "../src/main/ProfileNetworkService";
import { defaultFingerprint } from "../../../packages/profile-manager/src/fingerprint";
import { proxyFixture } from "./fixtures/networkServers";
import type { Profile } from "@multizen/types";

vi.mock("electron", () => ({ app: { getPath: () => process.cwd(), getAppPath: () => process.cwd(), isPackaged: false } }));
vi.mock("../src/main/engineRegistry.ts", () => ({ EngineRegistry: class {} }));
vi.mock("../src/main/extensions/companion", () => ({ companionDir: () => undefined }));

const binary = process.env.MULTIZEN_DNS_LIVE_CLOAK_BINARY;
const evidence = resolve("../../.cache/network-management-ux/dns");
const reports: unknown[] = [];
afterAll(async () => {
  if (!binary) return;
  await mkdir(evidence, { recursive: true });
  await writeFile(join(evidence, "route-report.json"), JSON.stringify({ platform: process.platform, binarySha256: createHash("sha256").update(await readFile(binary)).digest("hex"),
    boundary: "Real Windows CloakBrowser and production ChromiumBrowserDriver/ProfileNetworkService/openTunnel; controlled loopback proxy peers, injected registry and geo. Does not test the Mac, real VLESS server, or all OS DNS traffic.", cases: reports }, null, 2));
});

describe.skipIf(!binary)("DNS through the production browser route", () => {
  it.each(["socks5", "http"] as const)("%s A -> SOCKS5 B preserves hostnames and never falls back after a rejected connection", async upstreamType => {
    await mkdir(evidence, { recursive: true });
    const data = await mkdtemp(join(evidence, `browser-${upstreamType}-`));
    const requested: string[] = [];
    const origin = createServer((request, response) => { requested.push(request.url ?? ""); response.setHeader("Content-Type", "text/html"); response.end('<!doctype html><title>Remote DNS fixture</title><p>DOMAIN_FORWARDED</p>'); });
    await new Promise<void>(resolve => origin.listen(0, "127.0.0.1", resolve));
    const originPort = (origin.address() as { port: number }).port;
    let refuse = false;
    const exit = await proxyFixture("socks5", { route: address => !refuse && address.host.endsWith(".dns-fixture.invalid") ? { host: "127.0.0.1", port: originPort } : null });
    const front = await proxyFixture(upstreamType, { route: address => address.host === "exit-fixture.invalid" && address.port === 1080 ? { host: "127.0.0.1", port: exit.port } : null });
    const profile = { id: "dns-profile", name: "DNS fixture", dataDir: data, engine: "cloakbrowser", extensions: [], startUrl: "about:blank", searchProviderManaged: false,
      fingerprint: defaultFingerprint("dns-fixture"), network: { version: 1, mode: "chain", upstream: { source: "catalog", proxyId: "front" }, exitProxyId: "exit" } } as unknown as Profile;
    const entries = { front: { id: "front", name: "Front", type: upstreamType, host: "127.0.0.1", port: front.port, revision: 1, hasAuth: false }, exit: { id: "exit", name: "Exit", type: "socks5", host: "exit-fixture.invalid", port: 1080, revision: 1, hasAuth: false } };
    const profiles = { get: () => profile, markOpened: vi.fn(), setProxyCountry: vi.fn(), proxies: { get: (id: keyof typeof entries) => entries[id], resolve: (id: keyof typeof entries) => { const { type, host, port } = entries[id]; return { type, host, port }; } } } as any;
    const service = new ProfileNetworkService({ profiles, getApplicationRoute: () => ({ mode: "direct" }), probe: async () => ({ ip: "192.0.2.1", country: "us", countryName: "Fixture", timezone: "America/Los_Angeles" }) as any });
    const registry = { get: () => ({ ensure: async () => ({ kind: "ready" }), resolveBinaryPath: () => binary }) } as any;
    const driver = new ChromiumBrowserDriver({ profileManager: profiles, networkService: service, engineRegistry: registry, getDefaultEngine: () => "cloakbrowser", extensionStoreRoot: data });
    // Each driver normally starts its CDP allocation at 9222. Reserve an idle
    // ephemeral port so this isolated test cannot attach to a user's browser.
    const portReservation = createTcpServer();
    await new Promise<void>(resolve => portReservation.listen(0, "127.0.0.1", resolve));
    const controlPort = (portReservation.address() as { port: number }).port;
    await new Promise<void>(resolve => portReservation.close(() => resolve()));
    vi.spyOn(driver as any, "allocatePort").mockReturnValue(controlPort);
    const result: any = { upstreamType, passed: false, requested };
    reports.push(result);
    try {
      await service.prepare(profile);
      await driver.launch(profile.id);
      const { context } = await driver.getAutomationContext(profile.id);
      const page = context.pages()[0]!;
      const target = `${upstreamType}.dns-fixture.invalid`;
      await page.goto(`http://${target}:${originPort}/success`, { waitUntil: "domcontentloaded", timeout: 12000 });
      await vi.waitFor(() => expect(requested).toContain("/success"), { timeout: 12000 });
      expect(front.attempts.some(item => item.host === "exit-fixture.invalid")).toBe(true);
      expect(exit.attempts.some(item => item.host === target)).toBe(true);
      result.hostnameDeliveredToFinalProxy = true;
      refuse = true;
      const rejected = await page.goto(`http://127.0.0.1:${originPort}/must-not-be-direct`, { waitUntil: "domcontentloaded", timeout: 5000 }).then(() => "unexpected success", error => String(error));
      expect(rejected).not.toBe("unexpected success");
      result.refusalNavigation = rejected;
      await driver.cdpSend(profile.id, "Page.stopLoading", {});
      await vi.waitFor(() => expect(exit.attempts.some(item => item.host === "127.0.0.1")).toBe(true));
      expect(requested).not.toContain("/must-not-be-direct");
      result.noDirectFallbackOnRefusal = true;
      result.literalNavigation = await page.goto(`http://198.18.0.1:${originPort}/fake-ip-literal`, { waitUntil: "domcontentloaded", timeout: 5000 }).then(() => "unexpected success", error => String(error));
      await driver.cdpSend(profile.id, "Page.stopLoading", {});
      await vi.waitFor(() => expect(exit.attempts.some(item => item.host === "198.18.0.1")).toBe(true));
      result.literalFakeRangeIsNotReversedIntoDomain = true;
      result.passed = true;
    } finally {
      try { await driver.closeAll(); }
      finally {
        await service.closeAll();
        await front.close(); await exit.close(); origin.closeAllConnections();
        await new Promise<void>(resolve => origin.close(() => resolve()));
        const summarize = (attempts: typeof front.attempts) => [...new Set(attempts.map(item => JSON.stringify(item)))].map(item => JSON.parse(item));
        result.frontRequests = summarize(front.attempts); result.exitRequests = summarize(exit.attempts);
        result.cleanedUp = true;
      }
    }
  }, 90000);
});
