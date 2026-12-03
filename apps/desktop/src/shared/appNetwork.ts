/** Response from the fixed update endpoint through the saved application route.
 * An HTTP response proves reachability, not that an installable update exists.
 * Transport failures reject with a safe UI error instead of returning this type. */
export interface AppProxyTestResult {
  latencyMs: number;
  httpStatus: number;
  outcome: "ok" | "release-unavailable" | "rate-limited" | "access-denied" | "proxy-auth-required" | "http-error";
}
