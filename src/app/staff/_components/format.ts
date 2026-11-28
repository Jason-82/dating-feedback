import { ApiError } from "@/lib/api-client";

/**
 * Formatting for the staff console. Times are shown in UTC, labeled, so server- and client-rendered
 * text always agree and staff in different places read the same thing.
 */

const DATE_TIME = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
const DATE = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });

export function formatDateTime(iso: string): string {
  return `${DATE_TIME.format(new Date(iso))} UTC`;
}

export function formatDate(iso: string): string {
  return DATE.format(new Date(iso));
}

/** "1 link", "3 links". */
export function countOf(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A share as a percentage to one decimal place, or a dash when there's nothing to divide by yet. */
export function formatPercent(value: number | null): string {
  return value === null ? "–" : `${Math.round(value * 1000) / 10}%`;
}

export function formatNumber(value: number | null, digits = 1): string {
  return value === null ? "–" : String(Math.round(value * 10 ** digits) / 10 ** digits);
}

/** Whole hours a case has waited; the queue sends one decimal. */
export function formatWaited(hoursOpen: number): string {
  return hoursOpen < 1 ? "Open under an hour" : `Open ${countOf(Math.floor(hoursOpen), "hour")}`;
}

/** The first block of a row id, enough to tell rows apart on screen. */
export function shortId(id: string): string {
  return id.slice(0, 8);
}

/** The safe message the API sent, or a generic one. */
export function errorMessage(error: unknown): string {
  return error instanceof ApiError ? error.message : "Something went wrong. Please try again.";
}
