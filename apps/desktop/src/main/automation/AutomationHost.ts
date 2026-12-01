import { safeStorage, shell } from "electron";
import { join } from "node:path";
import { PlaywrightExecutor } from "@multizen/browser-automation/execution";
import type { JevDecisionProvider, JevTransport } from "@multizen/browser-automation/jev";
import type { ProfileManager } from "@multizen/profile-manager";
import type { EngineRouter } from "../engineRouter";
import type { Page } from "playwright-core";
import { appFetch, applicationNetworkState, onApplicationNetworkChanged } from "../AppNetwork";
import { AutomationSessionRegistry } from "./AutomationSessionRegistry";
import { AutomationJournal } from "./AutomationJournal";
import { AutomationService, type AutomationDecisionSession } from "./AutomationService";
import { JevCredentialStore } from "./JevCredentialStore";
import { JevRuleStore } from "./JevRuleStore";
import { ExternalRuleEditor } from "./ExternalRuleEditor";
import { AutomationReportStore } from "./AutomationReportStore";
import { resolveAutomationPolicy } from "./AutomationPolicyResolver";

export class AutomationHost {
  readonly sessions: AutomationSessionRegistry;
  readonly executor: PlaywrightExecutor;
  readonly journal: AutomationJournal;
  readonly reports?: AutomationReportStore;
  readonly service: AutomationService;
  readonly credentials: JevCredentialStore;
  readonly rules: JevRuleStore;
  readonly editor: ExternalRuleEditor;
  private readonly unsubscribers: (() => void)[] = [];
  private credentialSignal = new AbortController();
  private readonly policySignals = new Map<string, AbortController>();
  private model?: { transport: JevTransport; provider: JevDecisionProvider };
  private preparingModel?: Promise<{ transport: JevTransport; provider: JevDecisionProvider }>;

