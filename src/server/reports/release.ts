import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, lte, ne, sql } from "drizzle-orm";
import { ReportContent } from "@/lib/contracts";
import type { AppContext } from "../context";
import { reports, requests, responses, users } from "../db/schema";
import { reportReadyEmail } from "../email/templates";
import { AppError } from "../errors";
import { enqueueJob } from "../jobs/queue";
import { errorFields } from "../logger";
import { rebuildAllTimeView } from "./all-time";
import { eligibilityCutoff, monthName, releaseInstant } from "./periods";
import { buildReportContent, countedResponses, listRequestersWithEligibleResponses, loadEligiblePoolResponses } from "./pooling";

/**
 * Monthly release (spec: Pooling and release; Notifications > Report ready). On the 1st, every
 * requester with eligible responses gets a report if the pool passes the thresholds and the
 * "everyone answered" guard; otherwise their responses simply wait for the next month. Each
 * requester's release is one transaction: the report, the responses it used, the all-time view
 * and the "report ready" email job commit together or not at all.
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Job handler for `monthly_reports`: builds and releases every eligible requester's report for the
 * period ("YYYY-MM"). Idempotent: a released response is never used again and a requester gets at
 * most one report per period, so a rerun only releases what is still due. `skipped` counts
 * requesters with eligible responses who got no report this run.
 *
 * Refuses to run before the period's release instant: the 7-day rule is measured from that
 * instant, so an early run would release responses that are not yet 7 days old.
 */
export async function releaseMonthlyReports(ctx: AppContext, period: string): Promise<{ released: number; skipped: number }> {
  if (ctx.clock.now().getTime() < releaseInstant(period).getTime()) {
    throw new AppError("not_allowed_yet", "Reports for this period can't be released before the release time.");
  }

  let released = 0;
  let skipped = 0;
  let failed = 0;
  for (const userId of await listRequestersWithEligibleResponses(ctx, period)) {
    try {
      const reportId = await releaseForRequester(ctx, userId, period);
      if (reportId === null) {
        skipped += 1;
      } else {
        released += 1;
        ctx.logger.info("report_released", { report_id: reportId, period });
      }
    } catch (error) {
      // One requester's failure must not hold back everyone else's report; the rerun retries it.
      failed += 1;
      ctx.logger.error("report_release_failed", { user_id: userId, period, ...errorFields(error) });
    }
  }

  ctx.logger.info("monthly_reports_done", { period, released, not_released: skipped, failed });
  if (failed > 0) throw new Error(`Report release failed for ${failed} requester(s)`);
  return { released, skipped };
}

/**
 * Rules 1 to 4 for one requester, all inside one transaction. Returns the new report's id, or null
 * when nothing is released (the responses then roll into the next month).
 */
async function releaseForRequester(ctx: AppContext, userId: string, period: string): Promise<string | null> {
  return ctx.db.transaction(async (tx) => {
    // Everything below must use the transaction: on PGlite the outer handle waits for it to end.
    const txCtx: AppContext = { ...ctx, db: tx };
    if (!(await lockReleasableRequester(txCtx, userId))) return null;
    if (await hasReportForPeriod(txCtx, userId, period)) return null;

    const pool = await loadEligiblePoolResponses(txCtx, userId, period, { lock: true });
    const built = buildReportContent({ period, responses: pool });
    if (!built) return null;
    if (await everyoneAnswered(txCtx, userId, period, built.nResponses)) return null;

    // Parsing strips anything outside the contract before it is stored.
    const reportId = await insertReport(txCtx, userId, period, ReportContent.parse(built));
    if (!reportId) return null;

    await attachResponses(txCtx, reportId, countedResponses(pool).map((response) => response.responseId));
    await rebuildAllTimeView(txCtx, userId);
    await enqueueJob(txCtx, { kind: "send_report_ready", payload: { reportId }, dedupeKey: `report_ready:${reportId}` });
    return reportId;
  });
}

