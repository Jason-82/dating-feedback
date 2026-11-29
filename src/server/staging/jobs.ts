import { and, eq, inArray, sql } from "drizzle-orm";
import { realNow } from "../clock";
import type { AppContext } from "../context";
import { jobs, reports } from "../db/schema";
import { CRON_TICK_LIMITS } from "../jobs/limits";
import { runDueJobs, type RunDueJobsOptions, type RunResult } from "../jobs/runner";
import { scheduleDueWork } from "../jobs/scheduler";
import { isPeriod } from "../reports/periods";
import { buildReportContent, listRequestersWithEligibleResponses, loadEligiblePoolResponses } from "../reports/pooling";
import { purgeShortLivedRows } from "../retention/maintenance";
import { assertStaging } from "./environment";

/**
 * "Run background jobs now" in the test panel, and the run after every jump (staging/time-travel.ts):
 * what a cron tick does, schedule due periodic work and then run due jobs, repeated until nothing is
 * due, so links expire, reminders queue and reports release without waiting for the next minute.
 * Jobs that jobs enqueue (a report's "ready" email, say) run in the same call.
 *
 * Its routes have a tick's maxDuration, so it keeps to a tick's time limits, measured on real time
 * like a tick's: no job is claimed after `maxMs` and every job is over by `deadlineMs`, with the rest
 * left for the next tick. A slow extraction then finishes here just as it would in a tick.
 */
export const RUN_NOW_LIMITS = { maxMs: CRON_TICK_LIMITS.maxMs, deadlineMs: CRON_TICK_LIMITS.deadlineMs } as const;

/** Jobs per pass; the loop runs passes until one finds nothing to do. */
const PASS_LIMIT = 50;

interface JobCounts extends RunResult {
  /** Periodic jobs scheduled (sweep, daily maintenance, monthly reports). */
  scheduled: number;
}

export interface JobsRun extends JobCounts {
  /** What each monthly release that ran in this call did, so the panel can say whether a report came out. */
  releases: ReleaseSummary[];
  /** Interviews whose themes are still to be extracted: their answers count toward a report only after. */
  extractionsPending: number;
}

/**
 * One month's release, in counts across every requester (as the staff metrics count): reports
 * released, and requesters whose eligible answers carry over to next month, either too few to report
 * (fewer than 3 people from 3 different links) or held because every link that could feed the
 * report was answered.
 */
export interface ReleaseSummary {
  period: string;
  released: number;
  tooFew: number;
  held: number;
}

export async function runDueWorkNow(ctx: AppContext, options: Pick<RunDueJobsOptions, "handlers"> = {}): Promise<JobsRun> {
  assertStaging(ctx);
  // Real time: a jump or a reset on another instance moves the test clock, never the host's limit.
  const startedAt = realNow(ctx.clock).getTime();
  const elapsed = () => realNow(ctx.clock).getTime() - startedAt;
  const total: JobCounts = { scheduled: 0, claimed: 0, done: 0, retried: 0, failed: 0, deferred: 0 };
  const releasesDoneBefore = new Set((await doneReleaseJobs(ctx)).map((job) => job.id));
  await purgeShortLivedRows(ctx);
  while (elapsed() < RUN_NOW_LIMITS.maxMs) {
    const scheduled = await scheduleDueWork(ctx);
    const result = await runDueJobs(ctx, {
      limit: PASS_LIMIT,
      handlers: options.handlers,
      shouldContinue: () => elapsed() < RUN_NOW_LIMITS.maxMs,
      deadlineAt: startedAt + RUN_NOW_LIMITS.deadlineMs,
    });
    addTo(total, scheduled.length, result);
    // A retried or deferred job is due later, never at once, so a pass that ran nothing new is the end.
    if (scheduled.length === 0 && result.claimed === 0) break;
  }
  ctx.logger.info("test_jobs_run", { ...total });
  const releasedNow = (await doneReleaseJobs(ctx)).filter((job) => !releasesDoneBefore.has(job.id));
  return { ...total, releases: await summarizeReleases(ctx, releasedNow), extractionsPending: await countPendingExtractions(ctx) };
}

/** Every monthly release job that is done (one a month, so a short list): those new since the start of a call ran in it. */
async function doneReleaseJobs(ctx: AppContext): Promise<{ id: string; payload: unknown }[]> {
  return ctx.db
    .select({ id: jobs.id, payload: jobs.payload })
    .from(jobs)
    .where(and(eq(jobs.kind, "monthly_reports"), eq(jobs.status, "done")));
}

/** The months those release jobs were for, each summed up from what its release left behind. */
async function summarizeReleases(ctx: AppContext, finished: { payload: unknown }[]): Promise<ReleaseSummary[]> {
  const periods = new Set<string>();
  for (const { payload } of finished) {
    const period = (payload as Record<string, unknown>).period;
    if (typeof period === "string" && isPeriod(period)) periods.add(period);
  }
  const summaries: ReleaseSummary[] = [];
  for (const period of [...periods].sort()) summaries.push(await summarizeRelease(ctx, period));
  return summaries;
}

/**
 * After a release, the requesters it passed over are the ones still holding answers eligible for the
 * month: the release attaches every answer it reports. Their pool tells why: too few to report, or
 * enough but held back (the "everyone answered" rule, which is all that's left once a pool passes).
 */
async function summarizeRelease(ctx: AppContext, period: string): Promise<ReleaseSummary> {
  const [row] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(reports).where(eq(reports.period, period));
  const summary: ReleaseSummary = { period, released: row?.n ?? 0, tooFew: 0, held: 0 };
  for (const userId of await listRequestersWithEligibleResponses(ctx, period)) {
    const pool = await loadEligiblePoolResponses(ctx, userId, period);
    if (buildReportContent({ period, responses: pool }) === null) summary.tooFew += 1;
    else summary.held += 1;
  }
  return summary;
}

async function countPendingExtractions(ctx: AppContext): Promise<number> {
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(jobs)
    .where(and(eq(jobs.kind, "extract_interview"), inArray(jobs.status, ["queued", "running"])));
  return row?.n ?? 0;
}

function addTo(total: JobCounts, scheduled: number, result: RunResult): void {
  total.scheduled += scheduled;
  total.claimed += result.claimed;
  total.done += result.done;
  total.retried += result.retried;
  total.failed += result.failed;
  total.deferred += result.deferred;
}
