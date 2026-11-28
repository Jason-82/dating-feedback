import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, gte, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "../context";
import { addDays } from "../clock";
import { revokeAllSessionsForUser } from "../auth/sessions";
import { moderationActions, moderationFlags, requesterEvents, requests, safetyReports, users } from "../db/schema";
import { moderationNoticeEmail } from "../email/templates";
import { AppError, notFound } from "../errors";
import { enqueueJob } from "../jobs/queue";
import { errorFields } from "../logger";
import { ModerationActionBody } from "@/lib/contracts";
import { MODERATION_ACTIONS, REPORT_RELEASE_UTC_HOUR, type ModerationAction, type UserStatus } from "@/lib/domain";
import { assertActiveStaff, parseBody, recordStaffAccess, requireUuid, type StaffActor } from "./access-log";
import { RULE_WINDOW_DAYS, type FlagReason } from "./rules";

/**
 * Staff: user detail and actions (spec: Screens; GET /api/admin/users/{id}, POST .../actions).
 *
 * The detail view is logged and shows account facts, counts and moderation history only: never a
 * date label, anything a responder sent, or report contents.
 *
 * Actions (spec: Edge cases > Safety report; Requester: send the feedback link):
 * - warn: an email only, sent on the next 1st rather than right away, so its timing points at a
 *   month instead of at whoever filed a report.
 * - suspend: takes effect at once. The requester can't make links, and every live link closes
 *   (responders see the closed page).
 * - unsuspend: the account is active again. Links closed by the suspension stay closed: a link is
 *   never reissued.
 * - ban: the account is closed. Its live links close and every sign-in session ends.
 * Every action is recorded and the requester gets the matching moderation notice, which never names
 * a date or link. A notice that fails to send is logged and doesn't undo the action.
 */

// ---------------------------------------------------------------------------
// User detail
// ---------------------------------------------------------------------------

/** The access log reason for opening a user's detail page (the page itself takes no reason). */
export const USER_DETAIL_ACCESS_REASON = "user detail view";
/** How many past moderation actions the detail page lists, newest first. */
export const USER_DETAIL_RECENT_ACTIONS = 20;

export interface UserDetail {
  id: string;
  email: string;
  status: UserStatus;
  createdAt: string;
  onboarded: boolean;
  /** Counts over the review rule's window (30 days). Counts only: never which links or dates. */
  recent: {
    windowDays: number;
    linksCreated: number;
    stops: number;
    /** Links closed with "This wasn't me", which the review rule counts alongside stops. */
    wrongPerson: number;
    /** Links answered within 10 minutes of being made (the fast_answers rule). */
    fastAnswers: number;
    safetyReports: number;
  };
  actions: { id: string; action: ModerationAction; reason: string; staffId: string; createdAt: string }[];
  openFlags: { id: string; reason: FlagReason; createdAt: string }[];
}

export async function getUserDetail(ctx: Pick<AppContext, "db" | "clock">, staff: StaffActor, userId: string): Promise<UserDetail> {
  assertActiveStaff(staff);
  const id = requireUuid(userId);
  if (!(await userExists(ctx, id))) throw noSuchUser();

  await recordStaffAccess(ctx, staff, { objectType: "user", objectId: id, reason: USER_DETAIL_ACCESS_REASON });

  const [account] = await ctx.db
    .select({ email: users.email, status: users.status, createdAt: users.createdAt, onboardedAt: users.onboardedAt })
    .from(users)
    .where(eq(users.id, id));
  if (!account) throw noSuchUser();
  return {
    id,
    email: account.email,
    status: account.status as UserStatus,
    createdAt: account.createdAt.toISOString(),
    onboarded: account.onboardedAt !== null,
    recent: await countRecentActivity(ctx, id, addDays(ctx.clock.now(), -RULE_WINDOW_DAYS)),
    actions: await listRecentActions(ctx, id),
    openFlags: await listOpenFlagsFor(ctx, id),
  };
}

// ---------------------------------------------------------------------------
// Moderation actions
// ---------------------------------------------------------------------------

export type ModerationActionInput = z.infer<typeof ModerationActionBody>;

