import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { assertProxyRole, networkError, normalizeProfileNetwork, normalizeProxyEndpoint } from "@multizen/types";
import type { NetworkRouteSummary, Profile, ProfileNetwork, ProfileNetworkState, ProxyEndpoint, ProxyUsage } from "@multizen/types";
import type { ProfileManager } from "@multizen/profile-manager";
import { startRouteBridge, type BridgeHandle } from "./socks5Bridge";
import { probeProxyGeo, type ProxyGeoResult } from "./proxyGeo";
import { RouteHttpsAgent } from "./network/RouteHttpsAgent";
import { diagnoseRoute, diagnosticUrl } from "./network/diagnoseRoute";
import type { DiagnosticRequest, NetworkDiagnosticReport } from "@multizen/types";
import type { VlessRuntimeService, XrayLease } from "./xray/VlessRuntimeService";

export interface ApplicationRoute { mode: "system" | "direct" | "proxy" | "xray"; instanceId?:string; endpoint?: ProxyEndpoint; id?: string; revision?: number; }
export interface ResolvedProfileRoute {
  summary: NetworkRouteSummary;
  hops: ProxyEndpoint[];
  refs: Array<{ id: string; role: "upstream" | "exit" }>;
  direct: boolean;
  instance?: {id:string;generation:string};
}
export interface RunningProfileRoute extends ResolvedProfileRoute { bridge?: BridgeHandle; lease?:XrayLease; profileId: string; profileName: string; }
interface Dependencies {
  xray?:VlessRuntimeService;
  profiles: ProfileManager;
  getApplicationRoute(): ApplicationRoute;
  /** Injectable only for deterministic state/race tests. Production uses RouteHttpsAgent. */
  probe?: (route: ResolvedProfileRoute, timeoutMs: number) => Promise<ProxyGeoResult>;
}

/** Owns one immutable route per running profile, shared by both browser drivers.
 * No active credentials/transport objects are returned in UI state. */
export class ProfileNetworkService {
  private readonly key = randomBytes(32);
  private readonly active = new Map<string, RunningProfileRoute>();
  private readonly pending = new Map<string, Promise<RunningProfileRoute>>();
  private readonly testing = new Map<string, ResolvedProfileRoute>();
  private disposed = false;
  private readonly diagnostics = new Set<AbortController>();
  constructor(private readonly deps: Dependencies) {}

  resolve(profile: Pick<Profile, "network" | "proxy">): ResolvedProfileRoute {
    const network = profile.network === undefined ? undefined : normalizeProfileNetwork(profile.network);
    const mode = network?.mode ?? "legacy";
    const hops: ProxyEndpoint[] = [];
    const refs: ResolvedProfileRoute["refs"] = [];
    const labels: NetworkRouteSummary["hops"] = [];
    const revisions: unknown[] = [];
    let direct = network?.mode === "direct";
    let instance:ResolvedProfileRoute["instance"];
    const xray=(id:string):void=>{if(!this.deps.xray)throw networkError("XRAY_NOT_READY");const r=this.deps.xray.inspect(id);hops.push(r.endpoint);instance={id,generation:r.generation};revisions.push([id,r.generation]);labels.push({id,name:r.name+" · "+r.node.name,type:"vless",host:r.node.host,port:r.node.port,hasAuth:true});};
    const catalog = (id: string, role: "upstream" | "exit"): void => {
      const record = this.deps.profiles.proxies.get(id);
      assertProxyRole(record, role);
      const endpoint = this.deps.profiles.proxies.resolve(id);
      hops.push(endpoint); refs.push({ id, role }); revisions.push([id, record.revision]);
      labels.push({ id, name: record.name, type: record.type, host: record.host, port: record.port, hasAuth: record.hasAuth });
    };
    const application = (required: boolean): void => {
      const app = this.deps.getApplicationRoute();
      if(app.mode==="xray"){xray(app.instanceId!);return;}
      if (app.mode === "system") throw networkError("NETWORK_SYSTEM_UNSUPPORTED");
      if (app.mode === "direct") { if (required) throw networkError("NETWORK_UPSTREAM_REQUIRED"); direct = true; return; }
      if (!app.endpoint) throw networkError("NETWORK_UPSTREAM_REQUIRED");
      const endpoint = normalizeProxyEndpoint(app.endpoint);
      assertProxyRole({ type: endpoint.type, hasAuth: !!endpoint.username }, "upstream");
      hops.push(endpoint); revisions.push(["app", app.id, app.revision]);
      if (app.id) refs.push({ id: app.id, role: "upstream" });
      labels.push({ id: app.id, name: "MultiZen", type: endpoint.type, host: endpoint.host, port: endpoint.port, hasAuth: !!endpoint.username });
    };
    if (!network && profile.proxy) {
      const endpoint = normalizeProxyEndpoint(profile.proxy); hops.push(endpoint);
      labels.push({ name: "", type: endpoint.type, host: endpoint.host, port: endpoint.port, hasAuth: !!endpoint.username });
    } else if(network?.mode==="xray")xray(network.instanceId);
    else if (network?.mode === "app") application(false);
    else if (network?.mode === "profile") catalog(network.proxyId, "exit");
    else if (network?.mode === "chain") {
      if (network.upstream.source === "app") application(true); else if(network.upstream.source==="xray")xray(network.upstream.instanceId);else catalog(network.upstream.proxyId, "upstream");
      catalog(network.exitProxyId, "exit");
    }
    if (hops.length === 2 && hops[0]!.host === hops[1]!.host && hops[0]!.port === hops[1]!.port) throw networkError("NETWORK_LOOP");
    for (const hop of hops) for (const running of this.active.values()) {
      if (running.bridge && ["127.0.0.1", "localhost", "::1"].includes(hop.host) && hop.port === running.bridge.port) throw networkError("NETWORK_LOOP");
    }
    const fingerprint = createHmac("sha256", this.key).update(JSON.stringify({ network, hops, revisions, direct })).digest("hex");
    return { hops, refs, direct,instance, summary: { mode, fingerprint, hops: labels } };
  }