/**
 * Locks the requester's row for the rest of the transaction, so two releases for the same
 * requester (say, a catch-up run beside the current month's) can't interleave and leave the
 * all-time view missing one of them. Banned requesters (and deleted accounts) get no report.
 */
async function lockReleasableRequester(ctx: AppContext, userId: string): Promise<boolean> {
  const [user] = await ctx.db.select({ status: users.status }).from(users).where(eq(users.id, userId)).for("no key update");
  return user !== undefined && user.status !== "banned";
}

async function hasReportForPeriod(ctx: AppContext, userId: string, period: string): Promise<boolean> {
  const [row] = await ctx.db
    .select({ id: reports.id })
    .from(reports)
    .where(and(eq(reports.userId, userId), eq(reports.period, period)))
    .limit(1);
  return row !== undefined;
}

/**
 * Rule 4: holds the report when its responders are at least as many as the links that could be
 * behind it, since releasing it would show that everyone the requester sent a link to answered.
 * Those links: made by the cutoff, not marked wrong person (nothing from those can be pooled), and
 * not already answered into a released report. Withdrawn links count: their dates were deleted,
 * but they were sent, and leaving them out would let deleting a date change a report.
 */
async function everyoneAnswered(ctx: AppContext, userId: string, period: string, responders: number): Promise<boolean> {
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(requests)
    .where(
      and(
        eq(requests.userId, userId),
        lte(requests.createdAt, eligibilityCutoff(period)),
        ne(requests.status, "wrong_person"),
        sql`not exists (select 1 from ${responses} where ${responses.requestId} = ${requests.id} and ${responses.reportId} is not null)`,
      ),
    );
  return responders >= (row?.n ?? 0);
}

/** Inserts the report, or returns null when the requester already has one for the period. */
async function insertReport(ctx: AppContext, userId: string, period: string, content: ReportContent): Promise<string | null> {
  const inserted = await ctx.db
    .insert(reports)
    .values({ id: randomUUID(), userId, period, nResponses: content.nResponses, content, releasedAt: ctx.clock.now() })
    .onConflictDoNothing({ target: [reports.userId, reports.period] })
    .returning({ id: reports.id });
  return inserted[0]?.id ?? null;
}

/**
 * Marks the responses the report used, so no later report can use them again. They are locked,
 * so all of them should still be free; if not, throwing rolls the whole release back.
 */
async function attachResponses(ctx: AppContext, reportId: string, responseIds: readonly string[]): Promise<void> {
  const ids = [...new Set(responseIds)];
  const updated = await ctx.db
    .update(responses)
    .set({ reportId })
    .where(and(inArray(responses.id, ids), isNull(responses.reportId)))
    .returning({ id: responses.id });
  if (updated.length !== ids.length) throw new Error("Responses changed during report release");
}

/**
 * Job handler for `send_report_ready`: tells the requester a report is out. The email carries only
 * the month and a link to the report, never its content. Skips quietly (so the job doesn't retry)
 * when the report or the account is gone, or the requester is banned.
 */
export async function sendReportReadyEmail(ctx: AppContext, reportId: string): Promise<void> {
  if (!UUID_PATTERN.test(reportId)) {
    ctx.logger.warn("report_ready_email_not_sent", { reason: "bad_report_id" });
    return;
  }
  const [row] = await ctx.db
    .select({ id: reports.id, period: reports.period, to: users.email, status: users.status })
    .from(reports)
    .innerJoin(users, eq(users.id, reports.userId))
    .where(eq(reports.id, reportId))
    .limit(1);
  if (!row) {
    ctx.logger.info("report_ready_email_not_sent", { report_id: reportId, reason: "gone" });
    return;
  }
  if (row.status === "banned") {
    ctx.logger.info("report_ready_email_not_sent", { report_id: reportId, reason: "banned" });
    return;
  }

  await ctx.email.send(
    reportReadyEmail({
      to: row.to,
      monthName: monthName(row.period),
      reportUrl: `${ctx.config.appUrl}/reports/${row.id}`,
      appName: ctx.config.appName,
    }),
  );
  ctx.logger.info("report_ready_email_sent", { report_id: row.id });
}
