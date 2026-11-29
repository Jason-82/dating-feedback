import type { AppContext } from "../context";
import { addMs, MINUTE_MS, realNow } from "../clock";
import { purgeShortLivedRows } from "../retention/maintenance";
import { DeferJobError, jobHandlers, PermanentJobError, type JobHandler } from "./handlers";
import { CRON_TICK_LIMITS, JOB_LOCK_TIMEOUT_MS, JOB_TIMEOUT_MS } from "./limits";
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
 * - An outcome is recorded only while the job is still this runner's claim (queue.ts). A runner whose
 *   claim another runner took over, or whose row a test-environment reset deleted, records nothing,
 *   so it can't undo what the job's new owner recorded; it logs job_claim_lost instead.
 * - Time limits and deadlines are real time (realNow in clock.ts): the host stops a run on real time,
 *   whatever the test environment's clock says.
 * - Logs carry the job's kind, id, outcome and attempt count, nothing else.
 */

export { JOB_TIMEOUT_MS } from "./limits";

const DEFAULT_LIMIT = 20;

export type JobOutcome = "done" | "retried" | "failed" | "deferred";
/** "claim_lost": the job is no longer this runner's to record (see logClaimLost). */
type RunOutcome = JobOutcome | "claim_lost";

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
   * When the run must be over, in real time (realNow in clock.ts, ms): each job's time limit is cut
   * to what is left, and nothing is claimed once it has passed.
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
  const timeLeft = () => (deadlineAt === undefined ? timeoutMs : Math.min(timeoutMs, deadlineAt - realNow(ctx.clock).getTime()));
  while (result.claimed < limit && (shouldContinue?.() ?? true) && timeLeft() > 0) {
    const [job] = await claimDueJobs(ctx, { limit: 1, lockTimeoutMs: JOB_LOCK_TIMEOUT_MS });
    if (!job) break;
    result.claimed += 1;
    const outcome = await runJob(ctx, job, handlers[job.kind], Math.max(1, timeLeft()));
    // A lost claim counts as claimed only: the runner that holds the job now reports how it ended.
    if (outcome !== "claim_lost") result[outcome] += 1;
  }
  return result;
}

/**
 * One cron tick (POST /api/cron/tick, every minute on Vercel): delete expired short-lived rows,
 * schedule due periodic work, then run jobs until none is due, 100 have run, or 30 seconds have
 * passed, with every job over by 280 seconds (CRON_TICK_LIMITS), both in real time. The clock is
 * brought up to date first, so a tick in the test environment works at the time the panel last set.
 */
export async function runCronTick(
  ctx: AppContext,
  options: Pick<RunDueJobsOptions, "handlers"> = {},
): Promise<RunResult & { scheduled: number }> {
  await ctx.clock.refresh?.();
  const startedAt = realNow(ctx.clock).getTime();
  const purged = await purgeShortLivedRows(ctx);
  const scheduled = await scheduleDueWork(ctx);
  const result = await runDueJobs(ctx, {
    limit: CRON_TICK_LIMITS.maxJobs,
    handlers: options.handlers,
    shouldContinue: () => realNow(ctx.clock).getTime() - startedAt < CRON_TICK_LIMITS.maxMs,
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

async function runJob(ctx: AppContext, job: JobRecord, handler: JobHandler | undefined, timeoutMs: number): Promise<RunOutcome> {
  try {
    if (!handler) throw new UnknownJobKindError();
    await withTimeout(() => handler.run(ctx, job), timeoutMs);
  } catch (error) {
    if (error instanceof DeferJobError) return recordDeferral(ctx, job, error.runAt);
    return recordFailure(ctx, job, handler, error, timeoutMs);
  }
  // Outside the try: if recording success fails, the handler did succeed, so this must not count as
  // the job failing. The job stays locked and is retried after the lock times out (handlers are idempotent).
  if (!(await completeJob(ctx, job))) return logClaimLost(ctx, job);
  return logOutcome(ctx, job, "done");
}

/**
 * Queues the job again for `runAt`, giving its attempt back. A time that isn't in the future becomes
 * a minute from now, so a job can't be claimed again straight away in the same run.
 */
async function recordDeferral(ctx: AppContext, job: JobRecord, runAt: Date): Promise<RunOutcome> {
  const now = ctx.clock.now();
  const queueFor = runAt.getTime() > now.getTime() ? runAt : addMs(now, MINUTE_MS);
  if (!(await deferJob(ctx, job, queueFor))) return logClaimLost(ctx, job);
  return logOutcome(ctx, job, "deferred");
}

/**
 * Retries with backoff, or fails the job for good after its last attempt (or at once for a permanent
 * failure). The final-failure hook runs only for a job whose payload was usable, and never once the
 * claim is lost: the job may yet succeed for the runner that holds it now.
 */
async function recordFailure(
  ctx: AppContext,
  job: JobRecord,
  handler: JobHandler | undefined,
  error: unknown,
  timeoutMs: number,
): Promise<RunOutcome> {
  const permanent = error instanceof PermanentJobError;
  const status = await failJob(ctx, job, errorClassName(error), { final: permanent });
  if (status === "claim_lost") return logClaimLost(ctx, job);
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

/**
 * The job stopped being this runner's while it ran: another runner took it over as stale, or a
 * test-environment reset deleted it. Nothing was recorded; whoever holds it now reports how it ended.
 */
function logClaimLost(ctx: AppContext, job: JobRecord): "claim_lost" {
  ctx.logger.warn("job_claim_lost", { job_kind: job.kind, job_id: job.id, attempt: job.attempts });
  return "claim_lost";
}
