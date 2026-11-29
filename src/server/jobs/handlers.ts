import type { AppContext } from "../context";
import { sendStaffSignInLink } from "../auth/magic-link";
import { isStaging } from "../config";
import { sendNoReplyReminder } from "../dates/reminders";
import { ExtractionDeferredError, markExtractionFailed, runExtraction } from "../extraction/extract";
import { sweepStaleInterviews } from "../interview/service";
import { InvalidNoticePayloadError, sendModerationNotice } from "../moderation/actions";
import { isPeriod } from "../reports/periods";
import { releaseMonthlyReports, sendReportReadyEmail } from "../reports/release";
import { purgeDueTranscripts, runDailyMaintenance } from "../retention/maintenance";
import type { JobKind, JobRecord, TestExtractionTarget } from "./queue";
import { isUtcDay } from "./scheduler";

/**
 * What each job kind does (spec: Architecture > Scheduled jobs). The runner (runner.ts) claims a
 * job, calls `run`, and completes or fails it; a handler only does the work.
 *
 * - Returning means done. A job whose subject row is gone (a deleted date, report, interview or
 *   account, or a removed staff member) returns quietly: there is nothing left to do, and retrying
 *   would never change that.
 * - Throwing an ordinary error retries the job with backoff; after its last attempt the runner calls
 *   `onFinalFailure`, so the subject can be left in a terminal state.
 * - Throwing a PermanentJobError (a malformed payload) fails the job at once: no retry could succeed.
 * - Throwing a DeferJobError queues the job again for a later time and gives back its attempt: the
 *   work can't run yet, but nothing failed (extraction while the hourly model-call ceiling is reached,
 *   or while the model provider refuses the app's setup).
 * - The test environment's job (run_test_extraction) loads its code only there, by dynamic import;
 *   anywhere else a stray row fails at once, with no retry and nothing loaded.
 *
 * Payloads hold ids only (CLAUDE.md: Jobs). Every id is checked before it reaches a query (here, or
 * by the moderation module's own payload schema), so a malformed one is a recorded failure rather
 * than a database error retried five times.
 */
export interface JobHandler {
  run(ctx: AppContext, job: JobRecord): Promise<void>;
  /** Called once, after the job's last attempt failed. */
  onFinalFailure?(ctx: AppContext, job: JobRecord): Promise<void>;
}

export type JobHandlers = Record<JobKind, JobHandler>;

/** A failure that no retry can fix. The runner records it as failed at once and runs no final-failure hook. */
export class PermanentJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentJobError";
  }
}

/** The job can't run until `runAt`. The runner queues it again for then, without using up an attempt. */
export class DeferJobError extends Error {
  readonly runAt: Date;

  constructor(runAt: Date) {
    super("The job was deferred.");
    this.name = "DeferJobError";
    this.runAt = runAt;
  }
}

/** A payload field is missing or malformed. Names the field (a fixed key), never its value. */
export class InvalidJobPayloadError extends PermanentJobError {
  readonly field: string;

  constructor(field: string) {
    super("The job's payload is invalid.");
    this.name = "InvalidJobPayloadError";
    this.field = field;
  }
}

export const jobHandlers: JobHandlers = {
  extract_interview: {
    async run(ctx, job) {
      const interviewId = uuidField(job, "interviewId");
      try {
        await runExtraction(ctx, interviewId);
      } catch (error) {
        // Over the hourly model-call ceiling, or with the provider refusing the setup: wait for the next
        // hour, which isn't a failed attempt.
        if (error instanceof ExtractionDeferredError) throw new DeferJobError(error.retryAt);
        throw error;
      }
    },
    // The interview adds no theme items, its response can complete through its quick part, and its
    // transcript gets its normal purge time.
    async onFinalFailure(ctx, job) {
      await markExtractionFailed(ctx, uuidField(job, "interviewId"));
    },
  },
  send_no_reply_reminder: {
    async run(ctx, job) {
      await sendNoReplyReminder(ctx, uuidField(job, "dateId"));
    },
  },
  send_report_ready: {
    async run(ctx, job) {
      await sendReportReadyEmail(ctx, uuidField(job, "reportId"));
    },
  },
  sweep_stale_interviews: {
    // Transcripts whose 14 days are up go here as well, within a minute of the deadline rather than
    // at the next daily run (CLAUDE.md invariant 6); the daily run keeps the wider safety net.
    async run(ctx) {
      await purgeDueTranscripts(ctx);
      await sweepStaleInterviews(ctx);
    },
  },
  daily_maintenance: {
    async run(ctx, job) {
      await runDailyMaintenance(ctx, dayField(job));
    },
  },
  monthly_reports: {
    async run(ctx, job) {
      await releaseMonthlyReports(ctx, periodField(job));
    },
  },
  send_moderation_notice: {
    // The moderation module's handler reads the account when the job runs, so a notice its status no
    // longer matches (a warning queued for the 1st to an account banned since) is skipped.
    async run(ctx, job) {
      try {
        await sendModerationNotice(ctx, job.payload);
      } catch (error) {
        if (error instanceof InvalidNoticePayloadError) throw new InvalidJobPayloadError(error.field);
        throw error;
      }
    },
  },
  send_staff_sign_in_link: {
    async run(ctx, job) {
      await sendStaffSignInLink(ctx, uuidField(job, "staffUserId"));
    },
  },
  run_test_extraction: {
    // The run engine reports a deferral as its outcome rather than as an error class of its own, so
    // nothing here depends on code that only the test environment loads.
    async run(ctx, job) {
      if (!isStaging(ctx.config)) throw new PermanentJobError("Test environment only.");
      const target = testTargetOf(job);
      const { runTestExtractionJob } = await import("../staging/ai/runs");
      const outcome = await runTestExtractionJob(ctx, target);
      if (outcome.kind === "deferred") throw new DeferJobError(outcome.retryAt);
    },
    // Re-runs and test cases still waiting are marked as failed, so the panel stops showing them as running.
    async onFinalFailure(ctx, job) {
      if (!isStaging(ctx.config)) return;
      const { failTestExtractionJob } = await import("../staging/ai/runs");
      await failTestExtractionJob(ctx, testTargetOf(job));
    },
  },
};

// ---------------------------------------------------------------------------
// Payload fields
// ---------------------------------------------------------------------------

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuidField(job: JobRecord, field: string): string {
  const value = job.payload[field];
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) throw new InvalidJobPayloadError(field);
  return value;
}

function dayField(job: JobRecord): string {
  const value = job.payload.day;
  if (!isUtcDay(value)) throw new InvalidJobPayloadError("day");
  return value;
}

function testTargetOf(job: JobRecord): TestExtractionTarget {
  const id = uuidField(job, "id");
  switch (job.payload.target) {
    case "experiments":
      return { target: "experiments", id };
    case "case_batch": {
      const batch = job.payload.batch;
      if (typeof batch !== "number" || !Number.isInteger(batch) || batch < 0) throw new InvalidJobPayloadError("batch");
      return { target: "case_batch", id, batch };
    }
    default:
      throw new InvalidJobPayloadError("target");
  }
}

function periodField(job: JobRecord): string {
  const value = job.payload.period;
  if (typeof value !== "string" || !isPeriod(value)) throw new InvalidJobPayloadError("period");
  return value;
}
