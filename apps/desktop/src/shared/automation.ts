import type { ProfileAutomationState } from "@multizen/types";
import type { JevCredentialStatus } from "../main/automation/JevCredentialStore";
import type { JevRulesReadResult } from "../main/automation/JevRuleStore";
import type { RuleEditorMethod, RuleEditorResult } from "../main/automation/ExternalRuleEditor";

export type { RuleEditorMethod, RuleEditorResult };
export type AutomationProfileStatus = ProfileAutomationState & {
  effectiveMode: "standard" | "jev";
  reason?: string;
  availability: "standard" | "unavailable" | "ready_unverified" | "ready";
  runtime?: { busy: boolean; jobState?: "running" | "cancelling"; phase?: string; unresolvedActions: number };
};
export interface JevUiStatus {
  credential: JevCredentialStatus;
  rules: JevRulesReadResult;
  network: { available: boolean };
  model: "jev-1.14.0";
}
