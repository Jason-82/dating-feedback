import { and, eq, isNull, lte, sql } from "drizzle-orm";
import { NO_REPLY_WAIT_DAYS } from "@/lib/domain";
import type { AppContext } from "../context";
import type { Db } from "../db/client";
import { dates, requests, users } from "../db/schema";
import { noReplyReminderEmail } from "../email/templates";
import { enqueueJob } from "../jobs/queue";
import { addDaysToDay } from "../reports/periods";
import { isNoReply, noReplyOn } from "./offer";
import { isUuid, parseStoredOutcome } from "./summary";
import { dayIn, DEFAULT_TIME_ZONE, formatDayLabel } from "./today";

/**
 * The one no-reply reminder email per date (spec: Notifications > No-reply reminder). It goes out
 * once the day the link offer opens has come in the requester's time zone (7 days after the day they
 * asked), while the date is still waiting, has no link, belongs to an active requester and was never
 * reminded. A date logged, or whose day asked changed, on or after the day the offer opened gets
 * none: the requester saw the offer when they saved it. A missed daily run catches up the next day.
 *
 * The email names the date by the date of the date ("Nov 21"), never by its private label.
 */

/** A waiting date as the reminder rules read it. */
interface ReminderCandidate {
  outcome: string | null;
  askedOn: string | null;
  outcomeAt: Date | null;
  reminderSentAt: Date | null;
  hasLink: boolean;
  requesterStatus: string;
  timeZone: string;
}

/** Why a date gets no reminder right now (safe to log: a code, nothing about the date). */
type ReminderBlocker = "not_waiting" | "already_sent" | "has_link" | "inactive" | "not_due" | "offer_seen";

function reminderDedupeKey(dateId: string): string {
  return `reminder:${dateId}`;
}

/**
 * Daily: queues the reminder job (dedupe key `reminder:<dateId>`) for every date that is due. The
 * query narrows to a superset of the due dates without any time zone; the zone-exact rules then run
 * here, through Intl, the same way the link offer counts days. Returns how many jobs it queued.
 */
export async function queueNoReplyReminders(ctx: AppContext): Promise<number> {
  const now = ctx.clock.now();
  let queued = 0;
  for (const candidate of await findPossiblyDueDates(ctx.db, now)) {
    if (reminderBlocker(candidate, now) !== null) continue;
    const { created } = await enqueueJob(ctx, {
      kind: "send_no_reply_reminder",
      payload: { dateId: candidate.dateId },
      dedupeKey: reminderDedupeKey(candidate.dateId),
    });
    if (created) queued += 1;
  }
  ctx.logger.info("no_reply_reminders_queued", { count: queued });
  return queued;
}

/**
 * Job handler for `send_no_reply_reminder`. Every condition is checked again at send time (the
 * requester may have logged a reply, made the link or deleted the date since it was queued). The
 * date's row stays locked from the check until reminder_sent_at is set, so two runs of the job can't
 * both send; if sending fails, nothing is recorded and the job retries.
 */
export async function sendNoReplyReminder(ctx: AppContext, dateId: string): Promise<void> {
  if (!isUuid(dateId)) {
    ctx.logger.warn("no_reply_reminder_skipped", { reason: "bad_date_id" });
    return;
  }
  const result = await ctx.db.transaction(async (tx) => {
    const date = await lockReminderDate(tx, dateId);
    if (!date) return "date_gone" as const;
    const now = ctx.clock.now();
    const blocker = reminderBlocker(date, now);
    if (blocker !== null) return blocker;
    await ctx.email.send(
      noReplyReminderEmail({
        to: date.email,
        dateLabel: formatDayLabel(date.dateOfDate),
        dateUrl: `${ctx.config.appUrl}/dates/${date.dateId}`,
        appName: ctx.config.appName,
      }),
    );
    await tx.update(dates).set({ reminderSentAt: now }).where(eq(dates.id, date.dateId));
    return "sent" as const;
  });
  if (result === "sent") ctx.logger.info("no_reply_reminder_sent", { date_id: dateId });
  else ctx.logger.info("no_reply_reminder_skipped", { date_id: dateId, reason: result });
}

