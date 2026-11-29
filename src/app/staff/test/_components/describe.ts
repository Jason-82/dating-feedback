import type { TestJobsRun, TestReleaseSummary } from "@/lib/contracts";
import { POOLING } from "@/lib/domain";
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

/**
 * What a run of due work did, one line each: the jobs (every count included), each monthly release
 * that ran, and interviews still waiting for their themes, since those answers don't count yet.
 */
export function describeRun(ran: TestJobsRun): string[] {
  const lines = [describeJobs(ran), ...ran.releases.map(describeRelease)];
  const pending = ran.extractionsPending;
  if (pending > 0) {
    lines.push(
      `Theme extraction is still to finish for ${countOf(pending, "interview")}: ${pending === 1 ? "its" : "their"} answers count ` +
        "toward a report only once it has finished, or failed for good.",
    );
  }
  return lines;
}

function describeJobs(ran: TestJobsRun): string {
  if (ran.claimed === 0 && ran.scheduled === 0) return "Nothing was due.";
  // A job whose claim this run lost (another run took it over, or a reset deleted it) has no outcome here.
  const elsewhere = ran.claimed - ran.done - ran.retried - ran.failed - ran.deferred;
  return (
    `Ran ${countOf(ran.claimed, "job")}: ${ran.done} done, ${ran.retried} to retry, ${ran.failed} failed, ` +
    `${ran.deferred} waiting for the next hour${elsewhere > 0 ? `, ${elsewhere} taken over by another run or a reset` : ""} ` +
    `(${countOf(ran.scheduled, "periodic job")} scheduled).`
  );
}

/** One monthly release, in counts across every pretend requester. */
function describeRelease(release: TestReleaseSummary): string {
  const month = monthName(release.period);
  const next = monthName(release.period, 1);
  const parts = [`${month} report release: ${release.released === 0 ? "none" : release.released} released.`];
  if (release.tooFew > 0) {
    parts.push(
      `${countOf(release.tooFew, "requester")} had too few answers for one, so theirs carry over to ${next}: a report needs ` +
        `${POOLING.minResponsesPerReport} people answering ${POOLING.minRequestsPerReport} different links.`,
    );
  }
  if (release.held > 0) {
    parts.push(
      `${countOf(release.held, "requester")} had enough, but every link that could feed the report was answered, ` +
        `so it waits for ${next}. Leave one link unanswered.`,
    );
  }
  if (release.released === 0 && release.tooFew === 0 && release.held === 0) {
    parts.push(`No answers were ready: an answer counts once it was finished at least ${POOLING.minAgeDays} days before the release.`);
  }
  return parts.join(" ");
}

/** "January" for "2027-01"; `ahead` months later for the month an answer carries over to. */
function monthName(period: string, ahead = 0): string {
  const [year, month] = period.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1 + ahead, 1)).toLocaleString("en-US", { month: "long", timeZone: "UTC" });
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
