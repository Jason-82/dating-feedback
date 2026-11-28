import { and, desc, eq } from "drizzle-orm";
import type { z } from "zod";
import { AllTimeResponse, ReportContent, ReportFeedbackBody, ReportListResponse, ReportResponse } from "@/lib/contracts";
import type { AppContext } from "../context";
import { allTimeViews, reports } from "../db/schema";
import { AppError } from "../errors";

/**
 * What the requester sees of their reports (spec: Requester: results; Screens > reports list,
 * report view). Reads only the frozen `reports` and `all_time_views` rows, never theme items or
 * responses, so nothing here can show more than a released report already does. Every read is
 * scoped to the signed-in requester; someone else's report reads as not found.
 */

export type ReportList = z.infer<typeof ReportListResponse>;
export type ReportView = z.infer<typeof ReportResponse>;
export type AllTimeView = z.infer<typeof AllTimeResponse>;
export type ReportFeedbackInput = z.infer<typeof ReportFeedbackBody>;

type ReportRow = typeof reports.$inferSelect;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The requester's released reports, newest period first. */
export async function listReports(ctx: AppContext, userId: string): Promise<ReportList> {
  const rows = await ctx.db
    .select({
      id: reports.id,
      period: reports.period,
      nResponses: reports.nResponses,
      releasedAt: reports.releasedAt,
      feedbackAt: reports.feedbackAt,
    })
    .from(reports)
    .where(eq(reports.userId, userId))
    .orderBy(desc(reports.period), desc(reports.releasedAt));
  return {
    reports: rows.map((row) => ({
      id: row.id,
      period: row.period,
      nResponses: row.nResponses,
      releasedAt: row.releasedAt.toISOString(),
      feedbackGiven: row.feedbackAt !== null,
    })),
  };
}

/** One of the requester's reports; not_found unless they own it. */
export async function getReport(ctx: AppContext, userId: string, reportId: string): Promise<ReportView> {
  return toReportView(ctx, await findOwnReport(ctx, userId, reportId));
}

/**
 * The beta's two report questions (spec: Pilots): a 1-to-5 rating and "Did this tell you something
 * new?". Validated here as well as in the route, since the values go straight into the database.
 * The requester can change their answers; each change moves feedback_at.
 */
export async function submitReportFeedback(
  ctx: AppContext,
  userId: string,
  reportId: string,
  body: ReportFeedbackInput,
): Promise<ReportView> {
  const parsed = ReportFeedbackBody.safeParse(body);
  if (!parsed.success) {
    throw new AppError("bad_request", "Rating must be a whole number from 1 to 5, and newInfo must be true or false.");
  }
  if (!UUID_PATTERN.test(reportId)) throw reportNotFound();

  const [row] = await ctx.db
    .update(reports)
    .set({ rating: parsed.data.rating, newInfo: parsed.data.newInfo, feedbackAt: ctx.clock.now() })
    .where(and(eq(reports.id, reportId), eq(reports.userId, userId)))
    .returning();
  if (!row) throw reportNotFound();
  return toReportView(ctx, row);
}

/** The all-time view, or null before the requester's first report. It changes only when a report is released. */
export async function getAllTimeView(ctx: AppContext, userId: string): Promise<AllTimeView> {
  const [row] = await ctx.db.select().from(allTimeViews).where(eq(allTimeViews.userId, userId)).limit(1);
  if (!row) return { allTime: null };
  return {
    allTime: {
      nResponses: row.nResponses,
      updatedAt: row.updatedAt.toISOString(),
      content: storedContent(ctx, row.content, { user_id: row.userId }),
    },
  };
}

async function findOwnReport(ctx: AppContext, userId: string, reportId: string): Promise<ReportRow> {
  // A malformed id can't be anyone's report; checking first keeps it from becoming a database error.
  if (!UUID_PATTERN.test(reportId)) throw reportNotFound();
  const [row] = await ctx.db
    .select()
    .from(reports)
    .where(and(eq(reports.id, reportId), eq(reports.userId, userId)))
    .limit(1);
  if (!row) throw reportNotFound();
  return row;
}

function toReportView(ctx: AppContext, row: ReportRow): ReportView {
  const feedback = row.rating !== null && row.newInfo !== null ? { rating: row.rating, newInfo: row.newInfo } : null;
  return {
    report: {
      id: row.id,
      period: row.period,
      releasedAt: row.releasedAt.toISOString(),
      content: storedContent(ctx, row.content, { report_id: row.id }),
      feedback,
    },
  };
}

/**
 * Frozen content goes back through the contract, so only the fields it allows can ever reach the
 * requester (unknown keys are stripped). Content that doesn't parse is never shown raw.
 */
function storedContent(ctx: AppContext, value: unknown, logIds: Record<string, string>): ReportContent {
  const parsed = ReportContent.safeParse(value);
  if (parsed.success) return parsed.data;
  ctx.logger.error("report_content_invalid", logIds);
  throw new AppError("internal", "This report can't be shown right now.");
}

function reportNotFound(): AppError {
  return new AppError("not_found", "Report not found.");
}
