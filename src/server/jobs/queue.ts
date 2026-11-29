import { randomUUID } from "node:crypto";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { realNow, type Clock } from "../clock";
import { rowsOf, type Db } from "../db/client";
import { jobs } from "../db/schema";
import { JOB_LOCK_TIMEOUT_MS } from "./limits";

/**
 * A small Postgres-backed job queue (spec: "A queue plus scheduled workers"; Postgres is the only
 * data store). Jobs are claimed with FOR UPDATE SKIP LOCKED, so several workers can run safely.
 *
 * Payloads hold ids only, never content. `dedupeKey` makes enqueueing idempotent: a second enqueue
 * with the same key is a no-op for as long as the first job row exists.
 */
export const JOB_KINDS = [
  /** Turn a finished interview's transcript into theme items. Payload: { interviewId }. */
  "extract_interview",
  /** The one no-reply reminder email for a date. Payload: { dateId }. */
  "send_no_reply_reminder",
  /** "Your report is ready" email. Payload: { reportId }. */
  "send_report_ready",
  /** End interviews past the 10-minute cap that the responder abandoned. Payload: {}. */
  "sweep_stale_interviews",
  /** Daily: queue no-reply reminders, expire links, purge transcripts/paraphrases/safety content and shadow responses, clean auth rows. Payload: { day }. */
  "daily_maintenance",
  /** Monthly: build and release reports for the period. Payload: { period }. */
  "monthly_reports",
  /**
   * A moderation notice to a requester. Warnings are scheduled for the next 1st rather than sent right
   * after a review, so their timing can't point at whoever filed a report. Payload: { userId, action }.
   */
  "send_moderation_notice",
  /**
   * A console sign-in link for a staff member, issued and emailed here rather than in the request, so
   * the request never waits on the email provider, whose round trip would show which addresses are
   * staff. Payload: { staffUserId }.
   */
  "send_staff_sign_in_link",
  /**
   * Test environment only: re-runs of an answer, or one batch of a test-case run. Payload:
   * { target: experiments | case_batch, id, batch? }.
   */
  "run_test_extraction",
] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export type JobPayload = Record<string, string | number | boolean | null>;

/**
 * What a run_test_extraction job runs: one request's batch of re-runs (`id` is the batch's id), or
 * one batch of a test-case run (`id` is the run's). Ids only, as every payload.
 */
export type TestExtractionTarget = { target: "experiments"; id: string } | { target: "case_batch"; id: string; batch: number };

export interface JobRecord {
  id: string;
  kind: JobKind;
  payload: JobPayload;
  runAt: Date;
  attempts: number;
  maxAttempts: number;
  dedupeKey: string | null;
}

interface QueueDeps {
  db: Db;
  clock: Clock;
}

export async function enqueueJob(
  deps: QueueDeps,
  input: { kind: JobKind; payload?: JobPayload; runAt?: Date; dedupeKey?: string; maxAttempts?: number },
): Promise<{ id: string; created: boolean }> {
  const now = deps.clock.now();
  const id = randomUUID();
  const inserted = await deps.db
    .insert(jobs)
    .values({
      id,
      kind: input.kind,
      payload: input.payload ?? {},
      runAt: input.runAt ?? now,
      status: "queued",
      attempts: 0,
      maxAttempts: input.maxAttempts ?? 5,
      dedupeKey: input.dedupeKey ?? null,
      createdAt: now,
    })
    .onConflictDoNothing({ target: jobs.dedupeKey })
    .returning({ id: jobs.id });
  if (inserted.length > 0) return { id, created: true };
  const existing = await deps.db
    .select({ id: jobs.id })
    .from(jobs)
    .where(eq(jobs.dedupeKey, input.dedupeKey ?? ""))
    .limit(1);
  return { id: existing[0]?.id ?? id, created: false };
}

/**
 * Claims up to `limit` due jobs. A job stuck in "running" longer than `lockTimeoutMs` (a crashed
 * worker; JOB_LOCK_TIMEOUT_MS unless the caller says otherwise) is claimed again. Each claim
 * increments `attempts`, which tells one claim from the next (see stillClaimed).
 *
 * A job is due by the app's clock, but its lock is taken and judged on real time (realNow), so in the
 * test environment a jump never makes a job another runner is working on look like a crashed one's.
 * A lock more than `lockTimeoutMs` in the future is taken over too: no runner writes one now, but
 * locks followed the test environment's clock before they moved to real time, so a runner that
 * crashed back then left its job locked in test time, which could be weeks ahead.
 */