  prepare(profile: Profile): Promise<RunningProfileRoute> {
    if (this.disposed) return Promise.reject(networkError("NETWORK_ABORTED"));
    const existing = this.pending.get(profile.id); if (existing) return existing;
    const current = this.active.get(profile.id); if (current) return Promise.resolve(current);
    const route = this.resolve(profile);
    // Register synchronously, before listening: protects referenced records while starting.
    const running: RunningProfileRoute = { ...route, profileId: profile.id, profileName: profile.name };
    this.active.set(profile.id, running);
    const pending = (async () => {
      try {
        if(route.instance)running.lease=this.deps.xray!.acquire(route.instance.id,{id:profile.id,name:profile.name,kind:"environment"},route.instance.generation);
        if (route.hops.length) running.bridge = await startRouteBridge(route.hops,{signal:running.lease?.signal,assertRoute:running.lease?.assert});
        if (this.disposed || this.active.get(profile.id) !== running) { await running.bridge?.close(); throw networkError("NETWORK_ABORTED"); }
        return running;
      } catch (error) {running.lease?.release(); if (this.active.get(profile.id) === running) this.active.delete(profile.id); throw error; }
    })();
    this.pending.set(profile.id, pending);
    void pending.finally(() => { if (this.pending.get(profile.id) === pending) this.pending.delete(profile.id); }).catch(() => {});
    return pending;
  }
  current(id: string): RunningProfileRoute | undefined { return this.active.get(id); }
  async release(id: string): Promise<void> {
    const running = this.active.get(id);
    this.active.delete(id);
    const pending = this.pending.get(id);
    if (pending) await pending.catch(() => {});
    await running?.bridge?.close();
    running?.lease?.release();
  }
  async closeAll(): Promise<void> { this.disposed = true; for (const controller of this.diagnostics) controller.abort(); await Promise.all([...this.active.keys()].map(id => this.release(id))); }

  usage(id: string): ProxyUsage[] {
    const entries: ProxyUsage[] = [];
    for (const route of this.active.values()) for (const ref of route.refs) if (ref.id === id) entries.push({ kind: "running", id: route.profileId, name: route.profileName, role: ref.role });
    for (const [testId, route] of this.testing) for (const ref of route.refs) if (ref.id === id) entries.push({ kind: "test", id: testId, name: "", role: ref.role });
    return entries;
  }

  state(profile: Profile): ProfileNetworkState {
    const running = this.active.get(profile.id)?.summary;
    try {
      const saved = this.resolve(profile).summary;
      return structuredClone({ saved, running, pending: !!running && saved.fingerprint !== running.fingerprint });
    } catch (error) { return structuredClone({ running, savedError: (error as { errorCode?: string }).errorCode ?? "NETWORK_INVALID", pending: !!running }); }
  }

