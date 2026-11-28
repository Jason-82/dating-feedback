import type { AppContext } from "../context";
import { addMs, MINUTE_MS } from "../clock";
import { purgeShortLivedRows } from "../retention/maintenance";
import { DeferJobError, jobHandlers, PermanentJobError, type JobHandler } from "./handlers";
import { claimDueJobs, completeJob, deferJob, failJob, type JobKind, type JobRecord } from "./queue";
import { scheduleDueWork } from "./scheduler";

/**
 * Runs queued jobs (spec: "A queue plus scheduled workers"). Used by the worker process, the
 * in-process loop (worker.ts) and the cron endpoint (runCronTick).
 *
 * - Jobs are claimed one at a time, so each job's lock starts when it starts running. A batch
 *   claimed up front would sit locked behind its slow members, and another runner would take the
 *   rest as stale and run them a second time.
 * - Each job gets a time limit. JavaScript can't cancel a promise, so a job that times out may still
 *   finish in the background; handlers are idempotent, so its retry is harmless.
 * - A job that defers (DeferJobError) is queued again for the time it names, with its attempt given back.
 * - Failures record the error's class name only, never its message, which could echo content.
 * - Logs carry the job's kind, id, outcome and attempt count, nothing else.
 */

/** The longest a single job may run before it counts as failed and is retried. */
export const JOB_TIMEOUT_MS = 5 * MINUTE_MS;
/**
 * A running job's lock outlives its time limit, so no runner takes a job over while the runner that
 * holds it could still be working on it. Only a crashed runner's jobs are taken over.
 */
const LOCK_TIMEOUT_MS = JOB_TIMEOUT_MS + MINUTE_MS;

const DEFAULT_LIMIT = 20;

/**
 * Bounds for one cron tick, which must answer before the host stops it: the cron route's
 * maxDuration (60 s on Vercel). No job is claimed after `maxMs`, and every job must be over by
 * `deadlineMs`, its time limit cut to what is left, which leaves the rest for recording outcomes.
 */
export const CRON_TICK_LIMITS = { maxJobs: 100, maxMs: 25_000, deadlineMs: 50_000 } as const;

export type JobOutcome = "done" | "retried" | "failed" | "deferred";

export interface RunResult {
  claimed: number;
  done: number;
  retried: number;
  failed: number;
  /** Queued again for later without using up an attempt (DeferJobError). */
  deferred: number;
}

export interface RunDueJobsOptions {
  /** The most jobs to run in this call. */
  limit?: number;
  /** Handlers by kind; the production registry unless a caller (a test) passes its own. */
  handlers?: Partial<Record<JobKind, JobHandler>>;
  /** Per-job time limit, ms. */
  timeoutMs?: number;
  /** Checked before each claim; false stops the run early (shutdown, a time budget). */
  shouldContinue?: () => boolean;
  /**
   * When the run must be over (ctx.clock ms): each job's time limit is cut to what is left, and
   * nothing is claimed once it has passed.
   */
  deadlineAt?: number;
}

/** A job row whose kind no handler knows (a kind retired from the code while jobs were queued). */
export class UnknownJobKindError extends PermanentJobError {
  constructor() {
    super("No handler for this job kind.");
    this.name = "UnknownJobKindError";
  }
}

/** A job ran longer than its time limit. */
export class JobTimeoutError extends Error {
  constructor() {
    super("The job ran longer than its time limit.");
    this.name = "JobTimeoutError";
  }
}

/**
 * Claims and runs due jobs one by one until none is due, `limit` have run, `shouldContinue` says
 * stop, or the deadline has passed.
 */
export async function runDueJobs(ctx: AppContext, options: RunDueJobsOptions = {}): Promise<RunResult> {
  const { limit = DEFAULT_LIMIT, handlers = jobHandlers, timeoutMs = JOB_TIMEOUT_MS, shouldContinue, deadlineAt } = options;
  const result: RunResult = { claimed: 0, done: 0, retried: 0, failed: 0, deferred: 0 };
  const timeLeft = () => (deadlineAt === undefined ? timeoutMs : Math.min(timeoutMs, deadlineAt - ctx.clock.now().getTime()));
  while (result.claimed < limit && (shouldContinue?.() ?? true) && timeLeft() > 0) {
    const [job] = await claimDueJobs(ctx, { limit: 1, lockTimeoutMs: LOCK_TIMEOUT_MS });
    if (!job) break;
    result.claimed += 1;
    const outcome = await runJob(ctx, job, handlers[job.kind], Math.max(1, timeLeft()));
    result[outcome] += 1;
  }
  return result;
}

/**
 * One cron tick (POST /api/cron/tick, every minute on Vercel): delete expired short-lived rows,
 * schedule due periodic work, then run jobs until none is due, 100 have run, or 25 seconds have
 * passed, with every job over by 50 seconds (CRON_TICK_LIMITS). The clock is brought up to date
 * first, so a tick in the test environment works at the time the panel last set.
 */
