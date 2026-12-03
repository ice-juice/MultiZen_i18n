import { app } from "electron";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ProfileManager } from "../../../packages/profile-manager/src/ProfileManager";
import { createMultizenMcpServer, type BrowserDriver } from "../../../packages/mcp-server/src/server";
import { MockBrowserDriver } from "../../../packages/mcp-server/src/MockBrowserDriver";
import type { SearchApplicationResult, SearchProviderId } from "@multizen/types";

const root = process.env.MULTIZEN_SEARCH_MCP_DATA!, output = process.env.MULTIZEN_SEARCH_MCP_REPORT!;
if (!root || !output) throw Error("Owned fixture paths required");
app.setPath("userData", join(root, "electron"));
console.log("STAGE MCP imports ready", app.isReady());
const checks: string[] = [], failures: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
async function check(name: string, operation: () => Promise<void>) { await operation(); checks.push(name); console.log(`PASS ${name}`); }

async function fixture(options: { notifyThrows?: boolean | "async"; automation?: boolean } = {}) {
  const dir = join(root, randomUUID()); await mkdir(dir, { recursive: true });
  let defaultProvider: SearchProviderId = "google";
  const pm = new ProfileManager({ dbPath: join(dir, "profiles.db"), profilesRoot: join(dir, "profiles"), getDefaultSearchProvider: () => defaultProvider });
  const driver: BrowserDriver = new MockBrowserDriver();
  const states = new Map<string, SearchApplicationResult>();
  const notifications: string[] = [], legacyCalls: string[] = [];
  const instance = createMultizenMcpServer({ profileManager: pm, browserDriver: driver,
    onProfileSearchChanged: id => { notifications.push(id); if (options.notifyThrows === "async") return Promise.reject(Error("async notification rejected")); if (options.notifyThrows) throw Error("notification rejected"); },
    ...(options.automation ? { automation: { call: async () => ({}), legacy: async (name: string, _args: unknown, action: () => unknown) => { legacyCalls.push(name); return action(); } } as any } : {}),
  });
  const client = new Client({ name: "search-mcp-test", version: "1" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([instance.server.connect(serverTransport), client.connect(clientTransport)]);
  cleanups.push(async () => { await client.close(); await instance.server.close(); pm.close(); });
  const call = async (name: string, args: Record<string, unknown> = {}, expectError?: string) => {
    const response = await client.callTool({ name, arguments: args });
    const text = (response.content as Array<{ type: string; text?: string }>).find(value => value.type === "text")?.text;
    assert.ok(text); const data = JSON.parse(text);
    if (expectError) { assert.equal(response.isError, true); assert.equal(data.error.code, expectError); }
    else assert.ok(!response.isError, JSON.stringify(data));
    return data;
  };
  return { pm, driver, client, call, states, notifications, legacyCalls, activityLog: instance.activityLog,
    setDefault: (value: SearchProviderId) => { defaultProvider = value; },
    enableReadback: () => { driver.getSearchState = id => states.get(id); },
  };
}

app.whenReady().then(async () => {
  console.log("STAGE MCP app ready");
  await check("SDK advertises fixed search choices, null update, strict mutation inputs and read-only status", async () => {
    const f = await fixture(); const tools = (await f.client.listTools()).tools;
    const create = tools.find(tool => tool.name === "create_profile")!, update = tools.find(tool => tool.name === "update_profile")!, get = tools.find(tool => tool.name === "get_profile_search")!;
    assert.deepEqual((create.inputSchema.properties!.search_provider as any).enum, ["google", "bing", "duckduckgo"]);
    assert.deepEqual((update.inputSchema.properties!.search_provider as any).anyOf, [{ type: "string", enum: ["google", "bing", "duckduckgo"] }, { type: "null" }]);
    assert.equal(create.inputSchema.additionalProperties, false); assert.equal(update.inputSchema.additionalProperties, false);
    assert.equal(get.annotations?.readOnlyHint, true); assert.ok(get.inputSchema.properties!.profile_number);
    assert.ok(!create.inputSchema.properties!.searchProviderManaged); assert.ok(!update.inputSchema.properties!.search_provider_managed);
  });

  await check("create omission snapshots current defaults in real SQLite and explicit choices override", async () => {
    const f = await fixture(); f.setDefault("bing");
    const a = await f.call("create_profile", { name: "A" });
    assert.equal(f.pm.get(a.id)?.searchProvider, "bing"); assert.equal(a.search.savedProvider, "bing"); assert.equal(a.search.application.state, "pending");
    f.setDefault("duckduckgo");
    const b = await f.call("create_profile", { name: "B" }), c = await f.call("create_profile", { name: "C", search_provider: "google" });
    assert.equal(b.search.savedProvider, "duckduckgo"); assert.equal(c.search.savedProvider, "google"); assert.equal(f.pm.get(a.id)?.searchProvider, "bing");
    assert.deepEqual(f.notifications, [a.id, b.id, c.id]);
  });

  await check("update omission, noop and null preserve their distinct contracts and notify only changes", async () => {
    const f = await fixture(); const p = await f.call("create_profile", { name: "P", search_provider: "bing" });
    f.notifications.length = 0;
    await f.call("update_profile", { profile_id: p.id, name: "Renamed", request_id: "envelope-compatible" });
    assert.equal(f.pm.get(p.id)?.searchProvider, "bing");
    await f.call("update_profile", { profile_number: p.profile_number, search_provider: "bing" }); assert.equal(f.notifications.length, 0);
    const cleared = await f.call("update_profile", { profile_id: p.id, search_provider: null });
    assert.equal(cleared.search.managed, false); assert.equal(cleared.search.application.state, "unmanaged"); assert.equal(f.pm.get(p.id)?.searchProviderManaged, false);
    await f.call("update_profile", { profile_id: p.id, search_provider: null }); assert.deepEqual(f.notifications, [p.id]);
    const adopted = await f.call("update_profile", { profile_id: p.id, search_provider: "duckduckgo" });
    assert.equal(adopted.search.savedProvider, "duckduckgo"); assert.equal(adopted.search.managed, true); assert.deepEqual(f.notifications, [p.id, p.id]);
  });

  await check("invalid providers, templates and forged policy flags fail without mutation or notification", async () => {
    const f = await fixture(); const p = await f.call("create_profile", { name: "Safe" }); f.notifications.length = 0;
    const before = f.pm.get(p.id);
    for (const value of ["baidu", "Google", "", "https://www.google.com/search?q=%s", { url: "https://custom.invalid/?q=%s" }, true]) {
      await f.call("create_profile", { name: "Rejected", search_provider: value }, "INVALID_INPUT");
      await f.call("update_profile", { profile_id: p.id, search_provider: value }, "INVALID_INPUT");
    }
    await f.call("create_profile", { name: "Rejected null", search_provider: null }, "INVALID_INPUT");
    for (const field of ["searchProvider", "searchProviderManaged", "search_provider_managed", "defaultSearchProvider", "searchTemplate", "search_url"]) {
      await f.call("create_profile", { name: "Rejected", [field]: true }, "INVALID_INPUT");
      await f.call("update_profile", { profile_id: p.id, [field]: true }, "INVALID_INPUT");
    }
    assert.deepEqual(f.pm.get(p.id), before); assert.equal(f.pm.list().length, 1); assert.deepEqual(f.notifications, []);
  });

  await check("saved and live search are separate across update, list and read-only status", async () => {
    const f = await fixture(); f.enableReadback(); const p = await f.call("create_profile", { name: "Live", search_provider: "google" });
    await f.driver.launch(p.id); f.states.set(p.id, { state: "applied", requestedProvider: "google", actualProvider: "google", capability: "configuration-proven" });
    const updated = await f.call("update_profile", { profile_id: p.id, search_provider: "bing" });
    assert.equal(updated.search.savedProvider, "bing"); assert.equal(updated.search.application.actualProvider, "google"); assert.equal(updated.search.appliesOnNextLaunch, true);
    const read = await f.call("get_profile_search", { profile_number: p.profile_number });
    assert.deepEqual(read.search, updated.search);
    const listed = (await f.call("list_profiles")).profiles.find((item: any) => item.id === p.id);
    assert.deepEqual(listed.search, updated.search); assert.ok(!Object.hasOwn(listed, "searchProviderManaged"));
    const launched = await f.call("launch_profile", { profile_id: p.id }); assert.deepEqual(launched.search, updated.search);
    await f.call("update_profile", { profile_id: p.id, search_provider: null });
    const cancelled = await f.call("get_profile_search", { profile_id: p.id });
    assert.equal(cancelled.search.managed, false); assert.equal(cancelled.search.application.actualProvider, "google"); assert.equal(cancelled.search.appliesOnNextLaunch, true);
  });

  await check("mock or legacy drivers never claim applied search without native readback", async () => {
    const f = await fixture(); const p = await f.call("create_profile", { name: "Mock" });
    const launch = await f.call("launch_profile", { profile_id: p.id });
    assert.equal(launch.search.application.state, "pending"); assert.equal(launch.search.application.actualProvider, undefined);
    assert.equal((await f.call("get_profile_search", { profile_id: p.id })).search.application.state, "pending");
  });

  await check("read-only status does not enter automation execution or mutate a profile", async () => {
    const f = await fixture({ automation: true }); f.enableReadback(); const p = await f.call("create_profile", { name: "Read" });
    await f.driver.launch(p.id); f.states.set(p.id, { state: "failed", requestedProvider: "google", reasonCode: "SEARCH_NATIVE_APPLY_FAILED" });
    const before = f.pm.get(p.id), notifications = f.notifications.length;
    const response = await f.call("get_profile_search", { profile_id: p.id });
    assert.equal(response.search.application.state, "failed"); assert.deepEqual(f.pm.get(p.id), before);
    assert.equal(f.notifications.length, notifications); assert.deepEqual(f.legacyCalls, []);
  });

  await check("notification failures do not turn committed create/update into retryable failures", async () => {
    for (const notifyThrows of [true, "async"] as const) {
      const f = await fixture({ notifyThrows }); const p = await f.call("create_profile", { name: "Committed" });
      const u = await f.call("update_profile", { profile_id: p.id, search_provider: "bing" });
      await new Promise(setImmediate);
      assert.equal(f.pm.get(p.id)?.searchProvider, "bing"); assert.equal(u.search.savedProvider, "bing"); assert.equal(f.pm.list().length, 1);
    }
  });

  await check("proxy credentials stay redacted in create/update/list responses and activity log", async () => {
    const f = await fixture();
    const p = await f.call("create_profile", { name: "Credentials", proxy: { type: "http", host: "proxy.invalid", port: 8080, username: "unique-private-user", password: "unique-private-secret" } });
    const updated = await f.call("update_profile", { profile_id: p.id, search_provider: "bing" }), listed = await f.call("list_profiles");
    for (const response of [p, updated, listed, f.activityLog.recent()]) { const raw = JSON.stringify(response); assert.ok(!raw.includes("unique-private-user")); assert.ok(!raw.includes("unique-private-secret")); }
    assert.equal(p.proxy.hasAuth, true); assert.equal(f.pm.get(p.id)?.proxy?.password, "unique-private-secret");
  });

  await check("search configuration does not open privileged MCP navigation or CDP escape hatches", async () => {
    const f = await fixture(); const p = await f.call("create_profile", { name: "Policy" }); await f.driver.launch(p.id);
    await f.call("navigate", { profile_id: p.id, url: "chrome://settings/searchEngines" }, "FORBIDDEN");
    await f.call("new_tab", { profile_id: p.id, url: "chrome://settings/searchEngines" }, "FORBIDDEN");
    await f.call("update_profile", { profile_id: p.id, automation: { enabled: true } }, "AUTOMATION_POLICY_UI_ONLY");
  });

  await check("missing/conflicting selectors remain errors and legacy imported search stays unmanaged", async () => {
    const f = await fixture(); const p = await f.call("create_profile", { name: "Source" });
    await f.call("get_profile_search", { profile_id: "missing" }, "PROFILE_NOT_FOUND");
    await f.call("get_profile_search", { profile_id: "other", profile_number: p.profile_number }, "PROFILE_SELECTOR_MISMATCH");
    const imported = f.pm.insertImported({ ...f.pm.get(p.id)!, id: randomUUID(), dataDir: join(root, "legacy-profile"), searchProvider: "legacy-reserved", searchProviderManaged: false });
    const read = await f.call("get_profile_search", { profile_id: imported.id }); assert.equal(read.search.managed, false); assert.equal(read.search.application.state, "unmanaged");
    await f.call("update_profile", { profile_id: imported.id, name: "Legacy renamed" }); assert.equal(f.pm.get(imported.id)?.searchProviderManaged, false);
  });
}).catch(error => { failures.push(String(error?.stack ?? error)); console.error(error); }).finally(async () => {
  for (const close of cleanups.reverse()) await close().catch(error => failures.push(String(error)));
  await writeFile(output, JSON.stringify({ result: failures.length ? "FAIL" : "PASS", checks, failures, boundary: "Real MCP SDK client/server InMemory transport and real SQLite; browser application states are controlled fixtures, not native-browser acceptance." }, null, 2));
  app.exit(failures.length ? 1 : 0);
});
