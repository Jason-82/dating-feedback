import type { AppContext } from "../context";

/** STUB (foundation): the reports module replaces these bodies; keep the signatures. */

/** Job handler for `monthly_reports`: builds and releases every eligible requester's report for the period ("YYYY-MM"). Idempotent. */
export async function releaseMonthlyReports(_ctx: AppContext, _period: string): Promise<{ released: number; skipped: number }> {
  throw new Error("not implemented");
}

/** Job handler for `send_report_ready`. */
export async function sendReportReadyEmail(_ctx: AppContext, _reportId: string): Promise<void> {
  throw new Error("not implemented");
}
