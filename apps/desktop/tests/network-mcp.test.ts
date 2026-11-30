import { afterEach, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMultizenMcpServer } from "../../../packages/mcp-server/src/server";
import { MockBrowserDriver } from "../../../packages/mcp-server/src/MockBrowserDriver";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });
async function fixture() {
  const record = { id: "p", name: "Test", network: { version: 1, mode: "direct" }, fingerprint: {} };
  const profiles = { get: vi.fn(() => record), update: vi.fn((_id, patch) => ({ ...record, ...patch })),
    proxies: { list: vi.fn(() => [{ id: "b", name: "Exit", type: "socks5", hasAuth: true }]) } };
  const network = { state: vi.fn(() => ({ saved: { mode: "direct", hops: [], fingerprint: "opaque" }, pending: false })), testSaved: vi.fn(async () => ({ stale: false, geo: { ip: "192.0.2.1" } })) };
  const { server } = createMultizenMcpServer({ profileManager: profiles as any, browserDriver: new MockBrowserDriver(), network: network as any });
  const [one, two] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "network-tests", version: "1" });
  await server.connect(two); await client.connect(one);
  cleanup.push(async () => { await client.close(); await server.close(); });
  return { client, profiles, network };
}
it("advertises network schemas and routes MCP probes through the shared service without launching", async () => {
  const { client, network } = await fixture();
  const tools = (await client.listTools()).tools;
  expect(tools.map(t => t.name)).toEqual(expect.arrayContaining(["list_proxies", "get_profile_network", "test_profile_network"]));
  expect(tools.find(t => t.name === "update_profile")?.inputSchema.properties).toHaveProperty("network");
  const state = await client.callTool({ name: "get_profile_network", arguments: { profile_id: "p" } });
  expect(state.isError).not.toBe(true); expect(network.state).toHaveBeenCalledWith("p");
  const probe = await client.callTool({ name: "test_profile_network", arguments: { profile_id: "p" } });
  expect(JSON.stringify(probe)).toContain("192.0.2.1"); expect(network.testSaved).toHaveBeenCalledWith("p");
  const catalog = JSON.stringify(await client.callTool({ name: "list_proxies", arguments: {} }));
  expect(catalog).toContain("hasAuth"); expect(catalog).not.toMatch(/password|username/);
});
it("rejects null, future protocol, missing and extra route fields before touching the store", async () => {
  const { client, profiles } = await fixture();
  for (const network of [null, { version: 1, mode: "xray" }, { version: 1, mode: "chain" }, { version: 1, mode: "direct", proxyId: "b" }]) {
    const response = await client.callTool({ name: "update_profile", arguments: { profile_id: "p", network } });
    expect(response.isError).toBe(true);
  }
  expect(profiles.update).not.toHaveBeenCalled();
});
it("passes valid shared catalog references intact and preserves route on unrelated updates", async () => {
  const { client, profiles } = await fixture();
  const network = { version: 1, mode: "chain", upstream: { source: "catalog", proxyId: "a" }, exitProxyId: "b" };
  await client.callTool({ name: "update_profile", arguments: { profile_id: "p", network } });
  expect(profiles.update).toHaveBeenLastCalledWith("p", { network });
  await client.callTool({ name: "update_profile", arguments: { profile_id: "p", name: "Renamed" } });
  expect(profiles.update).toHaveBeenLastCalledWith("p", { name: "Renamed" });
});
it("advertises shared Xray routes without exposing lifecycle or credential mutation tools",async()=>{
 const {client,profiles}=await fixture();const tools=(await client.listTools()).tools;
 expect(tools.map(t=>t.name)).toContain("list_xray_instances");
 expect(tools.map(t=>t.name).filter(n=>/enable_xray|import_vless|save_vless/.test(n))).toEqual([]);
 const schema=JSON.stringify(tools.find(t=>t.name==="update_profile")?.inputSchema);expect(schema).toContain('"instanceId"');
 const network={version:1,mode:"chain",upstream:{source:"xray",instanceId:"shared"},exitProxyId:"b"};
 const response=await client.callTool({name:"update_profile",arguments:{profile_id:"p",network}});expect(response.isError).not.toBe(true);expect(profiles.update).toHaveBeenLastCalledWith("p",{network});
});
