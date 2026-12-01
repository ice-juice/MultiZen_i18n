import { randomUUID } from "node:crypto";

export const JEV_MODEL = "jev-1.14.0" as const;
export const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export class JevError extends Error {
  constructor(readonly code: string) { super(code); this.name = "JevError"; }
}
export interface JevResponse { model?: string; answers: Record<string, unknown>; usage?: { input_tokens?: number; output_tokens?: number } }
/** Metadata only. Never includes request/response bodies, headers, values or errors supplied by the remote service. */
export interface JevRequestTelemetry {
  phase: "started" | "finished";
  requestId: string;
  attemptIndex: number;
  requestedModel: string;
  actualModel: string | null;
  startedAt: number;
  startedMonoMs: number;
  clockDomain: "node_performance";
  durationMs: number | null;
  status: "pending" | "succeeded" | "failed" | "cancelled";
  httpStatus: number | null;
  errorCode: string | null;
  usage: { inputTokens: number | null; outputTokens: number | null };
}
export interface JevRequestContext {
  apiKey: string;
  configurationRevision: string;
  credentialRevision?: string;
  signal: AbortSignal;
  deadline: number;
  /** Counts every attempt, including retries, before network admission. */
  beforeRequest(): void;
  onUsage?(usage: { inputTokens?: number; outputTokens?: number }): void;
  /** Best-effort observation. Throwing cannot turn a completed request into a retry. */
  onRequest?(event: JevRequestTelemetry): void;
}

/** The host MUST inject AppNetwork.appFetch. There is deliberately no global
 * fetch default, proxy setting, alternate endpoint or environment lookup. */