  constructor(private readonly options: {
    userDataDir: string; profiles: ProfileManager; driver: EngineRouter;
    track<T>(work: () => Promise<T>): Promise<T>;
    changed?(): void;
  }) {
    this.sessions = new AutomationSessionRegistry(options.driver);
    this.executor = new PlaywrightExecutor({ pages: this.sessions });
    this.journal = new AutomationJournal(this.sessions.serviceGeneration, join(options.userDataDir, "automation-journal.db"));
    // Analytics has its own storage and retention; an analytics fault must not
    // disable ordinary automation or weaken the durable action journal.
    try { this.reports = new AutomationReportStore(this.sessions.serviceGeneration, join(options.userDataDir, "automation-reports.db"), { journal: this.journal }); }
    catch { /* Query endpoints report unavailable, ordinary tools stay usable. */ }
    this.credentials = new JevCredentialStore(join(options.userDataDir, "automation", "jev", "credential.json"), {
      isEncryptionAvailable: () => safeStorage.isEncryptionAvailable() && !(process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text"),
      encrypt: value => safeStorage.encryptString(value), decrypt: value => safeStorage.decryptString(value),
    });
    this.rules = new JevRuleStore({ userDataDir: options.userDataDir });
    this.editor = new ExternalRuleEditor(this.rules, { shell });
    this.service = new AutomationService({ pages: this.sessions, executor: this.executor, journal: this.journal, reports: this.reports,
      policy: (id, mode) => this.policy(id, mode), prepareDecision: id => this.prepare(id), track: options.track, changed: options.changed });
    this.unsubscribers.push(options.profiles.onAutomationPolicyChanged(id => {
      this.policySignals.get(id)?.abort(); this.policySignals.delete(id);
      this.service.cancelProfile(id, "POLICY_CHANGED"); options.changed?.();
    }));
    this.unsubscribers.push(this.credentials.onChanged(() => {
      this.credentialSignal.abort(); this.credentialSignal = new AbortController();
      this.service.cancelAll("KEY_REVOKED"); options.changed?.();
    }));
    this.unsubscribers.push(onApplicationNetworkChanged(() => { this.service.cancelAll("POLICY_CHANGED"); options.changed?.(); }));
    this.unsubscribers.push(this.rules.subscribe(() => options.changed?.()));
  }
  async initialize(): Promise<void> {
    // A rules/credential defect disables only Jev; ordinary automation is ready.
    await this.rules.initialize().catch(() => {});
  }
  async tabScope(profileId: string, page: Page) {
    const binding = await this.options.driver.getAutomationContext(profileId);
    binding.assertCurrent();
    if (page.isClosed() || page.context() !== binding.context) throw new Error("ENVIRONMENT_CHANGED");
    return { profileId, serviceGeneration: this.sessions.serviceGeneration, launchGeneration: binding.launchGeneration, tabId: await binding.tabId(page) };
  }
  policy(profileId: string, mode: "profile" | "standard" = "profile") {
    if (mode === "standard") return resolveAutomationPolicy({ requestKind: "run", mode });
    const policy = this.options.profiles.getAutomationPolicy(profileId);
    if (!policy.config.jevEnabled || policy.diagnostic) return resolveAutomationPolicy({ requestKind: "run", policy });
    const credential = this.credentials.status();
    const rules = this.rules.read();
    const network = applicationNetworkState();
    const unavailable = this.model?.transport.availability(this.configurationRevision(policy.revision, credential.credentialRevision, network.revision), credential.credentialRevision);
    if (unavailable === "JEV_AUTH_FAILED") return { effectiveMode: "standard" as const, availability: "unavailable" as const, reason: "JEV_AUTH_FAILED" as const };
    return resolveAutomationPolicy({ requestKind: "run", policy, credential, networkAvailable: network.available,
      rules: rules.jev_available ? "ready" : rules.validation_status === "invalid" ? "user_invalid" : "unavailable",
      cooldown: unavailable === "JEV_COOLDOWN", providerAvailable: unavailable !== "JEV_AUTH_FAILED" });
  }
  profileGet(profileId: string) { return { ...this.options.profiles.getAutomationPolicy(profileId), ...this.policy(profileId), runtime: this.service.profileRuntime(profileId) }; }
  assertReportProfile(profileId: string): void {
    if (!this.options.profiles.get(profileId)) throw Object.assign(new Error("PROFILE_NOT_FOUND"), { code: "PROFILE_NOT_FOUND" });
  }
  profileSet(profileId: string, revision: number, enabled: boolean) {
    this.options.profiles.setAutomationPolicy(profileId, revision, { jevEnabled: enabled });
    return this.profileGet(profileId);
  }
  status() {
    const network = applicationNetworkState();
    return { credential: this.credentials.status(), rules: this.rules.read(), network: { available: network.available }, model: "jev-1.14.0" as const };
  }
  async saveKey(value: string) { await this.credentials.save(value); return this.status(); }
  async deleteKey() { await this.credentials.delete(); return this.status(); }
  private configurationRevision(_policy: number, credential: string, network: string): string { return `${credential}:${network}:jev-1.14.0`; }
  private async getModel() {
    if (this.model) return this.model;
    this.preparingModel ??= import("@multizen/browser-automation/jev").then(({ JevTransport, JevDecisionProvider }) => {
      const transport = new JevTransport(appFetch);
      return this.model = { transport, provider: new JevDecisionProvider(transport) };
    }).catch(error => { this.preparingModel = undefined; throw error; });
    return this.preparingModel;
  }
  private async prepare(profileId: string): Promise<AutomationDecisionSession> {
    const policy = this.options.profiles.getAutomationPolicy(profileId);
    const credential = this.credentials.status();
    const network = applicationNetworkState();
    const resolution = this.policy(profileId);
    if (resolution.effectiveMode !== "jev") throw Object.assign(new Error(resolution.reason), { code: resolution.reason });
    let controller = this.policySignals.get(profileId);
    if (!controller) { controller = new AbortController(); this.policySignals.set(profileId, controller); }
    const signal = AbortSignal.any([controller.signal, this.credentialSignal.signal, network.signal]);
    const rules = await this.rules.snapshotForNewJob();
    const model = await this.getModel();
    const revision = this.configurationRevision(policy.revision, credential.credentialRevision, network.revision);
    const assertCurrent = () => {
      const currentPolicy = this.options.profiles.getAutomationPolicy(profileId);
      if (signal.aborted || !currentPolicy.config.jevEnabled || currentPolicy.revision !== policy.revision
        || this.credentials.status().credentialRevision !== credential.credentialRevision || applicationNetworkState().revision !== network.revision)
        throw Object.assign(new Error("POLICY_CHANGED"), { code: "POLICY_CHANGED" });
    };
    assertCurrent();
    return {
      revision, rulesSnapshotId: rules.id, signal, assertCurrent,
      decide: (input, context) => this.credentials.withCredential(credential.credentialRevision, key => model.provider.decide(input, {
        ...context, signal: AbortSignal.any([signal, context.signal]), apiKey: key.apiKey, credentialRevision: key.credentialRevision, configurationRevision: revision, rules,
      })),
    };
  }
  async test() {
    const credential = this.credentials.status(); const network = applicationNetworkState();
    const revision = this.configurationRevision(0, credential.credentialRevision, network.revision);
    const { transport } = await this.getModel(); transport.clear(revision, credential.credentialRevision);
    try {
      const response = await this.credentials.withCredential(credential.credentialRevision, key => transport.request({ sample: "MultiZen connection test" }, {
        connected: { type: "choice", instructions: "Choose ready for this synthetic connection test.", criteria: { ready: "The sample is a connection test" } },
      }, { apiKey: key.apiKey, credentialRevision: key.credentialRevision, configurationRevision: revision,
        signal: AbortSignal.any([network.signal, this.credentialSignal.signal]), deadline: Date.now() + 5000, beforeRequest: () => {} }));
      const connected = response.answers.connected as { choice?: unknown; probabilities?: { ready?: unknown } } | undefined;
      const probability = connected?.probabilities?.ready;
      if (connected?.choice !== "ready" || typeof probability !== "number" || !Number.isFinite(probability) || probability < 0 || probability > 1)
        throw Object.assign(new Error("INVALID_DECISION"), { code: "INVALID_DECISION" });
      await this.credentials.recordTest(credential.credentialRevision, { status: "passed", checkedAt: new Date().toISOString() });
    } catch (error) {
      const code = (error as { code?: string }).code;
      await this.credentials.recordTest(credential.credentialRevision, { status: "failed", checkedAt: new Date().toISOString(),
        reasonCode: code === "JEV_AUTH_FAILED" ? code : code === "JEV_NETWORK_UNAVAILABLE" ? code : "JEV_UNAVAILABLE" });
    }
    this.options.changed?.(); return this.status();
  }
  beginShutdown(): void { this.service.beginShutdown(); this.credentialSignal.abort(); }
  async drain(): Promise<void> { await this.service.drain(); this.executor.dispose(); this.rules.dispose(); }
  close(): void { for (const unsubscribe of this.unsubscribers) unsubscribe(); this.reports?.close(); this.journal.close(); }
}
