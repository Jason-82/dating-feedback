import type { AppContext } from "../context";
import { addDaysToDay, periodOf, releaseInstant, utcDay } from "../reports/periods";
import { enqueueJob, type JobKind, type JobPayload } from "./queue";

/**
 * Periodic work (spec: Architecture > Scheduled jobs): the once-a-minute sweep that ends abandoned
 * interviews, the daily maintenance job and the monthly report release.
 *
 * Scheduling is idempotent by dedupe key, derived only from the clock (UTC), so the worker loop, the
 * in-process loop and the cron endpoint can all call `scheduleDueWork` as often as they like, and
 * several of them at once, without ever creating a second job for the same minute, day or period.
 *
 * Each key names the latest slot that is due, not only the current one: before 15:00 UTC the daily
 * key is yesterday's, and before the 1st's release instant the monthly key is last month's. A slot
 * that already ran is a no-op (its job row keeps the key for 45 days), while a slot that was missed
 * because nothing was running at the time still gets its run once something starts again, so
 * transcripts and other content are never kept longer just because the scheduler was down.
 */

/** Daily maintenance runs once per UTC day, at or after this hour. */
export const DAILY_MAINTENANCE_UTC_HOUR = 15;

/**
 * A sweep runs every minute, so a failed one isn't worth retrying: the next minute's sweep is its
 * retry. A monthly release gets more attempts than the default so a transient outage on the 1st
 * still releases that day (backoff 30 s x 4^n: seven attempts span about 11 hours).
 */
const SWEEP_MAX_ATTEMPTS = 1;
const MONTHLY_MAX_ATTEMPTS = 7;

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface ScheduledJob {
  kind: JobKind;
  dedupeKey: string;
  payload: JobPayload;
  maxAttempts?: number;
}

/**
 * Enqueues whatever periodic work is due at `ctx.clock.now()`. Returns the kinds of the jobs it
 * created; work that was already scheduled is skipped silently.
 */
export async function scheduleDueWork(ctx: AppContext): Promise<JobKind[]> {
  const created: JobKind[] = [];
  for (const job of dueWork(ctx.clock.now())) {
    const result = await enqueueJob(ctx, job);
    if (result.created) created.push(job.kind);
  }
  return created;
}

/** The periodic jobs due at `now`, with their dedupe keys. Pure, so the timing rules are easy to test. */
export function dueWork(now: Date): ScheduledJob[] {
  const day = latestMaintenanceDay(now);
  const period = latestReleasedPeriod(now);
  return [
    { kind: "sweep_stale_interviews", dedupeKey: `sweep:${minuteOf(now)}`, payload: {}, maxAttempts: SWEEP_MAX_ATTEMPTS },
    { kind: "daily_maintenance", dedupeKey: `daily:${day}`, payload: { day } },
    { kind: "monthly_reports", dedupeKey: `reports:${period}`, payload: { period }, maxAttempts: MONTHLY_MAX_ATTEMPTS },
  ];
}

/** The latest UTC day whose maintenance time has come: today from 15:00 UTC, yesterday before then. */
export function latestMaintenanceDay(now: Date): string {
  const today = utcDay(now);
  return now.getUTCHours() >= DAILY_MAINTENANCE_UTC_HOUR ? today : addDaysToDay(today, -1);
}

/** The latest period whose release instant (15:00 UTC on the 1st) has passed: this month's, or last month's. */
export function latestReleasedPeriod(now: Date): string {
  const current = periodOf(now);
  if (now.getTime() >= releaseInstant(current).getTime()) return current;
  return periodOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)));
}

/** True for a real calendar day written "YYYY-MM-DD": the shape of a daily_maintenance payload. */
export function isUtcDay(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = DAY_PATTERN.exec(value);
  if (!match) return false;
  return utcDay(new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))) === value;
}

/** "2026-11-27T15:04": the UTC minute, the sweep's dedupe slot. */
function minuteOf(now: Date): string {
  return now.toISOString().slice(0, 16);
}
