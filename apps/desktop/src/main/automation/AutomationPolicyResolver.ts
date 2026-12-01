import type { ProfileAutomationState } from "@multizen/types";
import { parseAutomationConfig } from "@multizen/types";
import type { JevCredentialStatus } from "./JevCredentialStore";

export interface AutomationPolicyInput {
  requestKind: "ordinary" | "run";
  mode?: "profile" | "standard";
  policy?: ProfileAutomationState;
  credential?: JevCredentialStatus;
  rules?: "ready" | "unavailable" | "user_invalid";
  providerAvailable?: boolean;
  capabilityAvailable?: boolean;
  networkAvailable?: boolean;
  cooldown?: boolean;
}

export type AutomationPolicyReason = "ORDINARY_TOOL" | "STANDARD_REQUEST" | "PROFILE_DISABLED"
  | "JEV_KEY_MISSING" | "JEV_KEY_UNREADABLE" | "JEV_AUTH_FAILED" | "JEV_RULES_UNAVAILABLE"
  | "JEV_USER_RULES_INVALID" | "JEV_UNAVAILABLE" | "UNSUPPORTED_CAPABILITY"
  | "JEV_NETWORK_UNAVAILABLE" | "JEV_COOLDOWN";

export interface AutomationPolicyResolution {
  effectiveMode: "standard" | "jev";
  availability: "standard" | "unavailable" | "ready_unverified" | "ready";
  reason?: AutomationPolicyReason;
}

/** Pure routing. Ordinary paths return before touching any Jev-dependent state. */
export function resolveAutomationPolicy(input: AutomationPolicyInput): AutomationPolicyResolution {
  if (input.requestKind !== "run") return { effectiveMode: "standard", availability: "standard", reason: "ORDINARY_TOOL" };
  if (input.mode !== undefined && input.mode !== "profile") return { effectiveMode: "standard", availability: "standard", reason: "STANDARD_REQUEST" };
  const unavailable = (reason: AutomationPolicyReason): AutomationPolicyResolution => ({ effectiveMode: "standard", availability: "unavailable", reason });
  if (!parseAutomationConfig(input.policy?.config).config.jevEnabled || input.policy?.diagnostic) return unavailable("PROFILE_DISABLED");
  const credential = input.credential;
  if (credential?.configured !== true) return unavailable("JEV_KEY_MISSING");
  if (credential.readable !== true) return unavailable("JEV_KEY_UNREADABLE");
  if (credential.lastTest?.status === "failed" && credential.lastTest.reasonCode === "JEV_AUTH_FAILED") return unavailable("JEV_AUTH_FAILED");
  if (input.rules === "unavailable") return unavailable("JEV_RULES_UNAVAILABLE");
  if (input.rules === "user_invalid") return unavailable("JEV_USER_RULES_INVALID");
  if (input.providerAvailable === false) return unavailable("JEV_UNAVAILABLE");
  if (input.capabilityAvailable === false) return unavailable("UNSUPPORTED_CAPABILITY");
  if (input.networkAvailable === false) return unavailable("JEV_NETWORK_UNAVAILABLE");
  if (input.cooldown) return unavailable("JEV_COOLDOWN");
  return { effectiveMode: "jev", availability: credential.lastTest?.status === "passed" ? "ready" : "ready_unverified" };
}
