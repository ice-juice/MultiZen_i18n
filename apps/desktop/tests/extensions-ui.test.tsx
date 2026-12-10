import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInstance, type i18n } from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { useState, type ReactElement } from "react";
import type { ExtensionApplyPreview, ExtensionArtifactV2, ExtensionConfig, ExtensionDraft, ExtensionJob, ExtensionLibraryEntry, ExtensionRuntimeReport, ExtensionScanResult } from "@multizen/types";
import { resources } from "../src/shared/i18n/resources";
import { ApplyExtensionsDialog } from "../src/renderer/src/components/profile/ApplyExtensionsDialog";
import { ExtensionLibraryDialog } from "../src/renderer/src/components/profile/ExtensionLibraryDialog";
import { ExtractExtensionsDialog } from "../src/renderer/src/components/profile/ExtractExtensionsDialog";
import { ExtensionsSection } from "../src/renderer/src/components/profile/ExtensionsSection";
import { useExtensionDraft } from "../src/renderer/src/components/profile/useExtensionDraft";
import { ExtensionJobs, useExtensionJobs } from "../src/renderer/src/components/profile/ExtensionManagerShared";
import { UI_ERROR_MESSAGE_PREFIX } from "../src/shared/i18n/types";
import { NewProfileSheet } from "../src/renderer/src/components/profile/NewProfileSheet";
vi.mock("../src/renderer/src/lib/emojiTint", () => ({ emojiTint: () => "#a855f7" }));
vi.mock("../src/renderer/src/components/atoms/Cube", () => ({ Cube: () => null }));
vi.mock("@emoji-mart/react", () => ({ default: () => null }));
vi.mock("emoji-mart", () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const artifactId = "a".repeat(64), newerId = "b".repeat(64), firefoxId = "c".repeat(64);
const artifact: ExtensionArtifactV2 = { schemaVersion: 2, artifactId, family: "chromium", name: "Quiet Reader", version: "1.0.0", manifestVersion: 3, browserExtensionId: "a".repeat(32), identityMode: "preserved", format: "chromium-directory", digest: artifactId, normalizationVersion: 1, unpackedBytes: 100, signature: "not-applicable", requirements: { nativeMessaging: false }, pinnedInLibrary: true, source: { kind: "file", importedAt: "2026-12-11" } };
const entry: ExtensionLibraryEntry = { ...artifact, referenceCount: 0, profileIds: [], integrity: "valid" };
const newer: ExtensionLibraryEntry = { ...entry, artifactId: newerId, digest: newerId, version: "2.0.0" };
const ffEntry: ExtensionLibraryEntry = { ...entry, artifactId: firefoxId, family: "firefox", name: "Firefox Helper", format: "firefox-xpi", browserExtensionId: "helper@example.test" };
const binding: ExtensionConfig = { schemaVersion: 2, artifactId, bindingId: "binding-one", family: "chromium", browserExtensionId: artifact.browserExtensionId, id: artifact.browserExtensionId!, name: artifact.name, version: artifact.version, enabled: true, scope: "shared", dir: "", source: "file" };
const completedJob: ExtensionJob = { jobId: "job-one", operationId: "operation-one", kind: "extract", state: "completed", createdAt: "2026-12-11T10:00:00Z", updatedAt: "2026-12-11T10:00:02Z", items: [{ itemId: "item", profileId: "p1", artifactId, name: "Quiet Reader", state: "pending" }], artifactIds: [artifactId], cancelRequested: false };
const runtime: ExtensionRuntimeReport = { profileId: "p1", engine: "cloakbrowser", checkedAt: "2026-12-11", state: "pending", items: [{ bindingId: binding.bindingId, artifactId, name: artifact.name, expectedVersion: artifact.version, state: "pending" }] };
let language: i18n;
let api: ReturnType<typeof makeApi>;
let runtimeListener: ((report: ExtensionRuntimeReport) => void) | undefined;
let jobListener: ((job: ExtensionJob) => void) | undefined;

function draft(ids: string[], leaseId = "lease-one"): ExtensionDraft {
  return { leaseId, expiresAt: "2099-01-01T00:00:00Z", extensions: ids.map(id => ({ ...binding, artifactId: id, bindingId: `binding-${id}`, schemaVersion: 2, family: "chromium", scope: "shared" })) };
}
function makeApi() {
  return {
    settings: { get: vi.fn().mockResolvedValue({ browserEngine: "cloakbrowser", defaultSearchProvider: "duckduckgo" }) },
    fingerprint: { generate: vi.fn().mockResolvedValue({ device: "windows-laptop-intel", locale: "en-US", languages: ["en-US"], timezone: "UTC", screen: { width: 1280, height: 720 } }) },
    profiles: { list: vi.fn().mockResolvedValue([{ id: "p1", name: "Profile One", profileNumber: 1, engine: "cloakbrowser" }]), onRunningChanged: vi.fn(() => vi.fn()), create: vi.fn().mockResolvedValue({ id: "created" }) },
    extensions: {
      list: vi.fn().mockResolvedValue([binding]), runtimeStatus: vi.fn().mockResolvedValue(runtime), icon: vi.fn().mockResolvedValue(null),
      onInstalled: vi.fn(() => vi.fn()), onRuntimeChanged: vi.fn(callback => { runtimeListener = callback; return vi.fn(); }), onJobChanged: vi.fn(callback => { jobListener = callback; return vi.fn(); }),
      listJobs: vi.fn().mockResolvedValue([]), jobStatus: vi.fn().mockResolvedValue(completedJob), cancelJob: vi.fn().mockResolvedValue({ ...completedJob, state: "cancelled" }), revealOutput: vi.fn().mockResolvedValue(undefined),
      libraryList: vi.fn().mockResolvedValue([entry, newer]), importFile: vi.fn().mockResolvedValue([artifact]), importFolder: vi.fn().mockResolvedValue([artifact]), unpinLibraryEntry: vi.fn().mockResolvedValue({ ...entry, pinnedInLibrary: false }),
      previewApply: vi.fn().mockResolvedValue({ previewId: "preview", createdAt: "2026-12-11", rows: [] }), apply: vi.fn().mockResolvedValue({ ...completedJob, kind: "apply" }),
      scanInstalled: vi.fn(), extract: vi.fn().mockResolvedValue(completedJob), exportItems: vi.fn().mockResolvedValue({ ...completedJob, kind: "export", outputPath: "test-output.zip" }),
      prepareBindings: vi.fn(async (ids: string[], leaseId?: string) => draft(ids, leaseId)), renewDraft: vi.fn(async (id: string) => draft([artifactId], id)), releaseDraft: vi.fn().mockResolvedValue(undefined),
      prepareFromWebStore: vi.fn().mockResolvedValue(binding), remove: vi.fn().mockResolvedValue([]), toggle: vi.fn().mockResolvedValue([{ ...binding, enabled: false }]),
    },
  };
}
async function mount(element: ReactElement) { const result = render(<I18nextProvider i18n={language}>{element}</I18nextProvider>); await act(async () => {}); return result; }
beforeEach(async () => {
  language = createInstance(); await language.use(initReactI18next).init({ lng: "en", fallbackLng: "en", resources, interpolation: { escapeValue: false } });
  api = makeApi(); runtimeListener = undefined; jobListener = undefined;
  Object.defineProperty(window, "multizen", { configurable: true, value: api });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

describe("extension apply preview", () => {
  function preview(): ExtensionApplyPreview {
    const row = { profileId: "p1", profileName: "Profile One", artifactId, artifactName: "Quiet Reader", targetEngine: "cloakbrowser" as const, expectedRevision: 3, running: true, requestedVersion: "2.0.0" };
    return { previewId: "preview-one", createdAt: "2026-12-11", rows: [
      { ...row, artifactId: "d".repeat(64), artifactName: "New extension", status: "ready", allowedActions: ["add", "skip"] },
      { ...row, status: "conflict", currentVersion: "1.0.0", reasonCode: "EXT_VERSION_CONFLICT", allowedActions: ["replace", "skip"] },
      { ...row, artifactId: newerId, artifactName: "Disabled extension", status: "already-installed", existingEnabled: false, allowedActions: ["enable", "skip"] },
      { ...row, artifactId: firefoxId, artifactName: "Native extension", status: "native-conflict", allowedActions: ["skip"] },
    ] };
  }
  it("defaults conflicts, disabled existing bindings and native installations to skip, without restarting a running profile", async () => {
    api.extensions.previewApply.mockResolvedValue(preview());
    const onJob = vi.fn(); await mount(<ApplyExtensionsDialog artifactIds={[artifactId, newerId]} defaultProfileId="p1" onClose={vi.fn()} onJob={onJob} />);
    fireEvent.click(screen.getByRole("button", { name: "Check compatibility" }));
    await screen.findByText("Version or content conflict");
    expect(screen.getAllByText("Restart pending").length).toBe(4);
    fireEvent.click(screen.getByRole("button", { name: "Apply 1 items" }));
    await waitFor(() => expect(api.extensions.apply).toHaveBeenCalledOnce());
    const input = api.extensions.apply.mock.calls[0]![0];
    expect(input.decisions.map((item: { action: string }) => item.action)).toEqual(["add", "skip", "skip", "skip"]);
    expect(input.previewId).toBe("preview-one"); expect(onJob).toHaveBeenCalled();
  });
  it("requires explicit replacement and retains operationId when an uncertain apply is retried", async () => {
    const result = preview(); result.rows = [result.rows[1]!]; api.extensions.previewApply.mockResolvedValue(result);
    api.extensions.apply.mockRejectedValueOnce(new Error("transport unavailable"));
    await mount(<ApplyExtensionsDialog artifactIds={[artifactId]} defaultProfileId="p1" onClose={vi.fn()} onJob={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Check compatibility" }));
    const choice = await screen.findByRole("combobox", { name: "Action for Quiet Reader in Profile One" });
    expect((screen.getByRole("button", { name: "Apply 0 items" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(choice); fireEvent.click(screen.getByRole("option", { name: "Replace with selected version" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply 1 items" }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Apply 1 items" }));
    await waitFor(() => expect(api.extensions.apply).toHaveBeenCalledTimes(2));
    expect(api.extensions.apply.mock.calls[0]![0].operationId).toBe(api.extensions.apply.mock.calls[1]![0].operationId);
    expect(api.extensions.apply.mock.calls[1]![0].decisions[0].action).toBe("replace");
  });
  it("can save an unknown-engine selection without claiming compatibility was verified", async () => {
    const result = preview(); result.rows = [{ ...result.rows[0]!, status: "pending-verification", reasonCode: "EXT_ENGINE_NOT_READY" }];
    api.extensions.previewApply.mockResolvedValue(result);
    await mount(<ApplyExtensionsDialog artifactIds={[artifactId]} defaultProfileId="p1" onClose={vi.fn()} onJob={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Check compatibility" }));
    await screen.findByText("Add now, verify when the engine is ready");
    expect(screen.queryByText("Ready to add")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Apply 1 items" }));
    await waitFor(() => expect(api.extensions.apply).toHaveBeenCalledOnce());
    expect(api.extensions.apply.mock.calls[0]![0].decisions[0].action).toBe("add");
  });
});

describe("extension library", () => {
  it("shows zero-reference saved entries and selects only one version of an identity for a draft", async () => {
    const onStage = vi.fn().mockResolvedValue(undefined); await mount(<ExtensionLibraryDialog engine="cloakbrowser" onClose={vi.fn()} onJob={vi.fn()} onStage={onStage} />);
    const one = await screen.findByRole("checkbox", { name: "Select Quiet Reader 1.0.0" });
    const two = screen.getByRole("checkbox", { name: "Select Quiet Reader 2.0.0" });
    expect(screen.getAllByText("Used by 0 profiles").length).toBe(2);
    fireEvent.click(one); fireEvent.click(two); expect((one as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Add to new profile" }));
    await waitFor(() => expect(onStage).toHaveBeenCalledWith([newerId]));
    expect(api.extensions.apply).not.toHaveBeenCalled();
  });
  it("only opts into a new identity after the user selects it and keeps the import separate from binding", async () => {
    await mount(<ExtensionLibraryDialog engine="cloakbrowser" onClose={vi.fn()} onJob={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Import file" }));
    await waitFor(() => expect(api.extensions.importFile).toHaveBeenCalledWith({ family: "chromium", allowNewIdentity: false }));
    fireEvent.click(screen.getByText("Import options")); fireEvent.click(screen.getByRole("checkbox", { name: /Import with a new identity/ }));
    fireEvent.click(screen.getByRole("button", { name: "Import file" }));
    await waitFor(() => expect(api.extensions.importFile).toHaveBeenLastCalledWith({ family: "chromium", allowNewIdentity: true }));
    expect(api.extensions.apply).not.toHaveBeenCalled();
  });
  it("offers Firefox files while disabling unsupported directory import and survives language changes", async () => {
    api.extensions.libraryList.mockResolvedValue([ffEntry]);
    await mount(<ExtensionLibraryDialog engine="camoufox" onClose={vi.fn()} onJob={vi.fn()} />);
    await screen.findByText("Firefox Helper");
    expect((screen.getByRole("button", { name: "Import folder" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Firefox Helper 1.0.0" }));
    fireEvent.click(screen.getByRole("button", { name: "Import file", exact: true }));
    await screen.findByText("Saved 1 extensions to the library.");
    await act(async () => { await language.changeLanguage("zh-CN"); });
    expect(screen.getByRole("dialog", { name: "插件库" })).toBeTruthy();
    expect(screen.getByText("已保存 1 个插件到插件库。")).toBeTruthy();
    expect(screen.queryByText("Saved 1 extensions to the library.")).toBeNull();
    expect((screen.getByRole("checkbox", { name: "选择 Firefox Helper 1.0.0" }) as HTMLInputElement).checked).toBe(true);
    await act(async () => { await language.changeLanguage("zh-TW"); });
    expect(screen.getByRole("dialog", { name: "擴充套件庫" })).toBeTruthy();
    expect(screen.getByText("已儲存 1 個擴充套件至擴充套件庫。")).toBeTruthy();
  });
});

describe("extracting installed extensions", () => {
  const scan: ExtensionScanResult = { scanId: "scan-one", profileId: "p1", engine: "cloakbrowser", profileRunning: true, scannedAt: "2026-12-11", items: [
    { itemId: "shared", family: "chromium", name: "Shared code", version: "1", source: "managed", enabled: true, extractable: true, identityMode: "preserved", artifactId, requiresStoppedProfile: false },
    { itemId: "native", family: "chromium", name: "Native code", version: "1", source: "browser", enabled: true, extractable: true, identityMode: "preserved", requiresStoppedProfile: true },
    { itemId: "builtin", family: "chromium", name: "Built-in code", version: "1", source: "builtin", enabled: true, extractable: false, identityMode: "preserved", reasonCode: "EXT_BUILTIN" },
  ] };
  it("allows shared immutable code while a source is running and never submits blocked native or built-in entries", async () => {
    api.extensions.scanInstalled.mockResolvedValue(scan); const onJob = vi.fn();
    await mount(<ExtractExtensionsDialog profileId="p1" onClose={vi.fn()} onJob={onJob} />);
    await screen.findByText("Shared code");
    expect((screen.getByRole("checkbox", { name: "Select Native code 1" }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByText("Built-in code")).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Show unavailable items" }));
    expect((screen.getByRole("checkbox", { name: "Select Built-in code 1" }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Shared code 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Export file" }));
    await waitFor(() => expect(api.extensions.exportItems).toHaveBeenCalledOnce());
    expect(api.extensions.exportItems.mock.calls[0]![0]).toMatchObject({ scanId: "scan-one", itemIds: ["shared"], format: "zip", allowNewIdentity: false });
    expect(api.extensions.extract).not.toHaveBeenCalled(); expect(onJob).toHaveBeenCalled();
  });
  it("clears the selection after rescanning and keeps save-to-library distinct from file export", async () => {
    api.extensions.scanInstalled.mockResolvedValue({ ...scan, profileRunning: false });
    await mount(<ExtractExtensionsDialog profileId="p1" onClose={vi.fn()} onJob={vi.fn()} />);
    const native = await screen.findByRole("checkbox", { name: "Select Native code 1" }); fireEvent.click(native);
    fireEvent.click(screen.getByRole("button", { name: "Save to library" }));
    await waitFor(() => expect(api.extensions.extract).toHaveBeenCalledOnce());
    expect(api.extensions.extract.mock.calls[0]![0]).toMatchObject({ itemIds: ["native"], pin: true });
    fireEvent.click(screen.getByRole("button", { name: "Scan again" }));
    await waitFor(() => expect(api.extensions.scanInstalled).toHaveBeenCalledTimes(2));
    expect((screen.getByRole("button", { name: "Save to library" }) as HTMLButtonElement).disabled).toBe(true);
    expect(api.extensions.exportItems).not.toHaveBeenCalled();
  });
});

describe("runtime state and durable jobs", () => {
  it("keeps disable/remove available to resolve an unsaved engine switch while blocking additions", async () => {
    const onBindingsChanged = vi.fn();
    await mount(<ExtensionsSection profileId="p1" engine="cloakbrowser" configurationPending onBindingsChanged={onBindingsChanged} />);
    const toggle = await screen.findByRole("checkbox", { name: "Enable Quiet Reader" });
    expect((toggle as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Extension library" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(toggle); await waitFor(() => expect(api.extensions.toggle).toHaveBeenCalledWith("p1", "binding-one", false));
    await waitFor(() => expect(onBindingsChanged).toHaveBeenCalledOnce());
  });
  it("does not claim a binding is loaded until runtime evidence arrives", async () => {
    await mount(<ExtensionsSection profileId="p1" engine="cloakbrowser" />);
    await screen.findByText("Added, awaiting launch verification"); expect(screen.queryByText("Loaded")).toBeNull();
    await act(async () => { runtimeListener?.({ ...runtime, state: "loaded", items: runtime.items.map(item => ({ ...item, state: "loaded", actualVersion: "1.0.0" })) }); });
    expect(screen.getByText("Loaded")).toBeTruthy();
  });
  it("restores persisted jobs, rejects a stale active event and reveals output by job ID", async () => {
    const job = { ...completedJob, kind: "export" as const, outputPath: "C:/task/extension.zip" }; api.extensions.listJobs.mockResolvedValue([job]);
    function Host() { const state = useExtensionJobs("p1"); return <ExtensionJobs {...state} />; }
    const mounted = await mount(<Host />); await screen.findAllByText("Task completed");
    expect(screen.queryByText("Added, awaiting launch verification")).toBeNull();
    await act(async () => { jobListener?.({ ...job, state: "running", updatedAt: "2026-12-11T10:00:01Z" }); });
    expect(screen.queryByText("In progress")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show output file" })); await waitFor(() => expect(api.extensions.revealOutput).toHaveBeenCalledWith("job-one"));
    mounted.unmount(); await mount(<Host />); await screen.findAllByText("Task completed"); expect(api.extensions.listJobs).toHaveBeenCalledWith({ profileId: "p1" });
  });
});

describe("create-profile draft lease", () => {
  it("retains an incompatible draft after an engine switch and blocks create until it is disabled", async () => {
    await mount(<NewProfileSheet onCancel={vi.fn()} onCreated={vi.fn()} />);
    const name = document.querySelector<HTMLInputElement>('input[data-autofocus]')!; fireEvent.change(name, { target: { value: "New profile" } });
    fireEvent.click(screen.getByRole("button", { name: "Extensions" })); fireEvent.click(await screen.findByRole("button", { name: "Extension library" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select Quiet Reader 1.0.0" })); fireEvent.click(screen.getByRole("button", { name: "Add to new profile" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Extension library" })).toBeNull());
    await screen.findByRole("checkbox", { name: "Enable Quiet Reader" });
    fireEvent.click(screen.getByRole("button", { name: "Browser" })); fireEvent.click(screen.getByRole("button", { name: "Camoufox", exact: true }));
    expect((screen.getByRole("button", { name: "Create", exact: true }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Extensions" })); const incompatible = screen.getByRole("checkbox", { name: "Enable Quiet Reader" });
    expect((incompatible as HTMLInputElement).checked).toBe(true); fireEvent.click(incompatible);
    expect((screen.getByRole("button", { name: "Create", exact: true }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Create", exact: true }));
    await waitFor(() => expect(api.profiles.create).toHaveBeenCalledOnce());
    expect(api.profiles.create.mock.calls[0]![0]).toMatchObject({ engine: "camoufox", extensions: [expect.objectContaining({ artifactId, enabled: false })] });
  });
  it("reacquires an expired lease for the same artifacts after a contextBridge error envelope", async () => {
    function Host() { const d = useExtensionDraft(); return <><button onClick={() => void d.stageArtifacts([artifactId])}>stage</button><button onClick={() => void d.refresh()}>refresh</button><span>{d.extensions.length} staged</span></>; }
    await mount(<Host />); fireEvent.click(screen.getByRole("button", { name: "stage" })); await screen.findByText("1 staged");
    await act(async () => {});
    api.extensions.prepareBindings.mockRejectedValueOnce(new Error(UI_ERROR_MESSAGE_PREFIX + JSON.stringify({ errorCode: "EXT_DRAFT_EXPIRED" })));
    fireEvent.click(screen.getByRole("button", { name: "refresh" }));
    await waitFor(() => expect(api.extensions.prepareBindings).toHaveBeenLastCalledWith([artifactId]));
    expect(screen.getByText("1 staged")).toBeTruthy();
  });
  it("keeps the lease when changing sections and releases it only after the sheet unmounts", async () => {
    function Host() { const d = useExtensionDraft(); const [visible, setVisible] = useState(true); return <><button onClick={() => void d.stageArtifacts([artifactId])}>stage</button><button onClick={() => setVisible(v => !v)}>section</button>{visible && <span>extension section</span>}<span>{d.extensions.length} staged</span></>; }
    const mounted = await mount(<Host />); fireEvent.click(screen.getByRole("button", { name: "stage" })); await screen.findByText("1 staged");
    fireEvent.click(screen.getByRole("button", { name: "section" })); expect(api.extensions.releaseDraft).not.toHaveBeenCalled();
    mounted.unmount(); await waitFor(() => expect(api.extensions.releaseDraft).toHaveBeenCalledWith("lease-one"));
  });
  it("releases a lease created after the sheet was already closed", async () => {
    let resolve: (value: ExtensionDraft) => void = () => {}; api.extensions.prepareBindings.mockImplementationOnce(() => new Promise<ExtensionDraft>(done => { resolve = done; }));
    function Host() { const d = useExtensionDraft(); return <button onClick={() => void d.stageArtifacts([artifactId])}>stage</button>; }
    const mounted = await mount(<Host />); fireEvent.click(screen.getByRole("button", { name: "stage" })); await waitFor(() => expect(api.extensions.prepareBindings).toHaveBeenCalledOnce());
    mounted.unmount(); await act(async () => { resolve(draft([artifactId], "late-lease")); });
    await waitFor(() => expect(api.extensions.releaseDraft).toHaveBeenCalledWith("late-lease"));
  });
});