  async testDraft(network: ProfileNetwork | undefined, proxy?: Profile["proxy"]): Promise<{ route: NetworkRouteSummary; geo: ProxyGeoResult }> {
    const route = this.resolve({ network, proxy });
    return { route: route.summary, geo: await this.probe(route, 15_000) };
  }
  async testSaved(id: string): Promise<{ route: NetworkRouteSummary; geo: ProxyGeoResult; stale: boolean }> {
    const profile = this.deps.profiles.get(id); if (!profile) throw networkError("PROFILE_NOT_FOUND");
    const route = this.resolve(profile); const geo = await this.probe(route, 15_000);
    const stale = !this.persistGeoIfCurrent(id, route, geo);
    return { route: route.summary, geo, stale };
  }
  async probeRunning(id: string, timeoutMs = 4000): Promise<ProxyGeoResult> {
    const route = this.active.get(id); if (!route) throw networkError("NETWORK_NOT_RUNNING");
    const geo = await this.probe(route, timeoutMs);
    if (this.active.get(id) === route) this.persistGeoIfCurrent(id, route, geo);
    return geo;
  }
  async testRunning(id: string): Promise<{ route: NetworkRouteSummary; geo: ProxyGeoResult }> {
    const route = this.active.get(id); if (!route) throw networkError("NETWORK_NOT_RUNNING");
    return { route: structuredClone(route.summary), geo: await this.probe(route, 15_000) };
  }
  async testEndpoint(endpoint: ProxyEndpoint, id?: string): Promise<{ geo: ProxyGeoResult }> {
    const valid = normalizeProxyEndpoint(endpoint);
    const route: ResolvedProfileRoute = { direct: false, hops: [valid], refs: id ? [{ id, role: "exit" }] : [],
      summary: { mode: "profile", fingerprint: "", hops: [] } };
    return { geo: await this.probe(route, 15_000) };
  }
  async diagnose(request: DiagnosticRequest): Promise<NetworkDiagnosticReport> {
    if (this.disposed) throw networkError("NETWORK_ABORTED");
    if (!request || typeof request !== "object") throw networkError("NETWORK_INVALID");
    diagnosticUrl(request.target); // Validate the bounded public-target allowlist before any connection.
    let route: ResolvedProfileRoute;
    if (request.scope === "draft") route = this.resolve({ network: request.network });
    else if (request.scope === "saved") {
      const profile = this.deps.profiles.get(request.profileId); if (!profile) throw networkError("PROFILE_NOT_FOUND");
      route = this.resolve(profile);
    } else if (request.scope === "running") {
      const running = this.active.get(request.profileId); if (!running) throw networkError("NETWORK_NOT_RUNNING");
      route = running;
    } else if (request.scope === "catalog" || request.scope === "endpoint") {
      const endpoint = request.scope === "catalog" ? this.deps.profiles.proxies.resolve(request.proxyId) : this.deps.profiles.proxies.preview(request.input, request.proxyId);
      route = { direct: false, hops: [endpoint], refs: request.proxyId ? [{ id: request.proxyId, role: "exit" }] : [], summary: { mode: "profile", fingerprint: "", hops: [] } };
    } else throw networkError("NETWORK_INVALID");
    // Legacy profiles without an explicit route may inherit OS/PAC settings.
    // A Node direct socket cannot truthfully diagnose that browser route.
    if (!route.direct && route.hops.length === 0) throw networkError("NETWORK_SYSTEM_UNSUPPORTED");
    const id = randomUUID();
    const lease = route.instance ? this.deps.xray!.acquire(route.instance.id, { id, name: "Network diagnostic", kind: "test" }, route.instance.generation) : undefined;
    this.testing.set(id, route);
    const controller = new AbortController(); this.diagnostics.add(controller);
    try {
      const result = await diagnoseRoute(route.hops, request.target, { scope: request.scope, routeMode: route.summary.mode, signal: lease ? AbortSignal.any([controller.signal, lease.signal]) : controller.signal, assertRoute: lease?.assert });
      if (request.scope === "saved") {
        const latest = this.deps.profiles.get(request.profileId);
        try { result.stale = !latest || this.resolve(latest).summary.fingerprint !== route.summary.fingerprint; } catch { result.stale = true; }
      } else if (request.scope === "running") result.stale = this.active.get(request.profileId) !== route;
      return result;
    } finally { controller.abort(); this.diagnostics.delete(controller); lease?.release(); this.testing.delete(id); }
  }
  private persistGeoIfCurrent(id: string, route: ResolvedProfileRoute, geo: ProxyGeoResult): boolean {
    const latest = this.deps.profiles.get(id); if (!latest) return false;
    try {
      if (this.resolve(latest).summary.fingerprint !== route.summary.fingerprint) return false;
      this.deps.profiles.setProxyCountry(id, geo.country.toLowerCase()); return true;
    } catch { return false; }
  }
  private async probe(route: ResolvedProfileRoute, timeoutMs: number): Promise<ProxyGeoResult> {
    if (this.disposed) throw networkError("NETWORK_ABORTED");
    const id = randomUUID();
    const lease=route.instance?this.deps.xray!.acquire(route.instance.id,{id,name:"Route test",kind:"test"},route.instance.generation):undefined;
    this.testing.set(id, route);
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeoutMs);
    const signal=lease?AbortSignal.any([controller.signal,lease.signal]):controller.signal;
    const agent = new RouteHttpsAgent(route.hops, signal,lease?.assert);
    try {
      if (this.deps.probe) return await this.deps.probe(route, timeoutMs);
      return await probeProxyGeo({ type: "http", host: "127.0.0.1", port: 1 }, { agent, timeoutMs });
    } finally { controller.abort(); clearTimeout(timer); agent.destroy();lease?.release(); this.testing.delete(id); }
  }
}