export interface ModerationActionResult {
  actionId: string;
  action: ModerationAction;
  /** The account's status after the action. */
  status: UserStatus;
  /** Live links closed by a suspension or ban. */
  linksWithdrawn: number;
  /** Sign-in sessions ended by a ban. */
  sessionsRevoked: number;
  /** "sent" now, "scheduled" for the next 1st (warnings), or "failed" (logged; the action stands). */
  notice: "sent" | "scheduled" | "failed";
  /** When a scheduled notice goes out. */
  noticeAt: string | null;
}

interface ActionRule {
  /** Statuses the action applies to; anything else is a conflict. */
  allowedFrom: readonly UserStatus[];
  /** The status it sets, if any. */
  to: UserStatus | null;
  closesLinks: boolean;
  endsSessions: boolean;
}

const ACTION_RULES: Record<ModerationAction, ActionRule> = {
  warn: { allowedFrom: ["active", "suspended"], to: null, closesLinks: false, endsSessions: false },
  suspend: { allowedFrom: ["active"], to: "suspended", closesLinks: true, endsSessions: false },
  unsuspend: { allowedFrom: ["suspended"], to: "active", closesLinks: false, endsSessions: false },
  ban: { allowedFrom: ["active", "suspended"], to: "banned", closesLinks: true, endsSessions: true },
};

/**
 * Applies one action. The status change, the closed links, the ended sessions, the action record
 * and (for a warning) the scheduled notice commit together, under a row lock on the account, so two
 * staff acting at once can't both apply conflicting changes. Immediate notices go out after commit.
 */
export async function applyModerationAction(
  ctx: AppContext,
  staff: StaffActor,
  userId: string,
  input: ModerationActionInput,
): Promise<ModerationActionResult> {
  assertActiveStaff(staff);
  const id = requireUuid(userId);
  const { action, reason } = parseBody(ModerationActionBody, input);
  const now = ctx.clock.now();

  const applied = await ctx.db.transaction((tx) => applyInTransaction({ ...ctx, db: tx }, { userId: id, staffId: staff.id, action, reason, now }));
  const notice = applied.noticeAt ? "scheduled" : await sendNoticeNow(ctx, { userId: id, email: applied.email, action });

  ctx.logger.info("moderation_action_applied", {
    user_id: id,
    staff_id: staff.id,
    action,
    links_withdrawn: applied.linksWithdrawn,
    sessions_revoked: applied.sessionsRevoked,
    notice,
  });
  return {
    actionId: applied.actionId,
    action,
    status: applied.status,
    linksWithdrawn: applied.linksWithdrawn,
    sessionsRevoked: applied.sessionsRevoked,
    notice,
    noticeAt: applied.noticeAt?.toISOString() ?? null,
  };
}

/**
 * When a warning goes out: the next 1st at the report release hour (15:00 UTC), alongside the
 * monthly report emails. Spec: "Warnings go out on the next 1st, not right after a report."
 */
export function warningNoticeAt(now: Date): Date {
  const thisMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, REPORT_RELEASE_UTC_HOUR);
  if (now.getTime() < thisMonth) return new Date(thisMonth);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, REPORT_RELEASE_UTC_HOUR));
}

// ---------------------------------------------------------------------------
// The send_moderation_notice job
// ---------------------------------------------------------------------------

export const ModerationNoticePayload = z.object({ userId: z.uuid(), action: z.enum(MODERATION_ACTIONS) });
export type ModerationNoticePayload = z.infer<typeof ModerationNoticePayload>;

/**
 * A malformed notice payload. The job registry (jobs/handlers.ts) turns it into the runner's
 * permanent invalid-payload failure, since no retry could fix it. Names the field (a fixed key),
 * never its value.
 */
export class InvalidNoticePayloadError extends AppError {
  readonly field: string;

  constructor(field: string) {
    super("bad_request", "Invalid moderation notice payload.");
    this.name = "InvalidNoticePayloadError";
    this.field = field;
  }
}

/**
 * Job handler for `send_moderation_notice` (warnings scheduled for the next 1st), registered in
 * jobs/handlers.ts. The address is read when the job runs, so a changed email is honored and a
 * deleted account gets nothing. A notice that no longer matches the account (a warning to an
 * account banned since) is skipped. A send failure throws, so the queue retries it with backoff.
 */
