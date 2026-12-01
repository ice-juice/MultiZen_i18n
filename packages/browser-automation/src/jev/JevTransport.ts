export const JEV_MODEL = "jev-1.14.0" as const;
export const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export class JevError extends Error {
  constructor(readonly code: string) { super(code); this.name = "JevError"; }
}
export interface JevResponse { answers: Record<string, unknown>; usage?: { input_tokens?: number; output_tokens?: number } }
export interface JevRequestContext {
  apiKey: string;
  configurationRevision: string;
  credentialRevision?: string;
  signal: AbortSignal;
  deadline: number;
  /** Counts every attempt, including retries, before network admission. */
  beforeRequest(): void;
  onUsage?(usage: { inputTokens?: number; outputTokens?: number }): void;
}

/** The host MUST inject AppNetwork.appFetch. There is deliberately no global
 * fetch default, proxy setting, alternate endpoint or environment lookup. */
export class JevTransport {
  private readonly failures = new Map<string, { count: number; until: number; auth: boolean }>();
  private readonly authFailures = new Set<string>();
  constructor(private readonly fetch: (url: string, options: RequestInit) => Promise<Response>, private readonly options: {
    now?: () => number; requestTimeoutMs?: number;
  } = {}) {}
  private now(): number { return (this.options.now ?? Date.now)(); }
  availability(revision: string, credentialRevision = revision): string | undefined {
    if (this.authFailures.has(credentialRevision)) return "JEV_AUTH_FAILED";
    const failure = this.failures.get(revision);
    if (failure?.auth) return "JEV_AUTH_FAILED";
    if (failure && failure.until > this.now()) return "JEV_COOLDOWN";
    return undefined;
  }
  clear(revision: string, credentialRevision = revision): void {
    this.failures.delete(revision);
    this.authFailures.delete(credentialRevision);
  }
  async request(state: unknown, questions: Record<string, unknown>, context: JevRequestContext): Promise<JevResponse> {
    if (!context.apiKey.trim()) throw new JevError("JEV_KEY_MISSING");
    const unavailable = this.availability(context.configurationRevision, context.credentialRevision);
    if (unavailable) throw new JevError(unavailable);
    for (let attempt = 0; attempt < 2; attempt++) {
      context.signal.throwIfAborted();
      const remaining = context.deadline - this.now();
      if (remaining <= 0) throw new JevError("BUDGET_EXCEEDED");
      context.beforeRequest();
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(Math.max(1, Math.min(remaining, this.options.requestTimeoutMs ?? 3000)))]);
      let retryAfterMs = 150;
      try {
        const response = await this.fetch(JEV_ENDPOINT, {
          method: "POST", headers: { authorization: `Bearer ${context.apiKey}`, "content-type": "application/json" },
          redirect: "error", cache: "no-store", signal,
          body: JSON.stringify({ model: JEV_MODEL, state, questions }),
        });
        if (!response.ok) {
          // Do not interpolate the remote response body, headers or URL into errors.
          await response.body?.cancel().catch(() => {});
          if (response.status === 401 || response.status === 403) {
            this.authFailures.add(context.credentialRevision ?? context.configurationRevision);
            throw new JevError("JEV_AUTH_FAILED");
          }
          if (response.status === 429) {
            const value = response.headers.get("retry-after");
            if (value) {
              const seconds = Number(value);
              retryAfterMs = Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : Math.max(0, Date.parse(value) - this.now());
              if (!Number.isFinite(retryAfterMs)) retryAfterMs = 150;
            }
            throw new JevError("JEV_RATE_LIMITED");
          }
          throw new JevError(response.status >= 500 ? "JEV_UNAVAILABLE" : "JEV_REQUEST_REJECTED");
        }
        const body = await readBoundedJson(response, signal);
        if (!body || typeof body !== "object" || Array.isArray(body)
          || !(body as JevResponse).answers || typeof (body as JevResponse).answers !== "object" || Array.isArray((body as JevResponse).answers))
          throw new JevError("INVALID_DECISION");
        this.failures.delete(context.configurationRevision);
        const usage = (body as JevResponse).usage;
        if (usage) context.onUsage?.({ inputTokens: tokenCount(usage.input_tokens), outputTokens: tokenCount(usage.output_tokens) });
        return body as JevResponse;
      } catch (error) {
        if (context.signal.aborted) throw new JevError("CANCELLED");
        const code = error instanceof JevError ? error.code : "JEV_NETWORK_UNAVAILABLE";
        if (!["JEV_NETWORK_UNAVAILABLE", "JEV_RATE_LIMITED", "JEV_UNAVAILABLE"].includes(code)) throw new JevError(code);
        const count = (this.failures.get(context.configurationRevision)?.count ?? 0) + 1;
        this.failures.set(context.configurationRevision, { count, auth: false, until: count >= 3 ? this.now() + 30_000 : 0 });
        if (attempt || count >= 3 || this.now() + retryAfterMs >= context.deadline) throw new JevError(code);
        await delay(retryAfterMs, context.signal);
      }
    }
    throw new JevError("JEV_UNAVAILABLE");
  }
}
function tokenCount(value: unknown): number | undefined { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined; }

async function readBoundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new JevError("INVALID_DECISION");
  const chunks: Uint8Array[] = []; let size = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > 256 * 1024) { await reader.cancel(); throw new JevError("INVALID_DECISION"); }
      chunks.push(next.value);
    }
    signal.throwIfAborted();
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw new JevError("INVALID_DECISION"); }
  } finally { signal.removeEventListener("abort", cancel); reader.releaseLock(); }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    const abort = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(new JevError("CANCELLED")); };
    signal.addEventListener("abort", abort, { once: true });
  });
}
