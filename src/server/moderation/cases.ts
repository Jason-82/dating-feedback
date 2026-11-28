import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "../context";
import { safetyReports } from "../db/schema";
import { AppError, conflict, notFound } from "../errors";
import { ChatMessage, ResolveSafetyBody } from "@/lib/contracts";
import type { SafetyCategory } from "@/lib/domain";
import { assertActiveStaff, parseBody, parseStaffReason, recordStaffAccess, requireUuid, type StaffActor } from "./access-log";
import type { SafetySource } from "./safety";

/**
 * One safety case, as staff see it (spec: POST /api/admin/safety/{id}/view and /close).
 *
 * Reading a case needs a reason and writes the staff access log first; only then is its content
 * loaded and decrypted (spec: Security). Closing a case deletes its content at once: the spec keeps
 * safety-case content "until the case closes, at most 90 days", and a read past that limit gets
 * nothing, whatever the daily purge has done yet.
 */

type SafetyReportRow = typeof safetyReports.$inferSelect;

export interface SafetyReportView {
  id: string;
  category: SafetyCategory | "unspecified";
  source: SafetySource;
  status: "open" | "closed";
  createdAt: string;
  /** The requester the report concerns; null once their account was deleted. */
  userId: string | null;
  resolvedAt: string | null;
  resolution: string | null;
  /** The responder's own words from the form; null when none were given or the content is deleted. */
  details: string | null;
  /** The copy of the flagged chat kept for the case; null when there was none or the content is deleted. */
  transcript: ChatMessage[] | null;
  /** True once the case content is gone (the case closed, or it reached the 90-day limit). */
  contentDeleted: boolean;
  contentDeletedAt: string | null;
}

/**
 * Reads one case for review. Order matters: the reason is checked and the access is logged before
 * the content is even loaded, so a failed log write means nothing was read.
 */
export async function viewSafetyReport(
  ctx: Pick<AppContext, "db" | "clock" | "crypto" | "logger">,
  staff: StaffActor,
  reportId: string,
  reason: string,
): Promise<SafetyReportView> {
  const why = parseStaffReason(reason);
  assertActiveStaff(staff);
  const id = requireUuid(reportId);
  if (!(await safetyReportExists(ctx, id))) throw noSuchReport();

  await recordStaffAccess(ctx, staff, { objectType: "safety_report", objectId: id, reason: why });

  const [row] = await ctx.db.select().from(safetyReports).where(eq(safetyReports.id, id));
  if (!row) throw noSuchReport();
  const content = await readCaseContent(ctx, row);
  return {
    id: row.id,
    category: row.category as SafetyReportView["category"],
    source: row.source as SafetySource,
    status: row.status as SafetyReportView["status"],
    createdAt: row.createdAt.toISOString(),
    userId: row.userId,
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    resolution: row.resolution,
    ...content,
  };
}

export type ResolveSafetyInput = z.infer<typeof ResolveSafetyBody>;

export interface ResolvedSafetyReport {
  id: string;
  status: "closed";
  resolution: string;
  resolvedAt: string;
  contentDeletedAt: string;
}

/**
 * Closes a case: records who closed it, when and how (the staff note appended to the resolution
 * code), and deletes its content in the same statement. Only an open case can be closed, so two
 * staff closing it at once can't both record a resolution.
 *
 * Closing doesn't act on the requester; staff apply a warning or suspension with
 * applyModerationAction, and resolve the queue flag with resolveFlag.
 */
