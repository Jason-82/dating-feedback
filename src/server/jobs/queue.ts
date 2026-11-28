import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { Clock } from "../clock";
import { rowsOf, type Db } from "../db/client";
import { jobs } from "../db/schema";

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
] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export type JobPayload = Record<string, string | number | boolean | null>;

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
 * worker) is claimed again. Each claim increments `attempts`.
 */
export async function claimDueJobs(
  deps: QueueDeps,
  options: { limit: number; lockTimeoutMs?: number },
): Promise<JobRecord[]> {
  const now = deps.clock.now();
  const staleBefore = new Date(now.getTime() - (options.lockTimeoutMs ?? 5 * 60_000));
  const result = await deps.db.execute(sql`
    update ${jobs}
    set status = 'running', locked_at = ${now}, attempts = ${jobs.attempts} + 1
    where ${jobs.id} in (
      select ${jobs.id} from ${jobs}
      where (${jobs.status} = 'queued' and ${jobs.runAt} <= ${now})
         or (${jobs.status} = 'running' and ${jobs.lockedAt} < ${staleBefore})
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

export async function completeJob(deps: QueueDeps, jobId: string): Promise<void> {
  await deps.db
    .update(jobs)
    .set({ status: "done", finishedAt: deps.clock.now(), lockedAt: null, lastError: null })
    .where(and(eq(jobs.id, jobId), eq(jobs.status, "running")));
}

/**
 * Queues a running job again for `runAt` and gives back the attempt its claim counted: a deferral
 * (the work can't run yet) isn't a failure, so it must never bring the job closer to failing for good.
 */
export async function deferJob(deps: QueueDeps, job: JobRecord, runAt: Date): Promise<void> {
  await deps.db
    .update(jobs)
    .set({ status: "queued", runAt, lockedAt: null, attempts: sql`greatest(${jobs.attempts} - 1, 0)` })
    .where(and(eq(jobs.id, job.id), eq(jobs.status, "running")));
}

/** Records a failure: retries with exponential backoff (30 s, 2 min, 8 min, ...) until maxAttempts. */
export async function failJob(deps: QueueDeps, job: JobRecord, errorCode: string): Promise<"retrying" | "failed"> {
  const now = deps.clock.now();
  const safeCode = errorCode.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 80) || "Error";
  if (job.attempts >= job.maxAttempts) {
    await deps.db
      .update(jobs)
      .set({ status: "failed", finishedAt: now, lockedAt: null, lastError: safeCode })
      .where(eq(jobs.id, job.id));
    return "failed";
  }
  const delayMs = 30_000 * 4 ** Math.max(0, job.attempts - 1);
  await deps.db
    .update(jobs)
    .set({ status: "queued", runAt: new Date(now.getTime() + delayMs), lockedAt: null, lastError: safeCode })
    .where(eq(jobs.id, job.id));
  return "retrying";
}
