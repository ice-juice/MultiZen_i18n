import { randomUUID } from "node:crypto";
import type { ElementHandle, Frame, JSHandle, Page } from "playwright-core";
import { readDom } from "./dom.js";
import { AutomationExecutionError, type BorrowedAutomationPage, type ElementState, type ElementTarget,
  type PageScope, type PageSnapshot, type ResolvedElement, type SnapshotElement, type SnapshotOptions } from "./types.js";

type Collected = { entries: Array<{ node: Element; state: ElementState; guardValue: string | null }>; total: number; overflow: boolean; text: string; unsupported: string[] };
type FrameState = { id: string; generation: string };
type PageState = { frames: Map<Frame, FrameState>; cleanup: () => void };
type Entry = { frame: Frame; frameId: string; generation: string; collection: JSHandle<Collected>; index: number; state: ElementState; handle?: ElementHandle<HTMLElement | SVGElement>; ref?: string };
type RecordSnapshot = { id: string; scope: PageScope; page: Page; created: number; entries: Entry[]; collections: JSHandle<Collected>[];
  frames: PageSnapshot["frames"]; text: string; unsupported: string[]; framesFailed: string[]; total: number; overflow: boolean; options: SnapshotOptions;
  mainFrame: Frame; mainDocumentGeneration: string; title: string; document?: PageSnapshot["document"];
  readFailures: NonNullable<PageSnapshot["coverage"]["readFailures"]>; cursorByOffset: Map<number, string> };
const scopeKey = (s: PageScope) => JSON.stringify([s.serviceGeneration, s.profileId, s.launchGeneration, s.tabId]);
const sameState = (a: ElementState, b: ElementState) => JSON.stringify(a) === JSON.stringify(b);
const releaseHandle = (handle: JSHandle) => { void handle.dispose().catch(() => {}); };
const readReason = (error: unknown) => error instanceof AutomationExecutionError && error.code === "WAIT_TIMEOUT" ? "READ_TIMEOUT" as const : "READ_FAILED" as const;

/** A timeout does not cancel a browser RPC. Dispose handles which arrive later. */
async function readWithin<T>(work: () => Promise<T>, deadline: number, late?: (value: T) => void): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new AutomationExecutionError("WAIT_TIMEOUT", "Snapshot read budget exhausted");
  let timer: ReturnType<typeof setTimeout> | undefined, expired = false;
  const read = work().then(value => { if (expired) late?.(value); return value; });
  try { return await Promise.race([read, new Promise<T>((_, reject) => {
    timer = setTimeout(() => { expired = true; reject(new AutomationExecutionError("WAIT_TIMEOUT", "Snapshot read budget exhausted")); }, remaining);
  })]); } finally { clearTimeout(timer); }
}

export class SnapshotRegistry {
  private readonly pages = new Map<Page, PageState>();
  private readonly records = new Map<string, RecordSnapshot>();
  private readonly refs = new Map<string, { record: RecordSnapshot; entry: Entry }>();
  private readonly cursors = new Map<string, { record: RecordSnapshot; offset: number }>();
  constructor(private readonly options: { ttlMs?: number; maxSnapshotsPerTab?: number; now?: () => number } = {}) {}
  private now() { return (this.options.now ?? Date.now)(); }

