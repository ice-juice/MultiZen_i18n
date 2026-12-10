import { useCallback, useEffect, useRef, useState } from "react";
import type { ExtensionConfig } from "@multizen/types";
import { UI_ERROR_MESSAGE_PREFIX } from "../../../../shared/i18n/types";

const identity = (entry: ExtensionConfig): string => `${entry.family ?? "chromium"}:${entry.browserExtensionId ?? entry.id}`;

/** The create sheet owns this hook; switching its section does not release code. */
export function useExtensionDraft() {
  const [extensions, setExtensions] = useState<ExtensionConfig[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const current = useRef(extensions); current.current = extensions;
  const leaseId = useRef<string | undefined>(undefined);
  const active = useRef(true);
  const tail = useRef<Promise<unknown>>(Promise.resolve());
  const prepare = useCallback(async (ids: string[]) => {
    try { return await window.multizen.extensions.prepareBindings(ids, leaseId.current); }
    catch (cause) {
      let code = cause && typeof cause === "object" && "errorCode" in cause ? cause.errorCode : undefined;
      if (!code && cause instanceof Error) {
        const start = cause.message.indexOf(UI_ERROR_MESSAGE_PREFIX);
        if (start >= 0) { try { code = JSON.parse(cause.message.slice(start + UI_ERROR_MESSAGE_PREFIX.length)).errorCode; } catch { /* Invalid transport envelope is not a known expiry. */ } }
      }
      if (code !== "EXT_DRAFT_EXPIRED") throw cause;
      // A lease is temporary protection, not identity. Reacquire protection for
      // the same exact artifacts; never replace versions or silently clear them.
      leaseId.current = undefined;
      return window.multizen.extensions.prepareBindings(ids);
    }
  }, []);
  const enqueue = useCallback(<T,>(operation: () => Promise<T>): Promise<T> => {
    const next = tail.current.catch(() => {}).then(operation);
    tail.current = next;
    return next;
  }, []);
  const refresh = useCallback(async (): Promise<void> => enqueue(async () => {
    const ids = current.current.flatMap(entry => entry.artifactId ? [entry.artifactId] : []);
    if (!ids.length) {
      if (leaseId.current) { const previous = leaseId.current; leaseId.current = undefined; await window.multizen.extensions.releaseDraft(previous); }
    } else {
      const draft = await prepare(ids);
      leaseId.current = draft.leaseId;
    }
    if (active.current) setError(null);
  }), [enqueue, prepare]);
  const stageArtifacts = useCallback(async (artifactIds: string[]): Promise<void> => {
    setBusy(true); setError(null);
    try {
      await enqueue(async () => {
        // Keep the old lease alive while resolving the incoming identity set.
        const added = await window.multizen.extensions.prepareBindings(artifactIds);
        const temporaryLease = added.leaseId;
        try {
          const replacementKeys = new Set(added.extensions.map(identity));
          const merged = [...current.current.filter(entry => !replacementKeys.has(identity(entry))), ...added.extensions];
          const all = await prepare(merged.flatMap(entry => entry.artifactId ? [entry.artifactId] : []));
          leaseId.current = all.leaseId;
          if (!active.current) return;
          const oldByArtifact = new Map(merged.map(entry => [entry.artifactId, entry]));
          const next: ExtensionConfig[] = [...merged.filter(entry => !entry.artifactId), ...all.extensions.map(entry => ({ ...entry, enabled: oldByArtifact.get(entry.artifactId)?.enabled ?? true }))];
          current.current = next; setExtensions(next);
        } finally {
          if (temporaryLease !== leaseId.current) await window.multizen.extensions.releaseDraft(temporaryLease);
        }
      });
    } catch (cause) { if (active.current) setError(cause); throw cause; }
    finally { if (active.current) setBusy(false); }
  }, [enqueue, prepare]);
  const ids = extensions.flatMap(entry => entry.artifactId ? [entry.artifactId] : []).sort().join("\0");
  useEffect(() => {
    if (!ids && !leaseId.current) return;
    void refresh().catch(cause => { if (active.current) setError(cause); });
  }, [ids, refresh]);
  useEffect(() => {
    active.current = true;
    const timer = window.setInterval(() => {
      if (!leaseId.current) return;
      void enqueue(async () => { if (leaseId.current) await window.multizen.extensions.renewDraft(leaseId.current); })
        .catch(cause => { if (active.current) setError(cause); });
    }, 120_000);
    return () => {
      active.current = false; window.clearInterval(timer);
      void enqueue(async () => { const id = leaseId.current; leaseId.current = undefined; if (id) await window.multizen.extensions.releaseDraft(id); }).catch(() => {});
    };
  }, [enqueue]);
  const release = useCallback(async (): Promise<void> => enqueue(async () => {
    const id = leaseId.current; leaseId.current = undefined; if (id) await window.multizen.extensions.releaseDraft(id);
  }), [enqueue]);
  return { extensions, setExtensions, stageArtifacts, refresh, release, busy, error };
}
