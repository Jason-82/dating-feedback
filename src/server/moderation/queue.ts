import { and, asc, eq, isNull } from "drizzle-orm";
import type { z } from "zod";
import type { AppContext } from "../context";
import { HOUR_MS } from "../clock";
import { moderationFlags, safetyReports } from "../db/schema";
import { conflict, notFound } from "../errors";
import type { SafetyQueueResponse } from "@/lib/contracts";
import { assertActiveStaff, requireUuid, type StaffActor } from "./access-log";

/**
 * The staff safety queue (spec: Screens > Staff: safety queue; GET /api/admin/safety): open safety
 * reports, oldest first, with how long each has waited against the 48-hour review target, plus the
 * requesters an automatic rule put in the queue (moderation_flags).
 *
 * The queue carries ids, categories and times only. Case content (the form details, the transcript
 * copy) is read one case at a time through viewSafetyReport, which needs a reason and is logged.
 */

export type SafetyQueue = z.infer<typeof SafetyQueueResponse>;
type QueueReport = SafetyQueue["reports"][number];
type QueueFlag = SafetyQueue["flags"][number];

/**
 * Spec (AI interviewer > Safety handling): "Moderation reviews within 48 hours." A report open longer
 * is overdue. Kept here until src/lib/domain.ts has a home for it.
 */
export const SAFETY_REVIEW_TARGET_HOURS = 48;

export async function getSafetyQueue(ctx: Pick<AppContext, "db" | "clock">): Promise<SafetyQueue> {
  const now = ctx.clock.now();
  const reports = await listOpenSafetyReports(ctx);
  const flags = await listOpenFlags(ctx);
  return {
    reports: reports.map((report) => ({ ...report, createdAt: report.createdAt.toISOString(), ...waitingTime(report.createdAt, now) })),
    flags: flags.map((flag) => ({ ...flag, createdAt: flag.createdAt.toISOString() })),
  };
}

export interface ResolvedFlag {
  id: string;
  userId: string;
  reason: QueueFlag["reason"];
  resolvedAt: string;
}

/**
 * Takes a requester out of the queue for one rule. Only an open flag can be resolved, so two staff
 * resolving the same flag can't both record it; a later rule hit opens a new flag.
 */
export async function resolveFlag(
  ctx: Pick<AppContext, "db" | "clock" | "logger">,
  staff: StaffActor,
  flagId: string,
): Promise<ResolvedFlag> {
  assertActiveStaff(staff);
  const id = requireUuid(flagId);
  const now = ctx.clock.now();
  const [resolved] = await ctx.db
    .update(moderationFlags)
    .set({ resolvedAt: now, resolvedByStaffId: staff.id })
    .where(and(eq(moderationFlags.id, id), isNull(moderationFlags.resolvedAt)))
    .returning({ id: moderationFlags.id, userId: moderationFlags.userId, reason: moderationFlags.reason });
  if (!resolved) throw await flagNotOpen(ctx, id);
  ctx.logger.info("moderation_flag_resolved", { flag_id: id, staff_id: staff.id });
  return { id: resolved.id, userId: resolved.userId, reason: resolved.reason as QueueFlag["reason"], resolvedAt: now.toISOString() };
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/** Open reports, oldest first; ties broken by id so the order is stable between page loads. */
async function listOpenSafetyReports(ctx: Pick<AppContext, "db">) {
  const rows = await ctx.db
    .select({
      id: safetyReports.id,
      createdAt: safetyReports.createdAt,
      source: safetyReports.source,
      category: safetyReports.category,
      status: safetyReports.status,
      userId: safetyReports.userId,
    })
    .from(safetyReports)
    .where(eq(safetyReports.status, "open"))
    .orderBy(asc(safetyReports.createdAt), asc(safetyReports.id));
  return rows.map((row) => ({ ...row, status: row.status as QueueReport["status"] }));
}

async function listOpenFlags(ctx: Pick<AppContext, "db">) {
  const rows = await ctx.db
    .select({ id: moderationFlags.id, userId: moderationFlags.userId, reason: moderationFlags.reason, createdAt: moderationFlags.createdAt })
    .from(moderationFlags)
    .where(isNull(moderationFlags.resolvedAt))
    .orderBy(asc(moderationFlags.createdAt), asc(moderationFlags.id));
  return rows.map((row) => ({ ...row, reason: row.reason as QueueFlag["reason"] }));
}

/**
 * Hours waited, to one decimal for display. Overdue is decided on the exact time, strictly past the
 * target, so a report at exactly 48 hours is not yet overdue.
 */
function waitingTime(createdAt: Date, now: Date): Pick<QueueReport, "hoursOpen" | "overdue"> {
  const waitedMs = Math.max(0, now.getTime() - createdAt.getTime());
  return {
    hoursOpen: Math.round((waitedMs / HOUR_MS) * 10) / 10,
    overdue: waitedMs > SAFETY_REVIEW_TARGET_HOURS * HOUR_MS,
  };
}

/** Tells an unknown flag (not found) apart from one someone already resolved (conflict). */
async function flagNotOpen(ctx: Pick<AppContext, "db">, id: string): Promise<Error> {
  const [existing] = await ctx.db.select({ id: moderationFlags.id }).from(moderationFlags).where(eq(moderationFlags.id, id));
  return existing ? conflict("This flag is already resolved.") : notFound("No such flag.");
}