/**
 * Null when the date is due a reminder now, otherwise the first rule that holds it back. Shared by
 * the daily queueing and the send-time check, so both apply exactly the same rules.
 */
function reminderBlocker(date: ReminderCandidate, now: Date): ReminderBlocker | null {
  const outcome = parseStoredOutcome(date.outcome);
  if (outcome !== "waiting" || date.askedOn === null) return "not_waiting";
  if (date.reminderSentAt !== null) return "already_sent";
  if (date.hasLink) return "has_link";
  if (date.requesterStatus !== "active") return "inactive";
  if (!isNoReply({ outcome, askedOn: date.askedOn }, dayIn(now, date.timeZone))) return "not_due";
  if (!loggedBeforeOfferOpened(date.outcomeAt, date.askedOn, date.timeZone)) return "offer_seen";
  return null;
}

/**
 * outcome_at (when the outcome or the day asked was last set) falls before 00:00, in the requester's
 * zone, of the day the offer opened. Comparing calendar days is the same test, and stays right on a
 * day whose midnight a DST change skips. Without an outcome_at there's nothing to show the requester
 * hasn't seen the offer, so no reminder.
 */
function loggedBeforeOfferOpened(outcomeAt: Date | null, askedOn: string, timeZone: string): boolean {
  return outcomeAt !== null && dayIn(outcomeAt, timeZone) < noReplyOn(askedOn);
}

/**
 * Waiting, unreminded dates without a link, of active requesters, that could be due anywhere on
 * Earth: no zone's date runs more than a day ahead of UTC's (the furthest east is UTC+14), and no
 * zone's midnight comes later than 12:00 UTC (the furthest west is UTC-12), so the offer-opening
 * day's 00:00 is always before the following day's 00:00 UTC.
 */
async function findPossiblyDueDates(db: Db, now: Date): Promise<(ReminderCandidate & { dateId: string })[]> {
  const latestAskedOn = addDaysToDay(dayIn(now, DEFAULT_TIME_ZONE), 1 - NO_REPLY_WAIT_DAYS);
  const rows = await db
    .select({
      dateId: dates.id,
      outcome: dates.outcome,
      askedOn: dates.askedOn,
      outcomeAt: dates.outcomeAt,
      reminderSentAt: dates.reminderSentAt,
      requesterStatus: users.status,
      timeZone: users.timeZone,
    })
    .from(dates)
    .innerJoin(users, eq(users.id, dates.userId))
    .leftJoin(requests, eq(requests.dateId, dates.id))
    .where(
      and(
        eq(dates.outcome, "waiting"),
        isNull(dates.reminderSentAt),
        isNull(requests.id),
        eq(users.status, "active"),
        lte(dates.askedOn, latestAskedOn),
        sql`${dates.outcomeAt} < ((${dates.askedOn} + ${NO_REPLY_WAIT_DAYS + 1}::int)::timestamp at time zone 'UTC')`,
      ),
    );
  return rows.map((row) => ({ ...row, hasLink: false }));
}

/** The date with what the send-time check needs, its row locked until the transaction ends; null if it's gone. */
async function lockReminderDate(
  db: Db,
  dateId: string,
): Promise<(ReminderCandidate & { dateId: string; dateOfDate: string; email: string }) | null> {
  const [row] = await db
    .select({
      dateId: dates.id,
      dateOfDate: dates.dateOfDate,
      outcome: dates.outcome,
      askedOn: dates.askedOn,
      outcomeAt: dates.outcomeAt,
      reminderSentAt: dates.reminderSentAt,
      requesterStatus: users.status,
      timeZone: users.timeZone,
      email: users.email,
    })
    .from(dates)
    .innerJoin(users, eq(users.id, dates.userId))
    .where(eq(dates.id, dateId))
    .limit(1)
    .for("update", { of: dates });
  if (!row) return null;
  const [link] = await db.select({ id: requests.id }).from(requests).where(eq(requests.dateId, dateId)).limit(1);
  return { ...row, hasLink: link !== undefined };
}
