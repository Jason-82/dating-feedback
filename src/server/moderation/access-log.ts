import { randomUUID } from "node:crypto";
import type { z } from "zod";
import type { AppContext } from "../context";
import { staffAccessLog, type staffUsers } from "../db/schema";
import { AppError, notFound } from "../errors";
import { StaffReasonBody } from "@/lib/contracts";

/**
 * The staff access log (spec: Security): "Staff read transcripts only for safety cases, and every
 * read goes in the access log." Every console read of a safety report, a transcript, a requester
 * account or the taxonomy review list is recorded with who read it, what, when and why.
 *
 * Callers write the row before they read anything sensitive, so a read can never happen without its
 * record: if the insert fails, the read doesn't happen.
 *
 * This file also holds the checks every staff-console service shares (acting staff, ids, bodies).
 */

type StaffUserRow = typeof staffUsers.$inferSelect;

/**
 * The staff member acting in the console: the row `requireStaff()` returns. Only the id is needed;
 * `disabledAt`, when present, lets a service refuse a disabled account on its own.
 */
export type StaffActor = Pick<StaffUserRow, "id"> & Partial<Pick<StaffUserRow, "disabledAt">>;

/** What a staff read can be about (the staff_access_log.object_type check). */
export const STAFF_ACCESS_OBJECT_TYPES = ["safety_report", "interview_transcript", "user", "taxonomy_other"] as const;
export type StaffAccessObjectType = (typeof STAFF_ACCESS_OBJECT_TYPES)[number];

/**
 * object_id for a read of a whole list rather than one row (the taxonomy review). The column is a
 * non-null uuid, so lists use the nil UUID instead of inventing an id that looks like a real row.
 */
export const LIST_ACCESS_OBJECT_ID = "00000000-0000-0000-0000-000000000000";

export interface StaffAccess {
  objectType: StaffAccessObjectType;
  objectId: string;
  /** Why the staff member needs this read: 3 to 500 characters once trimmed (StaffReasonBody). */
  reason: string;
}

/** Records one staff read. Throws (and records nothing) for a missing reason or a disabled account. */
export async function recordStaffAccess(
  ctx: Pick<AppContext, "db" | "clock">,
  staff: StaffActor,
  access: StaffAccess,
): Promise<{ id: string }> {
  assertActiveStaff(staff);
  const reason = parseStaffReason(access.reason);
  const id = randomUUID();
  await ctx.db.insert(staffAccessLog).values({
    id,
    staffId: staff.id,
    objectType: access.objectType,
    objectId: access.objectId,
    reason,
    createdAt: ctx.clock.now(),
  });
  return { id };
}

// ---------------------------------------------------------------------------
// Checks shared by the staff-console services
// ---------------------------------------------------------------------------

/**
 * The trimmed reason for a staff read, or a bad_request error. The message never echoes the reason:
 * staff sometimes paste case details into it.
 */
export function parseStaffReason(reason: unknown): string {
  const parsed = StaffReasonBody.safeParse({ reason });
  if (!parsed.success) throw new AppError("bad_request", "Give a reason of 3 to 500 characters.");
  return parsed.data.reason;
}

/**
 * Defense in depth: the route guard already treats a disabled staff account as signed out, but a
 * service must not act for one even if a caller skipped the guard.
 */
export function assertActiveStaff(staff: StaffActor): void {
  if (staff.disabledAt) throw new AppError("forbidden", "Not allowed.");
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Ids arrive as route params. A malformed one reads as not found, like an unknown one, instead of
 * reaching Postgres as a cast error.
 */
export function requireUuid(id: unknown): string {
  if (typeof id !== "string" || !UUID_PATTERN.test(id)) throw notFound();
  return id.toLowerCase();
}

/**
 * Re-checks a body for callers that skipped the route's validation (jobs, scripts, tests). The error
 * names the failing fields, never the submitted values.
 */
export function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".") || "(body)"))].join(", ");
  throw new AppError("bad_request", `Invalid request: ${fields}.`);
}
