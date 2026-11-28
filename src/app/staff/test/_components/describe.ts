import type { TestJobsRun } from "@/lib/contracts";
import { countOf } from "../../_components/format";

/** Text for the test panel. Times elsewhere use the console's UTC formatting (formatDateTime). */

/** "3 days 4 hours ahead of real time", or "On real time". */
export function describeOffset(offsetMs: number): string {
  const totalMinutes = Math.floor(offsetMs / 60_000);
  if (totalMinutes < 1) return "On real time";
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  const parts = [days > 0 ? countOf(days, "day") : null, hours > 0 ? countOf(hours, "hour") : null, days === 0 && minutes > 0 ? countOf(minutes, "minute") : null];
  return `${parts.filter(Boolean).join(" ")} ahead of real time`;
}

/** What a run of due work did, every count included. */
export function describeRun(ran: TestJobsRun): string {
  if (ran.claimed === 0 && ran.scheduled === 0) return "Nothing was due.";
  return (
    `Ran ${countOf(ran.claimed, "job")}: ${ran.done} done, ${ran.retried} to retry, ${ran.failed} failed, ` +
    `${ran.deferred} waiting for the next hour (${countOf(ran.scheduled, "periodic job")} scheduled).`
  );
}

/** "2026-12-01T15:01" for a datetime-local input showing UTC. */
export function utcInputValue(iso: string): string {
  return iso.slice(0, 16);
}

/** The ISO instant of a datetime-local value read as UTC, or null if it isn't one. */
export function fromUtcInputValue(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const at = new Date(`${value}:00.000Z`);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}
