/**
 * Display formatting for the requester's pages. A calendar day ("YYYY-MM-DD") is shown as the day
 * it names, the same in every time zone; an instant (a link's expiry) is first turned into the
 * requester's own calendar day, in the zone their days are counted in.
 *
 * Client-safe (no server imports), so Server and Client Components format days the same way.
 */

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const PERIOD_PATTERN = /^(\d{4})-(\d{2})$/;

const SHORT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const SHORT_WITH_YEAR = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const MONTH_DAY = new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
const MONTH_DAY_YEAR = new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
const WEEKDAY = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
const MONTH = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" });
const MONTH_YEAR = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

function dayAsDate(day: string): Date | null {
  const match = DAY_PATTERN.exec(day);
  if (!match) return null;
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
}

function sameYear(day: string, today: string | undefined): boolean {
  return today === undefined || day.slice(0, 4) === today.slice(0, 4);
}

/** "Nov 21", or "Nov 21, 2025" when it isn't in the same year as `today`. */
export function formatDay(day: string, today?: string): string {
  const date = dayAsDate(day);
  if (!date) return day;
  return (sameYear(day, today) ? SHORT : SHORT_WITH_YEAR).format(date);
}

/** "December 1", or "December 1, 2027" when it isn't in the same year as `today`. */
export function formatMonthDay(day: string, today?: string): string {
  const date = dayAsDate(day);
  if (!date) return day;
  return (sameYear(day, today) ? MONTH_DAY : MONTH_DAY_YEAR).format(date);
}

/** "Thursday, December 3". */
export function formatWeekday(day: string): string {
  const date = dayAsDate(day);
  return date ? WEEKDAY.format(date) : day;
}

/** "December" for "2026-12", or "December 2025" when it isn't in the same year as `today`. */
export function formatPeriod(period: string, today?: string): string {
  const match = PERIOD_PATTERN.exec(period);
  if (!match) return period;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1));
  return (sameYear(period, today) ? MONTH : MONTH_YEAR).format(date);
}

/** The calendar day an instant falls on in `timeZone`; UTC when the zone isn't one Intl knows. */
export function dayOfInstant(iso: string, timeZone: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso.slice(0, 10);
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  } catch {
    formatter = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", year: "numeric", month: "2-digit", day: "2-digit" });
  }
  const parts = formatter.formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** 0.375 -> "38%". */
export function formatPercent(rate: number): string {
  return `${Math.round(rate * 100)}%`;
}

/** "1 response", "4 responses". */
export function countOf(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}
