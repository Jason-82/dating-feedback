import { REPORT_RELEASE_UTC_HOUR } from "@/lib/domain";

/**
 * Report periods. A period is the release month, "YYYY-MM"; its release instant is 15:00 UTC on the
 * 1st of that month (spec: Pooling and release). The 7-day rule is measured against the release
 * instant, so a job that runs late releases exactly what it would have released on time.
 */
const PERIOD_PATTERN = /^(\d{4})-(\d{2})$/;

export function periodOf(at: Date): string {
  return `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function releaseInstant(period: string): Date {
  const match = PERIOD_PATTERN.exec(period);
  if (!match) throw new Error(`Invalid period "${period}"`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) throw new Error(`Invalid period "${period}"`);
  return new Date(Date.UTC(year, month - 1, 1, REPORT_RELEASE_UTC_HOUR));
}

/** The next release day (YYYY-MM-DD): this month's 1st if its release instant hasn't passed yet, else next month's. */
export function nextReleaseOn(at: Date): string {
  const thisMonth = releaseInstant(periodOf(at));
  const next = at.getTime() < thisMonth.getTime() ? thisMonth : new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
  return next.toISOString().slice(0, 10);
}

/** "December" for "2026-12". */
export function monthName(period: string): string {
  return releaseInstant(period).toLocaleString("en-US", { month: "long", timeZone: "UTC" });
}

/** UTC calendar day of an instant, YYYY-MM-DD. */
export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** Adds days to a YYYY-MM-DD calendar date. */
export function addDaysToDay(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
