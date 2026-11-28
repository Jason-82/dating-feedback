import { eq } from "drizzle-orm";
import { MODERATION_ACTIONS, type ModerationAction } from "@/lib/domain";
import type { AppContext } from "../context";
import { sendNoReplyReminder } from "../dates/reminders";
import { users } from "../db/schema";
import { moderationNoticeEmail } from "../email/templates";
import { markExtractionFailed, runExtraction } from "../extraction/extract";
import { sweepStaleInterviews } from "../interview/service";
import { isPeriod } from "../reports/periods";
import { releaseMonthlyReports, sendReportReadyEmail } from "../reports/release";
import { purgeDueTranscripts, runDailyMaintenance } from "../retention/maintenance";
import type { JobKind, JobRecord } from "./queue";
import { isUtcDay } from "./scheduler";

/**
 * What each job kind does (spec: Architecture > Scheduled jobs). The runner (runner.ts) claims a
 * job, calls `run`, and completes or fails it; a handler only does the work.
 *
 * - Returning means done. A job whose subject row is gone (a deleted date, report, interview or
 *   account) returns quietly: there is nothing left to do, and retrying would never change that.
 * - Throwing an ordinary error retries the job with backoff; after its last attempt the runner calls
 *   `onFinalFailure`, so the subject can be left in a terminal state.
 * - Throwing a PermanentJobError (a malformed payload) fails the job at once: no retry could succeed.
 *
 * Payloads hold ids only (CLAUDE.md: Jobs). Every id is checked before it reaches a query, so a
 * malformed one is a recorded failure rather than a database error retried five times.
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
      await runExtraction(ctx, uuidField(job, "interviewId"));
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
    async run(ctx, job) {
      await sendModerationNotice(ctx, uuidField(job, "userId"), actionField(job));
    },
  },
};

/**
 * The notice names no date or link, and its timing is set by whoever enqueued it (warnings wait for
 * the next 1st), so it can't point at whoever filed a report. An account deleted since gets nothing.
 */
async function sendModerationNotice(ctx: AppContext, userId: string, action: ModerationAction): Promise<void> {
  const [user] = await ctx.db.select({ email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
  if (!user) {
    ctx.logger.info("moderation_notice_skipped", { reason: "account_gone" });
    return;
  }
  await ctx.email.send(moderationNoticeEmail({ to: user.email, action, appName: ctx.config.appName }));
}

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

function periodField(job: JobRecord): string {
  const value = job.payload.period;
  if (typeof value !== "string" || !isPeriod(value)) throw new InvalidJobPayloadError("period");
  return value;
}

function actionField(job: JobRecord): ModerationAction {
  const value = job.payload.action;
  if (typeof value !== "string" || !(MODERATION_ACTIONS as readonly string[]).includes(value)) {
    throw new InvalidJobPayloadError("action");
  }
  return value as ModerationAction;
}
