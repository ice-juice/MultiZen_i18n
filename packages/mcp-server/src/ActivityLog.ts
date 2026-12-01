import { EventEmitter } from "node:events";

export interface ActivityEvent {
  id: string;
  timestamp: string;
  /** Tool name as called via MCP, e.g. "navigate" */
  tool: string;
  profileId?: string;
  /** Sanitized args (no secrets) */
  args: Record<string, unknown>;
  /** "ok" if completed, "error" if threw, "pending" if still running */
  status: "pending" | "ok" | "error";
  /** Result summary or error message */
  summary?: string;
  durationMs?: number;
}

interface ActivityLogEvents {
  event: (e: ActivityEvent) => void;
}

/**
 * Emits ActivityEvent for every MCP tool call. The renderer subscribes
 * via IPC, the desktop app shows them in real-time, and they can also
 * be piped to a JSONL file for audit.
 */
export class ActivityLog extends EventEmitter {
  private readonly buffer: ActivityEvent[] = [];
  private readonly maxBuffer = 500;

  override on<K extends keyof ActivityLogEvents>(event: K, listener: ActivityLogEvents[K]): this {
    return super.on(event, listener);
  }

  override emit<K extends keyof ActivityLogEvents>(
    event: K,
    ...args: Parameters<ActivityLogEvents[K]>
  ): boolean {
    return super.emit(event, ...args);
  }

  startCall(tool: string, args: Record<string, unknown>): ActivityEvent {
    const event: ActivityEvent = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: new Date().toISOString(),
      tool,
      profileId: typeof args.profile_id === "string" ? args.profile_id : undefined,
      args: sanitize(args),
      status: "pending",
    };
    this.push(event);
    return event;
  }

  finish(event: ActivityEvent, status: "ok" | "error", summary: string, startedAt: number): void {
    event.status = status;
    event.summary = summary.slice(0, 500);
    event.durationMs = Date.now() - startedAt;
    this.emit("event", event);
  }

  recent(limit = 200): ActivityEvent[] {
    return this.buffer.slice(-limit);
  }

  private push(e: ActivityEvent): void {
    this.buffer.push(e);
    if (this.buffer.length > this.maxBuffer) {
      this.buffer.splice(0, this.buffer.length - this.maxBuffer);
    }
    this.emit("event", e);
  }
}

function sanitize(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (["text", "goal", "value", "values", "expression", "evidence", "key", "apiKey", "api_key", "password", "headers", "authorization", "rules", "expected", "selector", "query", "params"].includes(k)) {
      out[k] = "[redacted]";
    } else if (k === "action" && v && typeof v === "object") {
      const a = v as Record<string, unknown>;
      out[k] = { op: a.op, target: a.target && typeof a.target === "object" && "ref" in a.target ? { ref: a.target.ref } : "[locator]" };
    } else if (k === "actions" && Array.isArray(v)) {
      out[k] = { count: v.length, operations: v.map(a => a && typeof a === "object" ? (a as Record<string, unknown>).op : "invalid") };
    } else if (k === "url" && typeof v === "string") {
      try { const url = new URL(v); out[k] = `${url.protocol}//${url.host}${url.pathname}`; } catch { out[k] = "[url]"; }
    } else if (k === "proxy" && v && typeof v === "object") {
      // create_profile / update_profile args carry proxy username/password in
      // cleartext. NEVER log them — the activity feed is rendered in the desktop
      // UI and can be piped to an audit file. Keep only the non-secret shape.
      const p = v as {
        type?: unknown;
        host?: unknown;
        port?: unknown;
        username?: unknown;
        password?: unknown;
      };
      out[k] = { type: p.type, host: p.host, port: p.port, hasAuth: Boolean(p.username || p.password) };
    } else if (k === "cookies" && Array.isArray(v)) {
      // set_cookies args carry cookie values (session tokens) in cleartext.
      // Redact each value in the audit trail; keep name/domain/etc. for context.
      out[k] = v.map(c => c && typeof c === "object" ? { name: (c as Record<string, unknown>).name, domain: (c as Record<string, unknown>).domain, value: "***" } : "invalid");
    } else if (v && typeof v === "object") {
      out[k] = Array.isArray(v) ? { count: v.length } : sanitize(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}
