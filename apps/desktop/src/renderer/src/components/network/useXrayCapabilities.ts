import { useCallback, useEffect, useState } from "react";
import type { XrayCapabilities } from "@multizen/types";

export function useXrayCapabilities() {
  const [capabilities, setCapabilities] = useState<XrayCapabilities | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt(value => value + 1), []);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    // Capabilities are process/release properties. This query never starts a core or self-check.
    void Promise.resolve().then(() => window.multizen.xray.capabilities()).then(value => {
      if (!value || typeof value.platformKey !== "string" || !["supported", "unsupported", "disabled"].includes(value.availability)) {
        throw new Error("XRAY_CAPABILITY_UNAVAILABLE");
      }
      if (alive) setCapabilities(value);
    }).catch(failure => {
      if (alive) {
        setCapabilities(null);
        setError(failure);
      }
    }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [attempt]);
  return { capabilities, error, loading, reload,
    canRun: !loading && !error && capabilities?.availability === "supported" };
}

export type XrayCapabilityState = ReturnType<typeof useXrayCapabilities>;
