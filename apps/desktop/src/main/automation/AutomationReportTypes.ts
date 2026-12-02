import type { OperationRecord } from "./AutomationJournal";

export const REPORT_PHASES = ["observation", "model_decision", "model_request", "browser_execute", "verification", "page_load", "legacy_execute", "queue", "backoff"] as const;
export type ReportPhase = typeof REPORT_PHASES[number];
export type ReportSection = "summary" | "timings" | "analysis" | "decisions" | "actions" | "feedback" | "usage";
export type ReportEventType = "span" | "decision" | "request" | "action" | "verification" | "feedback";
export type ReportAvailability = "available" | "not_applicable" | "not_captured" | "expired" | "incomplete";
export interface ReportTaskContext { task_id: string }
export interface ReportTarget { profile_id?: string; task_id?: string; operation_id?: string; job_id?: string; report_id?: string }
export interface GetAutomationReportInput extends ReportTarget { include?: ReportSection[]; detail_limit?: number }
export interface AutomationTraceInput {
  profile_id?: string; task_id?: string; operation_id?: string; report_id?: string; snapshot_id?: string;
  event_types?: ReportEventType[]; decision_id?: string; cursor?: string; limit?: number;
}
export interface AutomationListTasksInput {
  profile_id?: string; from?: string; to?: string; state?: string; mode?: "standard" | "jev" | "mixed";
  cursor?: string; limit?: number;
}
export interface AutomationTaskInput {
  action: "begin" | "finish" | "abort"; profile_id: string; request_id: string; task_id?: string;
  client_timing?: { duration_ms: number; scope: "client_end_to_end" };
  declared_result?: "succeeded" | "failed" | "cancelled";
}
export interface ReportSpanInput {
  id?: string; phase: ReportPhase; startedAt: number; startedMonoMs: number; durationMs: number | null;
  clockDomain?: string; parentSpanId?: string; actionId?: string; decisionId?: string;
  status?: "running" | "succeeded" | "failed" | "cancelled" | "unknown";
  source?: "host_monotonic" | "browser_performance";
  navigation?: { domContentLoadedMs: number | null; loadMs: number | null; responseMs: number | null;
    timeOriginMs: number | null; startTimeMs: number | null; navigationId: string | null;
    availability: string; reason?: string | null };
}
export interface ReportSpanLinks { parentSpanId?: string; actionId?: string; decisionId?: string }
export interface ReportDecisionInput {
  decisionId?: string; at?: number; kind: "action" | "done" | "needs_host";
  actionOp?: string; ref?: string; snapshotId?: string; rulesSnapshotId?: string; model?: string;
  probability?: number; probabilitySemantics?: "jev_choice_probability" | "jev_noul_probability";
  requestIds?: string[]; code?: string;
  evidence?: { question: string; probabilityType: "choice_probability" | "noul_probability";
    probability: number; runnerUpProbability?: number; candidateCount?: number; selectedIndex?: number; thresholdPassed: boolean }[];
}
export interface ReportRequestInput {
  requestId: string; decisionId?: string; attemptIndex?: number; at?: number; durationMs?: number;
  startedMonoMs?: number; clockDomain?: string;
  status: "pending" | "succeeded" | "failed" | "cancelled" | "unknown";
  inputTokens?: number; outputTokens?: number; model?: string; code?: string;
  requestedModel?: string; actualModel?: string | null; httpStatus?: number | null;
}
export interface ReportVerificationInput {
  verificationId?: string; at?: number; status: "passed" | "failed" | "unknown";
  source: "executor_assertion"; actionId?: string; decisionId?: string; code?: string;
}
export interface ReportFeedbackInput {
  feedbackId?: string; at?: number; decisionId?: string; actionId?: string;
  verdict: "positive" | "negative" | "neutral"; verification: "unverified" | "verified" | "disputed";
}
export interface ReportEvent {
  event_id: string; event_type: ReportEventType; operation_id: string; at: number; sequence: number;
  [key: string]: unknown;
}
export interface StoredReportOperation {
  record: OperationRecord; captured: boolean; taskId: string | null; detailState: ReportAvailability;
  startedMonoMs: number | null; endedMonoMs: number | null; clockDomain: string | null;
  /** Original observed completion; later reconciliation must not move it. */
  endedAt?: number | null;
  incompleteReasons: string[];
}