export async function resolveSafetyReport(
  ctx: Pick<AppContext, "db" | "clock" | "logger">,
  staff: StaffActor,
  reportId: string,
  input: ResolveSafetyInput,
): Promise<ResolvedSafetyReport> {
  assertActiveStaff(staff);
  const id = requireUuid(reportId);
  const body = parseBody(ResolveSafetyBody, input);
  const resolution = resolutionText(body);
  const now = ctx.clock.now();

  const [closed] = await ctx.db
    .update(safetyReports)
    .set({
      status: "closed",
      resolvedAt: now,
      resolvedByStaffId: staff.id,
      resolution,
      detailsEnc: null,
      transcriptEnc: null,
      // A case past its 90-day limit may already have been purged; keep that earlier time.
      contentDeletedAt: sql`coalesce(${safetyReports.contentDeletedAt}, ${now.toISOString()}::timestamptz)`,
    })
    .where(and(eq(safetyReports.id, id), eq(safetyReports.status, "open")))
    .returning({ contentDeletedAt: safetyReports.contentDeletedAt });
  if (!closed) throw (await safetyReportExists(ctx, id)) ? conflict("This case is already closed.") : noSuchReport();

  ctx.logger.info("safety_report_closed", { safety_report_id: id, staff_id: staff.id, resolution: body.resolution });
  return {
    id,
    status: "closed",
    resolution,
    resolvedAt: now.toISOString(),
    contentDeletedAt: (closed.contentDeletedAt ?? now).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

type CaseContent = Pick<SafetyReportView, "details" | "transcript" | "contentDeleted" | "contentDeletedAt">;

/**
 * The case content, decrypted, or nulls once it is gone. Content past its purge time is deleted
 * here and now rather than shown: the 90-day limit holds whether or not the daily job has run.
 */
async function readCaseContent(ctx: Pick<AppContext, "db" | "clock" | "crypto" | "logger">, row: SafetyReportRow): Promise<CaseContent> {
  if (row.contentDeletedAt) return deletedContent(row.contentDeletedAt);
  const now = ctx.clock.now();
  if (now.getTime() >= row.contentPurgeAfter.getTime()) return deletedContent(await purgeCaseContent(ctx, row.id, now));
  return {
    details: row.detailsEnc ? ctx.crypto.decrypt(row.detailsEnc, { table: "safety_reports", column: "details", id: row.id }) : null,
    transcript: row.transcriptEnc ? decryptTranscript(ctx, row.id, row.transcriptEnc) : null,
    contentDeleted: false,
    contentDeletedAt: null,
  };
}

function deletedContent(at: Date): CaseContent {
  return { details: null, transcript: null, contentDeleted: true, contentDeletedAt: at.toISOString() };
}

/** Deletes an expired case's content; returns when it was deleted (a concurrent purge's time if it won). */
async function purgeCaseContent(ctx: Pick<AppContext, "db" | "logger">, id: string, now: Date): Promise<Date> {
  const [purged] = await ctx.db
    .update(safetyReports)
    .set({ detailsEnc: null, transcriptEnc: null, contentDeletedAt: now })
    .where(and(eq(safetyReports.id, id), isNull(safetyReports.contentDeletedAt)))
    .returning({ id: safetyReports.id });
  if (purged) {
    ctx.logger.info("safety_report_content_purged", { safety_report_id: id, trigger: "staff_view" });
    return now;
  }
  const [row] = await ctx.db.select({ at: safetyReports.contentDeletedAt }).from(safetyReports).where(eq(safetyReports.id, id));
  return row?.at ?? now;
}

const Transcript = z.array(ChatMessage);

/**
 * The stored snapshot is written by createSafetyReport from ChatMessage[]; it is checked again here
 * so the console never renders something of another shape. A bad copy is reported by id only.
 */
function decryptTranscript(ctx: Pick<AppContext, "crypto" | "logger">, id: string, envelope: string): ChatMessage[] {
  const parsed = Transcript.safeParse(ctx.crypto.decryptJson<unknown>(envelope, { table: "safety_reports", column: "transcript", id }));
  if (parsed.success) return parsed.data;
  ctx.logger.error("safety_report_transcript_unreadable", { safety_report_id: id });
  throw new AppError("internal", "This case's chat copy couldn't be read.");
}

/** "no_action", or "warned: <note>" when staff added a note. The note's length is capped by ResolveSafetyBody. */
function resolutionText(body: ResolveSafetyInput): string {
  const note = body.note?.trim();
  return note ? `${body.resolution}: ${note}` : body.resolution;
}

async function safetyReportExists(ctx: Pick<AppContext, "db">, id: string): Promise<boolean> {
  const [row] = await ctx.db.select({ id: safetyReports.id }).from(safetyReports).where(eq(safetyReports.id, id));
  return row !== undefined;
}

function noSuchReport(): AppError {
  return notFound("No such safety report.");
}
