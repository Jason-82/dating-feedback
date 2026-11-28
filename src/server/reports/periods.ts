import { POOLING, REPORT_RELEASE_UTC_HOUR } from "@/lib/domain";
import { addDays } from "../clock";

/**
 * Report periods. A period is the release month, "YYYY-MM"; its release instant is 15:00 UTC on the
 * 1st of that month (spec: Pooling and release). The 7-day rule is measured against the release
 * instant, so a job that runs late releases exactly what it would have released on time.
 */
const PERIOD_PATTERN = /^(\d{4})-(\d{2})$/;

/** The `period` of the all-time view's content (ReportContent.period), which pools every released month. */
export const ALL_TIME_PERIOD = "all-time";

/** True for a well-formed "YYYY-MM" period with a real month. */
export function isPeriod(value: string): boolean {
  const match = PERIOD_PATTERN.exec(value);
  if (!match) return false;
  const month = Number(match[2]);
  return month >= 1 && month <= 12;
}

/**
 * The latest moment a response can have been completed, and a link made, to count toward the
 * period's report: 7 x 24 hours before the release instant (core rule 4). Measuring from the fixed
 * instant rather than from when the job runs keeps a late run from releasing anything younger.
 */
export function eligibilityCutoff(period: string): Date {
  return addDays(releaseInstant(period), -POOLING.minAgeDays);
}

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

/**
 * The next release instant: this month's if it hasn't passed yet, else next month's. An instant, not
 * a day: which calendar day it falls on depends on where the reader is (the 2nd in Tokyo).
 */
export function nextReleaseInstant(at: Date): Date {
  const thisMonth = releaseInstant(periodOf(at));
  if (at.getTime() < thisMonth.getTime()) return thisMonth;
  return releaseInstant(periodOf(new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1))));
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
