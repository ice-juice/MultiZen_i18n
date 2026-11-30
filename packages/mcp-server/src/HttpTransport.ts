import { createServer, type IncomingMessage, type ServerResponse, type Server as HttpServer } from "node:http";
import type { Socket } from "node:net";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { timingSafeEqual } from "node:crypto";
import type { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

export interface HttpTransportOptions {
  port: number;
  host?: string;
  /** Optional bearer token; if set, requests must send Authorization: Bearer <token> */
  authToken?: string;
  /** The server factory wraps actual tool handlers in host lifecycle accounting.
   * Transport drain can then avoid waiting for responses cancelled by the SDK. */
  operationsExternallyTracked?: boolean;
}

/** Cap on a single Streamable-HTTP request body (JSON-RPC messages are tiny). */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** An error carrying the HTTP status the client should see. */
class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Embedded HTTP transport so external MCP clients can reach the running desktop
 * app without spawning a stdio child. Two transports are served side by side:
 *
 *   POST /mcp        — Streamable HTTP (the current MCP transport; Codex, Cursor,
 *                      modern clients connect here directly by URL, no bridge)
 *   GET  /sse        — open a legacy HTTP+SSE stream (kept for older clients /
 *                      Claude Desktop via `mcp-remote`)
 *   POST /messages   — send a message to the open SSE stream
 *   GET  /healthz    — liveness check
 *
 * The SSE path keeps one long-lived server instance (unchanged behaviour). The
 * Streamable HTTP path is STATELESS: each POST gets a fresh, ephemeral MCP
 * server + transport, so it never contends with the SSE stream for the single
 * low-level Server's transport slot. Every server is built from the same
 * factory and therefore shares one ActivityLog, so tool calls from either
 * transport still stream into the app's live feed.
 */
export class HttpTransport {
  private readonly server: HttpServer;
  private readonly opts: HttpTransportOptions;
  /** Host:port values accepted in the Host header (DNS-rebinding defence). */
  private readonly allowedHosts: string[];
  private sseTransport: SSEServerTransport | null = null;
  private createMcp: (() => McpServer) | null = null;
  private sseServer: McpServer | null = null;
  private shuttingDown = false;
  private stopping: Promise<void> | null = null;
  private readonly sockets = new Set<Socket>();
  private readonly handlers = new Set<Promise<void>>();
  private readonly rpcCalls = new Set<Promise<void>>();
  private readonly requestCleanups = new Set<() => void>();

  constructor(opts: HttpTransportOptions) {
    this.opts = opts;
    const host = opts.host ?? "127.0.0.1";
    // Only requests whose Host header names our own loopback endpoint are
    // served — this is what blocks a DNS-rebinding page from POSTing to
    // 127.0.0.1:<port>/mcp under an attacker hostname to drive the browser.
    // NOTE: this Host allowlist is sufficient BECAUSE we bind loopback. If the
    // server is ever bound to a non-loopback interface (e.g. 0.0.0.0), the
    // allowlist alone no longer protects it — set `authToken` as well.
    this.allowedHosts = Array.from(
      new Set([`${host}:${opts.port}`, `127.0.0.1:${opts.port}`, `localhost:${opts.port}`]),
    );
    this.server = createServer((req, res) => {
      const task = this.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500).end("request failed");
        else if (!res.writableEnded) res.end();
      });
      this.handlers.add(task);
      void task.then(() => this.handlers.delete(task));
    });
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
  }

  async start(createMcp: () => McpServer): Promise<void> {
    if (this.shuttingDown) throw new Error("MCP transport is shutting down");
    // Guardrail: this server exposes browser-control tools on loopback. It must
    // never come up unauthenticated. Auth is wired today; warn loudly if a
    // future change ever starts it without a token rather than failing silently
    // open. (Empty string counts as "no token" for the check in handle().)
    if (!this.opts.authToken) {
      process.stderr.write(
        "[multizen] WARNING: MCP HTTP transport starting WITHOUT an auth token — " +
          "the local control port is UNAUTHENTICATED and any local process can drive it.\n",
      );
    }
    this.createMcp = createMcp;
    // One long-lived server instance backs the SSE path (behaviour unchanged
    // from when start() took a pre-built server). /mcp builds its own per call.
    this.sseServer = createMcp();
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        this.server.off("listening", onListening);
        reject(err);
      };
      const onListening = (): void => {
        this.server.off("error", onError);
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.opts.port, this.opts.host ?? "127.0.0.1");
    });
  }

  /** Stop admitting work while already accepted handlers finish. */
  beginShutdown(): void {
    this.shuttingDown = true;
  }

  /** Wait for application work, not just HTTP response/socket lifetime.
   * Deliberately unbounded: the owning lifecycle controls timeout/forced exit. */
  async drain(): Promise<void> {
    this.beginShutdown();
    while (this.handlers.size || this.rpcCalls.size) {
      await Promise.allSettled([...this.handlers, ...this.rpcCalls]);
    }
  }

  /** Close only this server's connections. Call drain before destroying shared
   * application state; this bounded transport cleanup is not a work-drain ACK. */
  stop({ graceMs = 2000 }: { graceMs?: number } = {}): Promise<void> {
    this.beginShutdown();
    if (this.stopping) return this.stopping;
    const deadline = Number.isFinite(graceMs) ? Math.max(0, graceMs) : 2000;
    this.stopping = new Promise<void>((resolve) => {
      let done = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      const closeResources = async (): Promise<void> => {
        for (const cleanup of [...this.requestCleanups]) cleanup();
        const transport = this.sseTransport;
        const server = this.sseServer;
        this.sseTransport = null;
        this.sseServer = null;
        await Promise.allSettled([
          Promise.resolve().then(() => transport?.close()),
          Promise.resolve().then(() => server?.close()),
        ]);
      };
      const closed = new Promise<void>((closedResolve) => {
        this.server.close(() => closedResolve());
      });
      this.server.closeIdleConnections?.();
      timer = setTimeout(() => {
        // Never enumerate/process-kill other servers or the user's browser.
        for (const socket of this.sockets) socket.destroy();
        void closeResources().catch(() => {});
        finish();
      }, deadline);
      void Promise.all([closed, closeResources()]).then(finish, finish);
    });
    return this.stopping;
  }

  /** The SDK dispatches SSE messages without awaiting a tool handler. Keep
   * each JSON-RPC request pending until its result/error is actually sent.
   * If cancellation prevents any response, remain conservatively pending;
   * only the owner's explicit forced-exit path may bypass drain(). */
  private trackRpc(transport: Transport): void {
    if (this.opts.operationsExternallyTracked) return;
    const pending = new Map<string | number, Array<() => void>>();
    const receive = transport.onmessage;
    transport.onmessage = (message, extra) => {
      if ("method" in message && "id" in message) {
        let settle!: () => void;
        const task = new Promise<void>((resolve) => { settle = resolve; });
        this.rpcCalls.add(task);
        const queue = pending.get(message.id) ?? [];
        queue.push(() => { this.rpcCalls.delete(task); settle(); });
        pending.set(message.id, queue);
      }
      receive?.(message, extra);
    };
    const send = transport.send.bind(transport);
    transport.send = async (message, options) => {
      try {
        await send(message, options);
      } finally {
        if (!("method" in message) && "id" in message && message.id != null) {
          const queue = pending.get(message.id);
          queue?.shift()?.();
          if (queue?.length === 0) pending.delete(message.id);
        }
      }
    };
  }

  /** Constant-time bearer check; false if no/incorrect token when one is required. */
  private authOk(req: IncomingMessage): boolean {
    const token = this.opts.authToken;
    if (!token) return true; // auth disabled
    const expected = Buffer.from(`Bearer ${token}`);
    const got = Buffer.from(req.headers.authorization ?? "");
    // Length check first — timingSafeEqual throws on unequal lengths, and the
    // length itself isn't the secret.
    return got.length === expected.length && timingSafeEqual(got, expected);
  }

  /** Host header must name our own loopback endpoint (DNS-rebinding defence). */
  private hostAllowed(req: IncomingMessage): boolean {
    return this.allowedHosts.includes((req.headers.host ?? "").toLowerCase());
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.authOk(req)) {
      res.writeHead(401, { "content-type": "application/json" }).end(
        JSON.stringify({
          error: "unauthorized",
          detail:
            "Send 'Authorization: Bearer <token>'. The token is shown in MultiZen → Settings → MCP, or in the 'mcp-token' file in the app data directory.",
        }),
      );
      return;
    }

    const url = req.url ?? "/";
    if (this.shuttingDown && ((req.method === "POST" && (url.startsWith("/mcp") || url.startsWith("/messages"))) || url.startsWith("/sse"))) {
      res.writeHead(503, { "content-type": "application/json", connection: "close" }).end(JSON.stringify({ error: "shutting_down" }));
      return;
    }

    if (url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ ok: true, name: "multizen-mcp", connected: this.sseTransport !== null }),
      );
      return;
    }

    // Streamable HTTP (current MCP transport), stateless. Only POST carries a
    // JSON-RPC message; GET (server-push SSE) and DELETE (session teardown) are
    // meaningless without sessions, so reject them rather than spin up an
    // ephemeral server that would hold a never-closing stream open.
    if (url.startsWith("/mcp")) {
      if (req.method !== "POST") {
        res.writeHead(405, { allow: "POST" }).end("method not allowed");
        return;
      }
      await this.handleStreamable(req, res);
      return;
    }

    if (req.method === "GET" && url.startsWith("/sse")) {
      // The Streamable /mcp path validates Host via the SDK transport
      // (enableDnsRebindingProtection). The legacy SSE path has no such guard,
      // so enforce the same loopback Host allowlist here explicitly.
      if (!this.hostAllowed(req)) {
        res.writeHead(403).end("forbidden host");
        return;
      }
      if (!this.sseServer) {
        res.writeHead(503).end("mcp not started");
        return;
      }
      const transport = new SSEServerTransport("/messages", res);
      this.sseTransport = transport;
      await this.sseServer.connect(transport);
      this.trackRpc(transport);
      // SSE keeps the response open
      return;
    }

    if (req.method === "POST" && url.startsWith("/messages")) {
      if (!this.hostAllowed(req)) {
        res.writeHead(403).end("forbidden host");
        return;
      }
      if (!this.sseTransport) {
        res.writeHead(409).end("no SSE stream open");
        return;
      }
      try {
        await this.sseTransport.handlePostMessage(req, res);
      } catch (e) {
        res.writeHead(500).end((e as Error).message);
      }
      return;
    }

    res.writeHead(404).end("not found");
  }

  private async handleStreamable(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.createMcp) {
      res.writeHead(503).end("mcp not started");
      return;
    }
    const server = this.createMcp();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless — no session to persist
      enableJsonResponse: true, // reply with a single JSON body, simplest for clients
      enableDnsRebindingProtection: true,
      allowedHosts: this.allowedHosts,
    });
    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      this.requestCleanups.delete(cleanup);
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    };
    this.requestCleanups.add(cleanup);
    // The ephemeral server/transport live exactly as long as this request.
    res.on("close", cleanup);
    try {
      await server.connect(transport);
      this.trackRpc(transport);
      const body = await readJsonBody(req);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      const status = e instanceof HttpError ? e.statusCode : 500;
      if (!res.headersSent) res.writeHead(status).end((e as Error).message);
      cleanup();
    }
  }
}

/**
 * Read + JSON-parse a POST body, bounded, so a malformed/oversized/aborted body
 * can't hang or OOM us. Rejects with an {@link HttpError} carrying the right
 * status (413 too-large, 400 bad/empty/aborted) instead of a bare 500.
 */
function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    const cleanup = (): void => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onErr);
      req.off("close", onClose);
    };
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const onData = (c: Buffer): void => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        // Stop buffering; don't destroy the socket (that would race the
        // response write). The remaining upload is discarded when we reply.
        finish(() => reject(new HttpError(413, "request body too large")));
        return;
      }
      chunks.push(c);
    };
    const onEnd = (): void => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) {
        finish(() => reject(new HttpError(400, "empty request body")));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        finish(() => reject(new HttpError(400, "invalid JSON body")));
        return;
      }
      finish(() => resolve(parsed));
    };
    const onErr = (e: Error): void => finish(() => reject(e));
    // Client dropped after headers but before the body finished — settle so the
    // awaiting promise (and its buffered bytes) can't linger forever.
    const onClose = (): void =>
      finish(() => reject(new HttpError(400, "request aborted before body completed")));

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onErr);
    req.on("close", onClose);
  });
}