export async function runCronTick(
  ctx: AppContext,
  options: Pick<RunDueJobsOptions, "handlers"> = {},
): Promise<RunResult & { scheduled: number }> {
  await ctx.clock.refresh?.();
  const startedAt = ctx.clock.now().getTime();
  const purged = await purgeShortLivedRows(ctx);
  const scheduled = await scheduleDueWork(ctx);
  const result = await runDueJobs(ctx, {
    limit: CRON_TICK_LIMITS.maxJobs,
    handlers: options.handlers,
    shouldContinue: () => ctx.clock.now().getTime() - startedAt < CRON_TICK_LIMITS.maxMs,
    deadlineAt: startedAt + CRON_TICK_LIMITS.deadlineMs,
  });
  ctx.logger.info("cron_tick_done", {
    scheduled: scheduled.length,
    ...result,
    rate_limit_buckets_purged: purged.rateLimitBuckets,
    grouping_signals_purged: purged.groupingSignals,
    llm_call_counters_purged: purged.llmCallCounters,
  });
  return { scheduled: scheduled.length, ...result };
}

// ---------------------------------------------------------------------------
// One job
// ---------------------------------------------------------------------------

async function runJob(ctx: AppContext, job: JobRecord, handler: JobHandler | undefined, timeoutMs: number): Promise<JobOutcome> {
  try {
    if (!handler) throw new UnknownJobKindError();
    await withTimeout(() => handler.run(ctx, job), timeoutMs);
  } catch (error) {
    if (error instanceof DeferJobError) return recordDeferral(ctx, job, error.runAt);
    return recordFailure(ctx, job, handler, error, timeoutMs);
  }
  // Outside the try: if recording success fails, the handler did succeed, so this must not count as
  // the job failing. The job stays locked and is retried after the lock times out (handlers are idempotent).
  await completeJob(ctx, job.id);
  return logOutcome(ctx, job, "done");
}

/**
 * Queues the job again for `runAt`, giving its attempt back. A time that isn't in the future becomes
 * a minute from now, so a job can't be claimed again straight away in the same run.
 */
async function recordDeferral(ctx: AppContext, job: JobRecord, runAt: Date): Promise<JobOutcome> {
  const now = ctx.clock.now();
  await deferJob(ctx, job, runAt.getTime() > now.getTime() ? runAt : addMs(now, MINUTE_MS));
  return logOutcome(ctx, job, "deferred");
}

/**
 * Retries with backoff, or fails the job for good after its last attempt (or at once for a permanent
 * failure). The final-failure hook runs only for a job whose payload was usable.
 */
async function recordFailure(
  ctx: AppContext,
  job: JobRecord,
  handler: JobHandler | undefined,
  error: unknown,
  timeoutMs: number,
): Promise<JobOutcome> {
  const permanent = error instanceof PermanentJobError;
  const status = await failJob(ctx, permanent ? { ...job, attempts: job.maxAttempts } : job, errorClassName(error));
  if (status === "retrying") return logOutcome(ctx, job, "retried");
  if (!permanent && handler?.onFinalFailure) await runFinalFailureHook(ctx, job, handler.onFinalFailure, timeoutMs);
  return logOutcome(ctx, job, "failed");
}

/** A hook that fails is logged and left; the job is already recorded as failed. */
async function runFinalFailureHook(
  ctx: AppContext,
  job: JobRecord,
  hook: NonNullable<JobHandler["onFinalFailure"]>,
  timeoutMs: number,
): Promise<void> {
  try {
    await withTimeout(() => hook(ctx, job), timeoutMs);
  } catch {
    ctx.logger.error("job_failure_hook_failed", { job_kind: job.kind, job_id: job.id, outcome: "hook_failed", attempts: job.attempts });
  }
}

/**
 * Runs `work` with a time limit. `work` is called inside the promise chain, so a handler that throws
 * before returning a promise is caught like any other failure.
 */
async function withTimeout(work: () => Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new JobTimeoutError()), timeoutMs);
  });
  try {
    await Promise.race([Promise.resolve().then(work), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The error's class name: the only thing about a failure that is stored or logged. */
function errorClassName(error: unknown): string {
  return error instanceof Error ? error.name : "NonErrorThrown";
}

function logOutcome(ctx: AppContext, job: JobRecord, outcome: JobOutcome): JobOutcome {
  const fields = { job_kind: job.kind, job_id: job.id, outcome, attempts: job.attempts };
  if (outcome === "done" || outcome === "deferred") ctx.logger.info("job_finished", fields);
  else if (outcome === "retried") ctx.logger.warn("job_finished", fields);
  else ctx.logger.error("job_finished", fields);
  return outcome;
}
