import { z, GetReportSchema, ListAutomationTasksSchema, ReportTraceSchema } from "@multizen/mcp-server/automation";
import { AutomationError } from "./AutomationJournal";
import type { AutomationReportStore } from "./AutomationReportStore";

type ReportQueries = Pick<AutomationReportStore, "getReport" | "listTasks" | "trace">;

/** Shared with the existing protected desktop automation IPC boundary. Convert
 * known query errors into UI metadata before uiHandle discards Error.code.
 * Never expose Zod issue contents or storage exception messages. */
export function queryAutomationReport(reports: ReportQueries | undefined, method: keyof ReportQueries, input: unknown) {
  try {
    if (!reports) throw new AutomationError("AUTOMATION_REPORTS_UNAVAILABLE");
    if (method === "getReport") return reports.getReport(GetReportSchema.parse(input));
    if (method === "listTasks") return reports.listTasks(ListAutomationTasksSchema.parse(input ?? {}));
    if (method === "trace") return reports.trace(ReportTraceSchema.parse(input));
    throw new AutomationError("INVALID_INPUT");
  } catch (error) {
    const code = error instanceof z.ZodError ? "INVALID_INPUT"
      : error instanceof AutomationError && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code) ? error.code : "AUTOMATION_FAILED";
    throw Object.assign(new Error(code), { code, errorCode: code });
  }
}