  private track(page: Page): PageState {
    const existing = this.pages.get(page); if (existing) return existing;
    const frames = new Map<Frame, FrameState>();
    const add = (frame: Frame) => { if (!frames.has(frame)) frames.set(frame, { id: randomUUID(), generation: randomUUID() }); };
    for (const frame of page.frames()) add(frame);
    const navigate = (frame: Frame) => { add(frame); frames.get(frame)!.generation = randomUUID(); this.dropPageRecords(page, frame); };
    const detach = (frame: Frame) => { frames.delete(frame); this.dropPageRecords(page, frame); };
    const close = () => { this.dropPageRecords(page); state.cleanup(); this.pages.delete(page); };
    const state = { frames, cleanup: () => { page.off("frameattached", add); page.off("framenavigated", navigate); page.off("framedetached", detach); page.off("close", close); } };
    page.on("frameattached", add); page.on("framenavigated", navigate); page.on("framedetached", detach); page.once("close", close);
    this.pages.set(page, state); return state;
  }
  private dropPageRecords(page: Page, frame?: Frame) {
    for (const record of this.records.values()) if (record.page === page && (!frame || record.mainFrame === frame || record.entries.some(e => e.frame === frame))) this.drop(record);
  }
  private drop(record: RecordSnapshot) {
    this.records.delete(record.id);
    for (const [key, value] of this.refs) if (value.record === record) this.refs.delete(key);
    for (const [key, value] of this.cursors) if (value.record === record) this.cursors.delete(key);
    for (const entry of record.entries) if (entry.handle) void entry.handle.dispose().catch(() => {});
    for (const collection of record.collections) void collection.dispose().catch(() => {});
  }
  private prune() {
    for (const record of this.records.values()) if (this.now() - record.created >= (this.options.ttlMs ?? 120000)) this.drop(record);
  }
  private assertRecord(record: RecordSnapshot, lease: BorrowedAutomationPage, cursor = false) {
    lease.assertCurrent();
    if (!this.records.has(record.id) || scopeKey(record.scope) !== scopeKey(lease.scope) || record.page !== lease.page ||
        record.mainFrame.isDetached() || this.pages.get(record.page)?.frames.get(record.mainFrame)?.generation !== record.mainDocumentGeneration ||
        record.entries.some(e => e.frame.isDetached() || this.pages.get(record.page)?.frames.get(e.frame)?.generation !== e.generation) ||
        record.frames.some(frame => ![...(this.pages.get(record.page)?.frames.values() ?? [])].some(actual => actual.id === frame.frameId && actual.generation === frame.documentGeneration)))
      throw new AutomationExecutionError(cursor ? "STALE_CURSOR" : "STALE_REF");
  }
  async assertSnapshotCurrent(lease: BorrowedAutomationPage, snapshotId: string): Promise<void> {
    this.prune();
    const record = this.records.get(snapshotId);
    if (!record) throw new AutomationExecutionError("STALE_REF");
    this.assertRecord(record, lease);
    for (const collection of record.collections) {
      if (!await collection.evaluate(value => value.entries.every(entry => entry.node.isConnected)).catch(() => false))
        throw new AutomationExecutionError("STALE_REF");
    }
    this.assertRecord(record, lease);
  }
  frameById(lease: BorrowedAutomationPage, frameId: string): Frame {
    lease.assertCurrent();
    const frame = [...this.track(lease.page).frames.entries()].find(([, state]) => state.id === frameId)?.[0];
    if (!frame || frame.isDetached()) throw new AutomationExecutionError("STALE_REF");
    return frame;
  }
  private async readDocument(page: Page): Promise<NonNullable<PageSnapshot["document"]>> {
    type Identity = NonNullable<PageSnapshot["document"]>;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = page.evaluate(() => {
      const uri = document.documentURI, location = window.location.href, readyState = document.readyState;
      if (typeof uri !== "string" || typeof location !== "string" || !uri || !location || uri.length > 8192 || location.length > 8192) return null;
      return { uri, location, readyState };
    }).then((value): Identity => {
      if (!value || typeof value.uri !== "string" || !value.uri || value.uri.length > 8192 || typeof value.location !== "string" || !value.location
        || value.location.length > 8192 || !["loading", "interactive", "complete"].includes(value.readyState))
        return { status: "unavailable", reason: "INVALID_METADATA" };
      return { status: "available", uri: value.uri, location: value.location, readyState: value.readyState };
    }).catch((): Identity => ({ status: "unavailable", reason: "READ_FAILED" }));
    try {
      return await Promise.race([read, new Promise<Identity>(resolve => {
        timer = setTimeout(() => resolve({ status: "unavailable", reason: "READ_TIMEOUT" }), 250);
      })]);
    } finally { clearTimeout(timer); }
  }
  async snapshot(lease: BorrowedAutomationPage, options: SnapshotOptions = {}): Promise<PageSnapshot> {
    this.prune(); lease.assertCurrent();
    const deadline = Date.now() + 1000;
    const maxElements = options.maxElements ?? 200, maxChars = options.maxChars ?? 24000;
    if (!Number.isInteger(maxElements) || maxElements < 1 || maxElements > 1000 || !Number.isInteger(maxChars) || maxChars < 256 || maxChars > 64000)
      throw new AutomationExecutionError("INVALID_INPUT");
    if (options.cursor) {
      const cursor = this.cursors.get(options.cursor);
      if (!cursor) throw new AutomationExecutionError("STALE_CURSOR");
      this.assertRecord(cursor.record, lease, true);
      for (const collection of cursor.record.collections) {
        const connected = await readWithin(() => collection.evaluate(value => value.entries.every(entry => entry.node.isConnected)), deadline).catch(() => false);
        if (!connected) { this.drop(cursor.record); throw new AutomationExecutionError("STALE_CURSOR"); }
      }
      for (const key of ["frameId", "query", "scope"] as const) if (options[key] !== undefined && options[key] !== cursor.record.options[key]) throw new AutomationExecutionError("STALE_CURSOR");
      try { return await this.render(cursor.record, cursor.offset, maxElements, maxChars, lease, deadline); }
      catch (error) { this.drop(cursor.record); throw error; }
    }
    const pageState = this.track(lease.page);
    const mainFrame = lease.page.mainFrame(), mainState = pageState.frames.get(mainFrame);
    if (!mainState || mainFrame.isDetached()) throw new AutomationExecutionError("ENVIRONMENT_CHANGED");
    const record: RecordSnapshot = { id: randomUUID(), scope: { ...lease.scope }, page: lease.page, created: this.now(), entries: [], collections: [], frames: [], text: "", unsupported: [], framesFailed: [], total: 0, overflow: false, options: { ...options },
      mainFrame, mainDocumentGeneration: mainState.generation, title: "", readFailures: [], cursorByOffset: new Map() };
    const frames = lease.page.frames().filter(f => !options.frameId || pageState.frames.get(f)?.id === options.frameId);
    if (!frames.length) throw new AutomationExecutionError("TARGET_NOT_FOUND");
    // Start both bounded main-document reads before DOM work. A stalled frame
    // must not hide an already readable error document or cached page URL.
    const title = readWithin(() => lease.page.title(), Math.min(deadline, Date.now() + 250)).catch(error => {
      record.readFailures.push({ phase: "title", reason: readReason(error) }); return "";
    });
    record.document = await this.readDocument(lease.page);
    record.title = await title;
    for (const frame of frames) {
      const state = pageState.frames.get(frame); if (!state) continue;
      const generation = state.generation;
      let doc: JSHandle<Document> | undefined, collection: JSHandle<Collected> | undefined;
      let phase: "document_handle" | "dom_collection" | "dom_metadata" = "document_handle";
      try {
        lease.assertCurrent();
        doc = await readWithin(() => frame.evaluateHandle(() => document), deadline, releaseHandle);
        phase = "dom_collection";
        collection = await readWithin(() => doc!.evaluateHandle(readDom, { collect: true, query: options.query, scope: options.scope, limit: 5000 }), deadline, releaseHandle) as unknown as JSHandle<Collected>;
        phase = "dom_metadata";
        const metadata = await readWithin(() => collection!.evaluate(value => ({ states: value.entries.map(e => e.state), total: value.total, overflow: value.overflow, text: value.text, unsupported: value.unsupported })), deadline);
        lease.assertCurrent();
        if (pageState.frames.get(frame)?.generation !== generation || frame.isDetached()) throw new AutomationExecutionError("STALE_REF");
        record.collections.push(collection);
        record.frames.push({ frameId: state.id, documentGeneration: generation, url: frame.url() });
        const savedCollection = collection;
        metadata.states.forEach((element, index) => record.entries.push({ frame, frameId: state.id, generation, collection: savedCollection, index, state: element }));
        collection = undefined; // Ownership transferred to the snapshot record.
        record.total += metadata.total; record.overflow ||= metadata.overflow;
        record.text += (record.text ? "\n" : "") + metadata.text;
        record.unsupported.push(...metadata.unsupported);
      } catch (error) {
        if (error instanceof AutomationExecutionError && error.code === "ENVIRONMENT_CHANGED") { this.drop(record); throw error; }
        record.framesFailed.push(state.id);
        record.readFailures.push({ frameId: state.id, phase, reason: readReason(error) });
      } finally { if (doc) releaseHandle(doc); if (collection) releaseHandle(collection); }
    }
    try {
      lease.assertCurrent();
      this.records.set(record.id, record);
      const siblings = [...this.records.values()].filter(r => scopeKey(r.scope) === scopeKey(record.scope));
      while (siblings.length > (this.options.maxSnapshotsPerTab ?? 3)) this.drop(siblings.shift()!);
      return await this.render(record, 0, maxElements, maxChars, lease, deadline);
    } catch (error) { this.drop(record); throw error; }
  }
  private async render(record: RecordSnapshot, offset: number, maxElements: number, maxChars: number, lease: BorrowedAutomationPage, deadline: number): Promise<PageSnapshot> {
    this.assertRecord(record, lease, true);
    const elements: SnapshotElement[] = [];
    let bytes = 0, characters = 0, index = offset, readStopped = false;
    for (; index < record.entries.length && elements.length < maxElements; index++) {
      const entry = record.entries[index]!;
      const ref = entry.ref ?? randomUUID();
      const element = { ...entry.state, ref, frameId: entry.frameId };
      const serialized = JSON.stringify(element), size = Buffer.byteLength(serialized), chars = Array.from(serialized).length;
      if (bytes + size > 65536 || characters + chars > maxChars) break;
      if (!entry.handle) {
        let handle: JSHandle;
        try { handle = await readWithin(() => entry.collection.evaluateHandle((value, i) => value.entries[i]!.node, entry.index), deadline, releaseHandle); }
        catch (error) { record.readFailures.push({ frameId: entry.frameId, phase: "element_handle", reason: readReason(error) }); readStopped = true; break; }
        const node = handle.asElement();
        if (!node) { releaseHandle(handle); throw new AutomationExecutionError("STALE_REF"); }
        entry.handle = node as ElementHandle<HTMLElement | SVGElement>;
      }
      entry.ref = ref; this.refs.set(ref, { record, entry });
      elements.push(element); bytes += size; characters += chars;
    }
    // A single oversized control must not produce an endlessly repeated cursor.
    if (index === offset && index < record.entries.length && !elements.length && !readStopped) throw new AutomationExecutionError("INVALID_INPUT", "Snapshot budget cannot fit the next element; increase maxChars or narrow the query");
    let visibleText = "";
    for (const cp of record.text) { const b = Buffer.byteLength(cp); if (characters + 1 > maxChars || bytes + b > 65536) break; visibleText += cp; characters++; bytes += b; }
    const hasMore = index < record.entries.length;
    const nextCursor = hasMore ? record.cursorByOffset.get(index) ?? randomUUID() : null;
    if (nextCursor) { this.cursors.set(nextCursor, { record, offset: index }); record.cursorByOffset.set(index, nextCursor); }
    this.assertRecord(record, lease, true);
    return { pageScope: { ...record.scope }, snapshotId: record.id, url: record.page.url(), title: record.title, document: record.document, frames: record.frames,
      elements, text: visibleText, coverage: { truncated: hasMore || record.overflow || record.framesFailed.length > 0 || visibleText.length < record.text.length,
        nextCursor, unsupported: [...new Set(record.unsupported)], framesFailed: record.framesFailed,
        readFailures: record.readFailures,
        returnedElements: elements.length, totalElements: record.total, returnedCharacters: characters, returnedBytes: bytes } };
  }
  async resolve(lease: BorrowedAutomationPage, target: ElementTarget): Promise<ResolvedElement> {
    this.prune(); lease.assertCurrent();
    if ("ref" in target) {
      const found = this.refs.get(target.ref); if (!found) throw new AutomationExecutionError("STALE_REF");
      const { record, entry } = found;
      this.assertRecord(record, lease);
      if (target.snapshotId && target.snapshotId !== record.id) throw new AutomationExecutionError("STALE_REF");
      if (!entry.handle) throw new AutomationExecutionError("STALE_REF");
      return { handle: entry.handle, frame: entry.frame, frameId: entry.frameId, expected: entry.state, snapshotId: record.id, ref: target.ref,
        assertCurrent: () => this.assertRecord(record, lease),
        assertValueUnchanged: async () => {
          const unchanged = await entry.collection.evaluate((value, i) => {
            const item = value.entries[i]!; const node = item.node as HTMLElement;
            return item.guardValue === ("value" in node ? String((node as HTMLInputElement).value) : node.isContentEditable ? node.textContent : null);
          }, entry.index).catch(() => false);
          if (!unchanged) throw new AutomationExecutionError("TARGET_CHANGED");
        }, release: async () => {} };
    }
    const tracked = this.track(lease.page);
    const frame = target.frameId ? [...tracked.frames].find(([, s]) => s.id === target.frameId)?.[0] : lease.page.mainFrame();
    if (!frame || frame.isDetached()) throw new AutomationExecutionError("TARGET_NOT_FOUND");
    const state = tracked.frames.get(frame)!;
    const generation = state.generation;
    const loc = target.locator;
    const locator = loc.kind === "role" ? frame.getByRole(loc.role as Parameters<Frame["getByRole"]>[0], { name: loc.name, exact: true }) :
      loc.kind === "label" ? frame.getByLabel(loc.value, { exact: true }) : loc.kind === "testId" ? frame.getByTestId(loc.value) : frame.locator(`css=${loc.value}`);
    const handles = await locator.elementHandles();
    if (handles.length !== 1) { await Promise.all(handles.map(h => h.dispose())); throw new AutomationExecutionError(handles.length ? "TARGET_AMBIGUOUS" : "TARGET_NOT_FOUND"); }
    const handle = handles[0]! as ElementHandle<HTMLElement | SVGElement>;
    const current = await handle.evaluate(readDom, {});
    if (!("connected" in current) || !current.connected) { await handle.dispose(); throw new AutomationExecutionError("STALE_REF"); }
    const { connected: _, covered: __, ...expected } = current;
    return { handle, frame, frameId: state.id, expected,
      assertCurrent: () => { lease.assertCurrent(); if (frame.isDetached() || tracked.frames.get(frame)?.generation !== generation) throw new AutomationExecutionError("STALE_REF"); },
      release: () => handle.dispose() };
  }
  async validate(element: ResolvedElement, action: string): Promise<void> {
    element.assertCurrent();
    let current;
    try { current = await element.handle.evaluate(readDom, {}); }
    catch { throw new AutomationExecutionError("STALE_REF"); }
    if (!("connected" in current) || !current.connected) throw new AutomationExecutionError("STALE_REF");
    const { connected: _, covered, ...state } = current;
    if (!sameState(state, element.expected)) throw new AutomationExecutionError("TARGET_CHANGED");
    await element.assertValueUnchanged?.();
    if (!state.visible || !state.enabled || (action === "fill" && !state.editable)) throw new AutomationExecutionError("TARGET_NOT_ACTIONABLE");
    if (covered && ["click", "set_checked", "press_key"].includes(action)) throw new AutomationExecutionError("TARGET_COVERED");
    for (let frame = element.frame; frame.parentFrame(); frame = frame.parentFrame()!) {
      const host = await frame.frameElement();
      try { const info = await host.evaluate(readDom, {}); if ("covered" in info && (info.covered || !info.visible)) throw new AutomationExecutionError("TARGET_COVERED"); }
      finally { await host.dispose(); }
    }
    element.assertCurrent();
  }
  invalidateProfile(profileId: string) { for (const record of this.records.values()) if (record.scope.profileId === profileId) this.drop(record); }
  dispose() { for (const record of this.records.values()) this.drop(record); for (const state of this.pages.values()) state.cleanup(); this.pages.clear(); }
}