export class JevTransport {
  private readonly failures = new Map<string, { count: number; until: number; auth: boolean }>();
  private readonly authFailures = new Set<string>();
  constructor(private readonly fetch: (url: string, options: RequestInit) => Promise<Response>, private readonly options: {
    now?: () => number; monotonicNow?: () => number; requestTimeoutMs?: number;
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
    // Request preparation is not HTTP time. Build once before admitting an
    // attempt, and never classify serialization failure as a network retry.
    let requestBody: string;
    try { requestBody = JSON.stringify({ model: JEV_MODEL, state, questions }); }
    catch { throw new JevError("JEV_REQUEST_REJECTED"); }
    for (let attempt = 0; attempt < 2; attempt++) {
      context.signal.throwIfAborted();
      const remaining = context.deadline - this.now();
      if (remaining <= 0) throw new JevError("BUDGET_EXCEEDED");
      context.beforeRequest();
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(Math.max(1, Math.min(remaining, this.options.requestTimeoutMs ?? 3000)))]);
      let retryAfterMs = 150;
      const monotonicNow = this.options.monotonicNow ?? (() => performance.now());
      const event: JevRequestTelemetry = { phase: "started", requestId: randomUUID(), attemptIndex: attempt,
        requestedModel: JEV_MODEL, actualModel: null, startedAt: this.now(), startedMonoMs: monotonicNow(),
        clockDomain: "node_performance", durationMs: null, status: "pending", httpStatus: null,
        errorCode: null, usage: { inputTokens: null, outputTokens: null } };
      observe(context.onRequest, { ...event, usage: { ...event.usage } });
      let transportFinishedMonoMs: number | undefined;
      try {
        // The pending event is durable before fetch for crash accounting. Its
        // finished update supplies the exact transport start, excluding that
        // recording callback and any request construction from HTTP duration.
        event.startedAt = this.now(); event.startedMonoMs = monotonicNow();
        const response = await this.fetch(JEV_ENDPOINT, {
          method: "POST", headers: { authorization: `Bearer ${context.apiKey}`, "content-type": "application/json" },
          redirect: "error", cache: "no-store", signal,
          body: requestBody,
        });
        event.httpStatus = response.status;
        // Account for valid usage even when an HTTP error or malformed decision
        // makes the response unusable. Reading stays bounded by bytes and signal.
        let body: unknown;
        const bodyRead = () => { transportFinishedMonoMs = monotonicNow(); };
        if (response.ok) body = await readBoundedJson(response, signal, bodyRead);
        else {
          try { body = await readBoundedJson(response, signal, bodyRead); }
          catch {
            transportFinishedMonoMs ??= monotonicNow();
            // The HTTP status remains authoritative; never log the body.
          }
        }
        if (body && typeof body === "object" && !Array.isArray(body)) {
          const responseData = body as Record<string, unknown>;
          const candidate = responseData.model;
          // A provider can echo the credential in any string field, including
          // an otherwise well-formed model ID. Known secrets never enter events
          // or the returned response model, regardless of its character set.
          event.actualModel = typeof candidate === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(candidate)
            && !candidate.includes(context.apiKey) && !candidate.includes(context.apiKey.trim()) ? candidate : null;
          const usage = responseData.usage;
          if (usage && typeof usage === "object" && !Array.isArray(usage)) {
            const inputTokens = tokenCount((usage as Record<string, unknown>).input_tokens);
            const outputTokens = tokenCount((usage as Record<string, unknown>).output_tokens);
            event.usage = { inputTokens: inputTokens ?? null, outputTokens: outputTokens ?? null };
            if (inputTokens !== undefined || outputTokens !== undefined) observe(context.onUsage, { inputTokens, outputTokens });
          }
        }
        if (!response.ok) {
          // Do not interpolate the remote response body, headers or URL into errors.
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
        if (!body || typeof body !== "object" || Array.isArray(body)
          || !(body as JevResponse).answers || typeof (body as JevResponse).answers !== "object" || Array.isArray((body as JevResponse).answers))
          throw new JevError("INVALID_DECISION");
        this.failures.delete(context.configurationRevision);
        event.status = "succeeded";
        return { answers: (body as JevResponse).answers,
          ...(event.actualModel === null ? {} : { model: event.actualModel }),
          ...(event.usage.inputTokens === null && event.usage.outputTokens === null ? {} : {
            usage: { input_tokens: event.usage.inputTokens ?? undefined, output_tokens: event.usage.outputTokens ?? undefined },
          }) };
      } catch (error) {
        transportFinishedMonoMs ??= monotonicNow();
        if (context.signal.aborted) {
          event.status = "cancelled"; event.errorCode = "CANCELLED";
          throw new JevError("CANCELLED");
        }
        const code = error instanceof JevError ? error.code : "JEV_NETWORK_UNAVAILABLE";
        event.status = "failed"; event.errorCode = code;
        if (!["JEV_NETWORK_UNAVAILABLE", "JEV_RATE_LIMITED", "JEV_UNAVAILABLE"].includes(code)) throw new JevError(code);
        const count = (this.failures.get(context.configurationRevision)?.count ?? 0) + 1;
        this.failures.set(context.configurationRevision, { count, auth: false, until: count >= 3 ? this.now() + 30_000 : 0 });
        if (attempt || count >= 3 || this.now() + retryAfterMs >= context.deadline) throw new JevError(code);
      } finally {
        // Emit before retry backoff; HTTP duration must not include the delay.
        const elapsed = (transportFinishedMonoMs ?? monotonicNow()) - event.startedMonoMs;
        observe(context.onRequest, { ...event, phase: "finished", durationMs: Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null,
          usage: { ...event.usage } });
      }
      await delay(retryAfterMs, context.signal);
    }
    throw new JevError("JEV_UNAVAILABLE");
  }
}
function tokenCount(value: unknown): number | undefined { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined; }

function observe<T>(listener: ((event: T) => void) | undefined, event: T): void {
  try { listener?.(event); } catch { /* Telemetry failure never repeats a request. */ }
}

async function readBoundedJson(response: Response, signal: AbortSignal, bodyRead: () => void): Promise<unknown> {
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
    // Capture response completion before UTF-8 decoding, JSON parsing, schema
    // validation, usage accounting or any optional recorder runs.
    bodyRead();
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