export async function sendModerationNotice(
  ctx: Pick<AppContext, "db" | "email" | "config" | "logger">,
  payload: unknown,
): Promise<"sent" | "skipped"> {
  const notice = parseNoticePayload(payload);
  const [user] = await ctx.db.select({ email: users.email, status: users.status }).from(users).where(eq(users.id, notice.userId));
  if (!user || !noticeStillApplies(notice.action, user.status as UserStatus)) {
    ctx.logger.info("moderation_notice_skipped", { user_id: notice.userId, action: notice.action, missing: !user });
    return "skipped";
  }
  await ctx.email.send(moderationNoticeEmail({ to: user.email, action: notice.action, appName: ctx.config.appName }));
  ctx.logger.info("moderation_notice_sent", { user_id: notice.userId, action: notice.action });
  return "sent";
}

// ---------------------------------------------------------------------------
// Internals: actions
// ---------------------------------------------------------------------------

interface AppliedAction {
  actionId: string;
  /** For the notice sent after commit; never logged or returned. */
  email: string;
  status: UserStatus;
  linksWithdrawn: number;
  sessionsRevoked: number;
  noticeAt: Date | null;
}

/** Inside the transaction: use only `tx` (on embedded PGlite it holds the only connection). */
async function applyInTransaction(
  tx: AppContext,
  input: { userId: string; staffId: string; action: ModerationAction; reason: string; now: Date },
): Promise<AppliedAction> {
  const { userId, action, now } = input;
  const [user] = await tx.db
    .select({ email: users.email, status: users.status })
    .from(users)
    .where(eq(users.id, userId))
    .for("update");
  if (!user) throw noSuchUser();
  const current = user.status as UserStatus;
  const rule = ACTION_RULES[action];
  if (!rule.allowedFrom.includes(current)) throw actionConflict(action, current);

  if (rule.to) await tx.db.update(users).set({ status: rule.to }).where(eq(users.id, userId));
  const linksWithdrawn = rule.closesLinks ? await withdrawLiveLinks(tx, userId, now) : 0;
  const sessionsRevoked = rule.endsSessions ? await revokeAllSessionsForUser(tx, userId) : 0;
  const actionId = randomUUID();
  await tx.db.insert(moderationActions).values({ id: actionId, userId, action, reason: input.reason, staffId: input.staffId, createdAt: now });
  const noticeAt = action === "warn" ? await scheduleWarningNotice(tx, userId, now) : null;

  return { actionId, email: user.email, status: rule.to ?? current, linksWithdrawn, sessionsRevoked, noticeAt };
}

/**
 * Closes the requester's live links ("withdrawn": responders see the closed page). A link already
 * past its expiry is left for the daily job to mark expired, so it keeps reading "Expired".
 */
async function withdrawLiveLinks(tx: Pick<AppContext, "db">, userId: string, now: Date): Promise<number> {
  const withdrawn = await tx.db
    .update(requests)
    .set({ status: "withdrawn", closedAt: now })
    .where(and(eq(requests.userId, userId), eq(requests.status, "live"), gt(requests.expiresAt, now)))
    .returning({ id: requests.id });
  return withdrawn.length;
}

/**
 * Queues the warning for the next 1st. One warning email per account per 1st: warning twice in a
 * month records both actions but sends one notice.
 */
async function scheduleWarningNotice(tx: Pick<AppContext, "db" | "clock">, userId: string, now: Date): Promise<Date> {
  const runAt = warningNoticeAt(now);
  await enqueueJob(tx, {
    kind: "send_moderation_notice",
    payload: { userId, action: "warn" },
    runAt,
    dedupeKey: `moderation_notice:warn:${userId}:${runAt.toISOString().slice(0, 7)}`,
  });
  return runAt;
}

/** Best effort: the action is already committed, so a failed send is logged (class name only) and reported. */
async function sendNoticeNow(
  ctx: Pick<AppContext, "email" | "config" | "logger">,
  notice: { userId: string; email: string; action: ModerationAction },
): Promise<"sent" | "failed"> {
  try {
    await ctx.email.send(moderationNoticeEmail({ to: notice.email, action: notice.action, appName: ctx.config.appName }));
    return "sent";
  } catch (error) {
    ctx.logger.warn("moderation_notice_failed", { user_id: notice.userId, action: notice.action, ...errorFields(error) });
    return "failed";
  }
}

/** The account's status rides along (an enum, nothing personal) so the console can refresh its view. */
function actionConflict(action: ModerationAction, status: UserStatus): AppError {
  return new AppError("conflict", conflictMessage(action, status), { status });
}

