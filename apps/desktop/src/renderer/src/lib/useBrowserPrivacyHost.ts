import { useEffect, useState } from "react";
import type { BrowserPrivacyHost } from "@multizen/types";

/** Unknown hosts keep unverified options unavailable; no renderer OS guessing. */
export function useBrowserPrivacyHost(): BrowserPrivacyHost | undefined {
  const [host, setHost] = useState<BrowserPrivacyHost>();
  useEffect(() => {
    let active = true;
    const info = window.multizen?.system?.info;
    if (info) void info().then(value => {
      if (active) setHost({ platform: value.platform, arch: value.arch });
    }).catch(() => { if (active) setHost({}); });
    else setHost({});
    return () => { active = false; };
  }, []);
  return host;
}
