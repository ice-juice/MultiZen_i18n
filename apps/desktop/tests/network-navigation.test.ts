import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { CdpSession } from "../../../packages/cdp-driver/src/CdpSession";
afterEach(() => vi.useRealTimers());
function fixture(navigate: () => Promise<any>, evaluate = async () => ({ result: { value: '{"url":"https://target.invalid","title":"ok"}' } })) {
  const events = new EventEmitter();
  const client = Object.assign(events, { Page: { loadEventFired: (listener: () => void) => { events.on("Page.loadEventFired", listener); return () => events.removeListener("Page.loadEventFired", listener); }, navigate: vi.fn(navigate), stopLoading: vi.fn(async () => {}) }, Runtime: { evaluate: vi.fn(evaluate) } });
  const session = new CdpSession({ port: 1 });
  (session as any).client = client;
  return { client, session };
}
it("bounds a stuck navigation command and removes its load subscription", async () => {
  vi.useFakeTimers(); const { client, session } = fixture(() => new Promise(() => {}));
  const outcome = expect(session.navigate("https://target.invalid", { timeoutMs: 30 })).rejects.toThrow("timed out");
  await vi.advanceTimersByTimeAsync(31); await outcome;
  expect(client.listenerCount("Page.loadEventFired")).toBe(0); expect(client.Page.stopLoading).toHaveBeenCalledOnce();
});
it("reports a proxy error instead of treating an error page as a successful navigation", async () => {
  const { client, session } = fixture(async () => ({ errorText: "net::ERR_SOCKS_CONNECTION_FAILED" }));
  await expect(session.navigate("https://target.invalid")).rejects.toThrow("ERR_SOCKS_CONNECTION_FAILED");
  expect(client.Runtime.evaluate).not.toHaveBeenCalled(); expect(client.listenerCount("Page.loadEventFired")).toBe(0);
});
it("includes metadata read in the same timeout budget", async () => {
  vi.useFakeTimers(); const { client, session } = fixture(async () => ({}), () => new Promise(() => {}));
  const outcome = expect(session.navigate("https://target.invalid", { timeoutMs: 30 })).rejects.toThrow("timed out");
  client.emit("Page.loadEventFired"); await vi.advanceTimersByTimeAsync(31); await outcome;
  expect(client.listenerCount("Page.loadEventFired")).toBe(0);
});
