import { MINUTE_MS } from "../clock";

/** The longest a single job may run before it counts as failed and is retried (runner.ts). */
export const JOB_TIMEOUT_MS = 5 * MINUTE_MS;

/**
 * How long a running job's lock holds (queue.ts). It outlives the job's time limit, so no runner
 * takes a job over while the runner that holds it could still be working on it: only a crashed
 * runner's jobs are taken over. Real time, like the limits below.
 */
export const JOB_LOCK_TIMEOUT_MS = JOB_TIMEOUT_MS + MINUTE_MS;

/**
 * Bounds for one cron tick (runner.ts), which must answer before the host stops it: the cron route's
 * maxDuration (300 s on Vercel Pro). No job is claimed after `maxMs`, and every job must be over by
 * `deadlineMs`, its time limit cut to what is left, which leaves the rest for recording outcomes.
 * Both are real time (realNow in clock.ts). A job claimed at the last moment still gets 250 s, enough
 * for an extraction's two model attempts with room to spare, so a slow model reply finishes in its
 * tick rather than timing out every time.
 *
 * The test environment's run-now (staging/jobs.ts) keeps to the same limits: its routes have the
 * tick's maxDuration. In a module of its own so the run-now doesn't depend on the runner's.
 */
export const CRON_TICK_LIMITS = { maxJobs: 100, maxMs: 30_000, deadlineMs: 280_000 } as const;