/** Only these combinations conflict (see ACTION_RULES): anything on a banned account, suspend twice, unsuspend an active one. */
function conflictMessage(action: ModerationAction, status: UserStatus): string {
  if (status === "banned") return action === "ban" ? "This account is already banned." : "This account is banned.";
  if (action === "suspend") return "This account is already suspended.";
  return "This account isn't suspended.";
}

function noticeStillApplies(action: ModerationAction, status: UserStatus): boolean {
  switch (action) {
    case "warn":
      return status !== "banned";
    case "suspend":
      return status === "suspended";
    case "unsuspend":
      return status === "active";
    case "ban":
      return status === "banned";
  }
}

function parseNoticePayload(payload: unknown): ModerationNoticePayload {
  const parsed = ModerationNoticePayload.safeParse(payload);
  if (parsed.success) return parsed.data;
  // The first bad field is one of the schema's keys; a payload that isn't an object has none.
  const field = parsed.error.issues[0]?.path[0];
  throw new InvalidNoticePayloadError(typeof field === "string" && field in ModerationNoticePayload.shape ? field : "payload");
}

// ---------------------------------------------------------------------------
// Internals: user detail
// ---------------------------------------------------------------------------

/**
 * Links made, stops and fast answers come from requester_events, which survive date deletion.
 * requester_events has no wrong-person kind yet, so "This wasn't me" marks are counted from the
 * links themselves (status wrong_person, closed in the window).
 */
async function countRecentActivity(ctx: Pick<AppContext, "db">, userId: string, since: Date): Promise<UserDetail["recent"]> {
  const events = await ctx.db
    .select({ kind: requesterEvents.kind, n: sql<number>`count(*)::int` })
    .from(requesterEvents)
    .where(and(eq(requesterEvents.userId, userId), gte(requesterEvents.createdAt, since)))
    .groupBy(requesterEvents.kind);
  const byKind = new Map(events.map((row) => [row.kind, row.n]));
  const [wrongPerson] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(requests)
    .where(and(eq(requests.userId, userId), eq(requests.status, "wrong_person"), gte(requests.closedAt, since)));
  const [reports] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(safetyReports)
    .where(and(eq(safetyReports.userId, userId), gte(safetyReports.createdAt, since)));
  return {
    windowDays: RULE_WINDOW_DAYS,
    linksCreated: byKind.get("link_created") ?? 0,
    stops: byKind.get("link_stopped") ?? 0,
    wrongPerson: wrongPerson?.n ?? 0,
    fastAnswers: byKind.get("fast_answer") ?? 0,
    safetyReports: reports?.n ?? 0,
  };
}

async function listRecentActions(ctx: Pick<AppContext, "db">, userId: string): Promise<UserDetail["actions"]> {
  const rows = await ctx.db
    .select({
      id: moderationActions.id,
      action: moderationActions.action,
      reason: moderationActions.reason,
      staffId: moderationActions.staffId,
      createdAt: moderationActions.createdAt,
    })
    .from(moderationActions)
    .where(eq(moderationActions.userId, userId))
    .orderBy(desc(moderationActions.createdAt), desc(moderationActions.id))
    .limit(USER_DETAIL_RECENT_ACTIONS);
  return rows.map((row) => ({ ...row, action: row.action as ModerationAction, createdAt: row.createdAt.toISOString() }));
}

async function listOpenFlagsFor(ctx: Pick<AppContext, "db">, userId: string): Promise<UserDetail["openFlags"]> {
  const rows = await ctx.db
    .select({ id: moderationFlags.id, reason: moderationFlags.reason, createdAt: moderationFlags.createdAt })
    .from(moderationFlags)
    .where(and(eq(moderationFlags.userId, userId), isNull(moderationFlags.resolvedAt)))
    .orderBy(asc(moderationFlags.createdAt));
  return rows.map((row) => ({ ...row, reason: row.reason as FlagReason, createdAt: row.createdAt.toISOString() }));
}

async function userExists(ctx: Pick<AppContext, "db">, id: string): Promise<boolean> {
  const [row] = await ctx.db.select({ id: users.id }).from(users).where(eq(users.id, id));
  return row !== undefined;
}

function noSuchUser(): AppError {
  return notFound("No such user.");
}
