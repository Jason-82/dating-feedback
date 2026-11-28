import type { AppContext } from "../context";

/**
 * Calendar days for the date log. A requester's days (the 7-day no-reply wait, "not in the future",
 * the 12-month and 90-day windows) are counted in their own time zone, `users.time_zone`, an IANA
 * name saved from the browser. Otherwise "7 days after the day they asked" would turn over at the
 * server's midnight, hours before or after the requester's.
 *
 * A zone that Intl doesn't recognize, or a missing one, counts as UTC: a bad saved value must never
 * fail a request, and it must never fall back to the server's own zone either.
 */

export const DEFAULT_TIME_ZONE = "UTC";

/** A calendar day, "YYYY-MM-DD". */
export type CalendarDay = string;

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_ABBREVIATIONS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/**
 * Formatters are costly to build and the daily reminder run reads many requesters' zones, so they
 * are cached per zone name. The cap keeps a flood of distinct invalid names from growing it forever.
 */
const MAX_CACHED_ZONES = 512;
const dayFormatters = new Map<string, Intl.DateTimeFormat>();

/** The requester's today: the calendar day it is now in their time zone. */
export function today(ctx: Pick<AppContext, "clock">, user: { timeZone: string | null }): CalendarDay {
  return dayIn(ctx.clock.now(), user.timeZone);
}

/** The calendar day that the instant `at` falls on in `timeZone` (UTC when the zone is unknown). */
export function dayIn(at: Date, timeZone: string | null | undefined): CalendarDay {
  const parts = dayFormatter(timeZone).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year").padStart(4, "0")}-${part("month")}-${part("day")}`;
}

/** The zone days are actually counted in for this saved value: the value itself, or UTC if Intl rejects it. */
export function effectiveTimeZone(timeZone: string | null | undefined): string {
  return dayFormatter(timeZone).resolvedOptions().timeZone;
}

/** True for a real calendar day written "YYYY-MM-DD" (so "2026-02-30" is false). */
export function isCalendarDay(value: unknown): value is CalendarDay {
  if (typeof value !== "string") return false;
  const match = DAY_PATTERN.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/**
 * "Nov 21" for "2026-11-21": how emails name a date instead of its private label, which usually
 * holds the other person's name and would show on a lock screen.
 */
export function formatDayLabel(day: CalendarDay): string {
  const match = DAY_PATTERN.exec(day);
  const month = match ? MONTH_ABBREVIATIONS[Number(match[2]) - 1] : undefined;
  if (!match || !month) return day;
  return `${month} ${Number(match[3])}`;
}

function dayFormatter(timeZone: string | null | undefined): Intl.DateTimeFormat {
  const key = timeZone ?? "";
  const cached = dayFormatters.get(key);
  if (cached) return cached;
  const formatter = createDayFormatter(timeZone) ?? createDayFormatter(DEFAULT_TIME_ZONE)!;
  if (dayFormatters.size >= MAX_CACHED_ZONES) dayFormatters.clear();
  dayFormatters.set(key, formatter);
  return formatter;
}

/**
 * Null for an empty or unknown zone. An empty value must not reach Intl: `timeZone: undefined`
 * silently means the server's zone.
 */
function createDayFormatter(timeZone: string | null | undefined): Intl.DateTimeFormat | null {
  if (!timeZone) return null;
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      calendar: "gregory",
      numberingSystem: "latn",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  } catch {
    return null;
  }
}
