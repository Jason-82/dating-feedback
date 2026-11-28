import type { AppContext } from "../context";
import { runDueJobs, type RunDueJobsOptions, type RunResult } from "../jobs/runner";
import { scheduleDueWork } from "../jobs/scheduler";
import { purgeShortLivedRows } from "../retention/maintenance";
import { assertStaging } from "./environment";

/**
 * "Run background jobs now" in the test panel, and the run after every jump (staging/time-travel.ts):
 * what a cron tick does, schedule due periodic work and then run due jobs, repeated until nothing is
 * due, so links expire, reminders queue and reports release without waiting for the next minute.
 * Jobs that jobs enqueue (a report's "ready" email, say) run in the same call.
 *
 * Like a tick it must answer within the route's 60 seconds (maxDuration): no job is claimed after
 * `maxMs` and every job is over by `deadlineMs`, with the rest left for the next tick.
 */
export const RUN_NOW_LIMITS = { maxMs: 40_000, deadlineMs: 50_000 } as const;

/** Jobs per pass; the loop runs passes until one finds nothing to do. */
const PASS_LIMIT = 50;

export interface JobsRun extends RunResult {
  /** Periodic jobs scheduled (sweep, daily maintenance, monthly reports). */
  scheduled: number;
}

export async function runDueWorkNow(ctx: AppContext, options: Pick<RunDueJobsOptions, "handlers"> = {}): Promise<JobsRun> {
  assertStaging(ctx);
  const startedAt = ctx.clock.now().getTime();
  const elapsed = () => ctx.clock.now().getTime() - startedAt;
  const total: JobsRun = { scheduled: 0, claimed: 0, done: 0, retried: 0, failed: 0, deferred: 0 };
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
  return total;
}

function addTo(total: JobsRun, scheduled: number, result: RunResult): void {
  total.scheduled += scheduled;
  total.claimed += result.claimed;
  total.done += result.done;
  total.retried += result.retried;
  total.failed += result.failed;
  total.deferred += result.deferred;
}
