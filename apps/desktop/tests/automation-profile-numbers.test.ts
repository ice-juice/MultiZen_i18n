import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { ProfileManager } from "../../../packages/profile-manager/src/ProfileManager";
import { createMultizenMcpServer } from "../../../packages/mcp-server/src/server";
import { MockBrowserDriver } from "../../../packages/mcp-server/src/MockBrowserDriver";
import { ActivityLog } from "../../../packages/mcp-server/src/ActivityLog";
import type { AutomationMcpGateway } from "../../../packages/mcp-server/src/automation";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
function workspace() {
  const root = mkdtempSync(join(tmpdir(), "multizen-numbers-"));
  cleanups.push(() => {
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith("multizen-numbers-")) throw new Error("Unexpected test path");
    rmSync(root, { recursive: true, force: true });
  });
  const dbPath = join(root, "profiles.db"), profilesRoot = join(root, "profiles");
  const open = () => { const manager = new ProfileManager({ dbPath, profilesRoot }); cleanups.push(() => manager.close()); return manager; };
  return { root, dbPath, profilesRoot, open };
}
async function mcp(gateway?: AutomationMcpGateway) {
  const f = workspace(), manager = f.open();
  const driver = new MockBrowserDriver(), activityLog = new ActivityLog();
  const { server } = createMultizenMcpServer({ profileManager: manager, browserDriver: driver, activityLog, automation: gateway });
  const client = new Client({ name: "profile-number-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport); await client.connect(clientTransport);
  cleanups.push(async () => { await client.close(); await server.close(); });
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await client.callTool({ name, arguments: args });
    const text = (response.content as Array<{ type: string; text?: string }>).find(c => c.type === "text")!.text!;
    return { data: JSON.parse(text), error: response.isError === true };
  };
  return { ...f, manager, driver, activityLog, client, call };
}

describe("persistent environment numbers", () => {
  it("backfills legacy profiles deterministically without changing saved identity or metadata", () => {
    const f = workspace(); const db = new Database(f.dbPath);
    db.exec(`CREATE TABLE profiles(id TEXT PRIMARY KEY,name TEXT NOT NULL,notes TEXT,tags TEXT NOT NULL DEFAULT '[]',proxy TEXT,fingerprint TEXT NOT NULL,data_dir TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,last_opened_at TEXT)`);
    const insert = db.prepare("INSERT INTO profiles(id,name,notes,fingerprint,data_dir,created_at,updated_at) VALUES(?,?,?,?,?,?,?)");
    insert.run("later", "Same name", "keep notes", "{}", join(f.profilesRoot, "later"), "2024-02-01", "2025-01-01");
    insert.run("earlier", "Same name", null, "{}", join(f.profilesRoot, "earlier"), "2024-01-01", "2025-01-02");
    db.close();
    const manager = f.open();
    expect(manager.get("earlier")).toMatchObject({ id: "earlier", profileNumber: 1, createdAt: "2024-01-01", updatedAt: "2025-01-02" });
    expect(manager.get("later")).toMatchObject({ profileNumber: 2, notes: "keep notes", fingerprint: {} });
    const again = f.open();
    expect(again.get("earlier")?.profileNumber).toBe(1);
    expect(again.create({ name: "new" }).profileNumber).toBe(3);
  });
  it("preserves numbers across renames, reopen and multiple manager connections", () => {
    const f = workspace(), a = f.open(), b = f.open();
    const first = a.create({ name: "same" }), second = b.create({ name: "same" });
    expect([first.profileNumber, second.profileNumber]).toEqual([1, 2]);
    a.update(first.id, { name: "renamed", tags: ["new-tag"] }); a.markOpened(first.id);
    expect(b.get(first.id)?.profileNumber).toBe(1);
    expect(f.open().list().find(p => p.id === second.id)?.profileNumber).toBe(2);
  });
  it("never reuses deleted numbers, even after all environments are deleted and reopened", () => {
    const f = workspace(), manager = f.open(); const p = manager.create({ name: "temporary" });
    manager.delete(p.id);
    expect(manager.getIdByNumber(p.profileNumber!)).toBeNull();
    expect(manager.getIdByNumber(p.profileNumber!, true)).toBe(p.id);
    expect(f.open().create({ name: "next" }).profileNumber).toBe(2);
  });
  it("assigns a fresh local number when importing and rejects external edits to it", () => {
    const manager = workspace().open(); const source = manager.create({ name: "source" });
    const imported = manager.insertImported({ ...source, id: "imported", dataDir: join(source.dataDir, "imported"), profileNumber: 999 });
    expect(imported.profileNumber).toBe(2);
    expect(() => manager.update(source.id, { profileNumber: 2 } as any)).toThrow("PROFILE_NUMBER_READ_ONLY");
    expect(() => manager.create({ name: "override", profile_number: 2 } as any)).toThrow("PROFILE_NUMBER_READ_ONLY");
    expect(manager.get(source.id)?.profileNumber).toBe(1);
  });
});

describe("MCP environment-number selection", () => {
  it("creates, lists, launches, updates, closes and deletes the exact numbered environment", async () => {
    const f = await mcp();
    const first = await f.call("create_profile", { name: "same" }), second = await f.call("create_profile", { name: "same" });
    expect(first.data.profile_number).toBe(1); expect(second.data.profile_number).toBe(2);
    expect((await f.call("list_profiles", {})).data.profiles.map((p: any) => p.profile_number).sort()).toEqual([1, 2]);
    expect((await f.call("launch_profile", { profile_number: 2 })).data.id).toBe(second.data.id);
    expect(f.driver.isRunning(first.data.id)).toBe(false);
    expect((await f.call("update_profile", { profile_number: 2, name: "new name" })).data.profile_number).toBe(2);
    await f.call("close_profile", { profile_number: 2 }); expect(f.driver.isRunning(second.data.id)).toBe(false);
    expect((await f.call("delete_profile", { profile_number: 1 })).data.deleted).toBe(first.data.id);
    expect(f.manager.get(second.data.id)).not.toBeNull();
    expect((await f.call("create_profile", { name: "after deletion" })).data.profile_number).toBe(3);
  });
  it("rejects unknown, invalid and conflicting selectors before any browser mutation", async () => {
    const f = await mcp(); const a = f.manager.create({ name: "a" }), b = f.manager.create({ name: "b" });
    const launch = vi.spyOn(f.driver, "launch");
    for (const value of [0, -1, 1.2, "1", 9007199254740992]) expect((await f.call("launch_profile", { profile_number: value })).data.error.code).toBe("INVALID_INPUT");
    expect((await f.call("launch_profile", { profile_number: 99 })).data.error.code).toBe("PROFILE_NUMBER_NOT_FOUND");
    expect((await f.call("launch_profile", { profile_number: a.profileNumber, profile_id: b.id })).data.error.code).toBe("PROFILE_SELECTOR_MISMATCH");
    expect((await f.call("create_profile", { name: "x", profile_number: 4 })).data.error.code).toBe("PROFILE_NUMBER_READ_ONLY");
    expect(launch).not.toHaveBeenCalled();
    expect((await f.call("launch_profile", { profile_id: a.id })).error).toBe(false);
    expect((await f.call("launch_profile", { profile_number: a.profileNumber, profile_id: a.id })).error).toBe(false);
  });
  it("resolves modern selectors once and preserves mandatory page scopes and task parameters", async () => {
    const calls = vi.fn(async (_name: string, args: any) => ({ received: args }));
    const f = await mcp({ call: calls, legacy: async (_name, _args, fallback) => fallback() });
    const a = f.manager.create({ name: "a" }), b = f.manager.create({ name: "b" });
    const scope = { profile_id: a.id, service_generation: "g", launch_generation: "l", tab_id: "tab" };
    expect((await f.call("browser_snapshot", { profile_number: a.profileNumber })).data.received).toEqual({ profile_id: a.id });
    const input = { profile_number: a.profileNumber, page_scope: scope, request_id: "single", action: { op: "scroll", y: 10 } };
    const action = await f.call("browser_action", input);
    expect(action.data.received.page_scope).toEqual(scope); expect(action.data.received).not.toHaveProperty("profile_number");
    const before = calls.mock.calls.length;
    expect((await f.call("browser_action", { ...input, profile_number: b.profileNumber })).data.error.code).toBe("PROFILE_SELECTOR_MISMATCH");
    expect(calls).toHaveBeenCalledTimes(before);
    const tools = await f.client.listTools(); const validator = new AjvJsonSchemaValidator();
    const validate = (name: string, args: any) => validator.getValidator(tools.tools.find(t => t.name === name)!.inputSchema)(args).valid;
    expect(validate("launch_profile", { profile_number: 1 })).toBe(true);
    expect(validate("launch_profile", {})).toBe(false);
    expect(validate("browser_action", input)).toBe(true);
    expect(validate("browser_action", { profile_number: 1, action: input.action, request_id: "x" })).toBe(false);
    expect(validate("browser_job_status", { profile_number: 1 })).toBe(false);
    expect(validate("browser_job_status", { profile_number: 1, job_id: "job" })).toBe(true);
  });
  it("allows deleted-number history filters but never resurrects the environment for actions", async () => {
    const call = vi.fn(async (_name: string, args: any) => ({ received: args }));
    const f = await mcp({ call, legacy: async (_name, _args, fallback) => fallback() });
    const p = f.manager.create({ name: "historical" }); f.manager.delete(p.id);
    expect((await f.call("automation_get_report", { profile_number: p.profileNumber, report_id: "pinned" })).data.received.profile_id).toBe(p.id);
    expect((await f.call("launch_profile", { profile_number: p.profileNumber })).data.error.code).toBe("PROFILE_NUMBER_NOT_FOUND");
    expect((await f.call("automation_task", { profile_number: p.profileNumber, action: "begin", request_id: "new" })).data.error.code).toBe("PROFILE_NUMBER_NOT_FOUND");
  });
});