export async function claimDueJobs(
  deps: QueueDeps,
  options: { limit: number; lockTimeoutMs?: number },
): Promise<JobRecord[]> {
  const now = deps.clock.now();
  const lockedAt = realNow(deps.clock);
  const lockTimeoutMs = options.lockTimeoutMs ?? JOB_LOCK_TIMEOUT_MS;
  const staleBefore = new Date(lockedAt.getTime() - lockTimeoutMs);
  const impossibleAfter = new Date(lockedAt.getTime() + lockTimeoutMs);
  const result = await deps.db.execute(sql`
    update ${jobs}
    set status = 'running', locked_at = ${lockedAt}, attempts = ${jobs.attempts} + 1
    where ${jobs.id} in (
      select ${jobs.id} from ${jobs}
      where (${jobs.status} = 'queued' and ${jobs.runAt} <= ${now})
         or (${jobs.status} = 'running' and (${jobs.lockedAt} < ${staleBefore} or ${jobs.lockedAt} > ${impossibleAfter}))
      order by ${jobs.runAt}
      limit ${options.limit}
      for update skip locked
    )
    returning ${jobs.id} as id, ${jobs.kind} as kind, ${jobs.payload} as payload, ${jobs.runAt} as run_at,
      ${jobs.attempts} as attempts, ${jobs.maxAttempts} as max_attempts, ${jobs.dedupeKey} as dedupe_key
  `);
  return rowsOf<{
    id: string;
    kind: JobKind;
    payload: JobPayload;
    run_at: Date | string;
    attempts: number;
    max_attempts: number;
    dedupe_key: string | null;
  }>(result).map((row) => ({
    id: row.id,
    kind: row.kind,
    payload: row.payload ?? {},
    runAt: new Date(row.run_at),
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    dedupeKey: row.dedupe_key,
  }));
}

/**
 * The job's row while it is still this claim's: running, on the attempt the claim counted. Another
 * runner's takeover counts a new attempt and a test-environment reset deletes the row, so a runner
 * that lost its claim matches nothing and can't overwrite what the job's new owner records.
 */
function stillClaimed(job: JobRecord): SQL | undefined {
  return and(eq(jobs.id, job.id), eq(jobs.status, "running"), eq(jobs.attempts, job.attempts));
}

/** Marks the job done. False if the claim was lost: nothing was written. */
export async function completeJob(deps: QueueDeps, job: JobRecord): Promise<boolean> {
  const updated = await deps.db
    .update(jobs)
    .set({ status: "done", finishedAt: deps.clock.now(), lockedAt: null, lastError: null })
    .where(stillClaimed(job))
    .returning({ id: jobs.id });
  return updated.length > 0;
}

/**
 * Queues a running job again for `runAt` and gives back the attempt its claim counted: a deferral
 * (the work can't run yet) isn't a failure, so it must never bring the job closer to failing for good.
 * False if the claim was lost: nothing was written.
 */
export async function deferJob(deps: QueueDeps, job: JobRecord, runAt: Date): Promise<boolean> {
  const updated = await deps.db
    .update(jobs)
    .set({ status: "queued", runAt, lockedAt: null, attempts: sql`greatest(${jobs.attempts} - 1, 0)` })
    .where(stillClaimed(job))
    .returning({ id: jobs.id });
  return updated.length > 0;
}

/**
 * Records a failure: retries with exponential backoff (30 s, 2 min, 8 min, ...) until maxAttempts,
 * or fails the job for good at once when `final` says no retry could succeed. "claim_lost" if the
 * claim was lost: nothing was written, so a job another runner finished is never queued again.
 */
export async function failJob(
  deps: QueueDeps,
  job: JobRecord,
  errorCode: string,
  options: { final?: boolean } = {},
): Promise<"retrying" | "failed" | "claim_lost"> {
  const now = deps.clock.now();
  const safeCode = errorCode.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 80) || "Error";
  const final = options.final === true || job.attempts >= job.maxAttempts;
  const delayMs = 30_000 * 4 ** Math.max(0, job.attempts - 1);
  const updated = await deps.db
    .update(jobs)
    .set(
      final
        ? { status: "failed", finishedAt: now, lockedAt: null, lastError: safeCode }
        : { status: "queued", runAt: new Date(now.getTime() + delayMs), lockedAt: null, lastError: safeCode },
    )
    .where(stillClaimed(job))
    .returning({ id: jobs.id });
  if (updated.length === 0) return "claim_lost";
  return final ? "failed" : "retrying";
}
