import { and, eq, inArray, isNotNull, isNull, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { RETENTION } from "@/lib/domain";
import type { AppContext } from "../context";
import { addDays } from "../clock";
import { isStaging } from "../config";
import { queueNoReplyReminders } from "../dates/reminders";
import { authMagicLinks, authSessions, interviews, jobs, requests, responses, safetyReports, themeItems } from "../db/schema";
import { callHourOf, purgeCallCountersBefore } from "../llm/ceiling";
import { errorFields } from "../logger";
import { purgeExpiredRateLimits } from "../ratelimit";
import { purgeExpiredGroupingSignals } from "../responder/grouping";
import { recordQuietly } from "../test-recorder";
import { emptyTestTablesOutsideTestEnvironment } from "./test-tables";

/**
 * Daily maintenance (spec: Data model and retention > Retention; Architecture > Scheduled jobs):
 * queue no-reply reminders, expire links, and delete what the retention table says must go.
 *
 * - Every step is idempotent and measures time from the clock, never from the `day` it was
 *   scheduled for, so a late or repeated run deletes at least as much as an on-time one and a retry
 *   of the whole job is always safe.
 * - Steps are independent: one failing (say, the reminder query) never holds back the deletions
 *   after it. The job still fails afterwards, so the runner retries it with backoff.
 * - Logs carry counts and step names only, never content.
 * - In the test environment, whose clock can jump ahead, transcripts and paraphrases keep to real
 *   time: a jump moves their purge times forward with it (staging/time-travel.ts). An age on that
 *   clock says nothing about real time, so there the backstops below catch only what a purge time
 *   can't: rows that never got one.
 * - Everywhere but the test environment, the last step empties the test environment's tables
 *   (retention/test-tables.ts), which nothing there writes.
 */

/** Retention periods for operational rows, which the spec leaves to the implementation. */
export const OPERATIONAL_RETENTION = {
  /** Sign-in links stay a day after they were used or expired, then go. */
  magicLinkDays: 1,
  /**
   * Finished jobs stay this long, then go. Longer than a month, so a period's monthly_reports row
   * (and its dedupe key) outlives the whole month in which the scheduler could enqueue it again.
   */
  finishedJobDays: 45,
  /** Hourly model-call counts stay a week, enough to look back at a spike, then go. */
  llmCallCounterDays: 7,
} as const;

export interface MaintenanceCounts {
  remindersQueued: number;
  linksExpired: number;
  transcriptsPurged: number;
  /** Second-device responses deleted outright (their interviews and theme items go with them). */
  shadowResponsesDeleted: number;
  /** Theme items and transcripts removed from shadow responses on live links once their own chat has ended. */
  shadowLeftoversPurged: number;
  /** Theme items removed from responses kept out of reports (safety, self-harm) once no chat can read them. */
  excludedItemsPurged: number;
  paraphrasesPurged: number;
  safetyCasesPurged: number;
  magicLinksDeleted: number;
  sessionsDeleted: number;
  jobsDeleted: number;
}

type StepName = "reminders" | "links" | "transcripts" | "shadows" | "excluded" | "paraphrases" | "safety" | "auth" | "jobs" | "test_tables";

/** Thrown after every step has run when at least one failed, so the job retries. Names steps only. */
export class MaintenanceIncompleteError extends Error {
  readonly failedSteps: StepName[];

  constructor(failedSteps: StepName[]) {
    super(`Daily maintenance had ${failedSteps.length} failed step(s).`);
    this.name = "MaintenanceIncompleteError";
    this.failedSteps = failedSteps;
  }
}

type Ctx = Pick<AppContext, "db" | "clock">;

/**
 * Job handler for `daily_maintenance`. `day` (YYYY-MM-DD) names the run, as in its dedupe key.
 * Returns what each step did; throws MaintenanceIncompleteError if any step failed.
 */
export async function runDailyMaintenance(ctx: AppContext, day: string): Promise<MaintenanceCounts> {
  const now = ctx.clock.now();
  const counts = emptyCounts();
  const failed: StepName[] = [];
  const step = async (name: StepName, work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      failed.push(name);
      ctx.logger.error("daily_maintenance_step_failed", { day, step: name, ...errorFields(error) });
    }
  };

  await step("reminders", async () => {
    counts.remindersQueued = await queueNoReplyReminders(ctx);
  });
  await step("links", async () => {
    counts.linksExpired = await expireLinks(ctx, now);
  });
  await step("transcripts", async () => {
    counts.transcriptsPurged = await purgeTranscripts(ctx, now);
  });
  await step("shadows", async () => {
    const shadows = await cleanUpShadowResponses(ctx, now);
    counts.shadowResponsesDeleted = shadows.deleted;
    counts.shadowLeftoversPurged = shadows.leftoversPurged;
  });
  await step("excluded", async () => {
    counts.excludedItemsPurged = await purgeExcludedResponseItems(ctx, now);
  });
  await step("paraphrases", async () => {
    counts.paraphrasesPurged = await purgeParaphrases(ctx, now);
  });
  await step("safety", async () => {
    counts.safetyCasesPurged = await purgeSafetyCaseContent(ctx, now);
  });
  await step("auth", async () => {
    const auth = await deleteSpentAuthRows(ctx, now);
    counts.magicLinksDeleted = auth.magicLinks;
    counts.sessionsDeleted = auth.sessions;
  });
  await step("jobs", async () => {
    counts.jobsDeleted = await deleteFinishedJobs(ctx, now);
  });
  await step("test_tables", async () => {
    await emptyTestTablesOutsideTestEnvironment(ctx);
  });

  logRun(ctx, day, counts, failed);
  if (failed.length > 0) throw new MaintenanceIncompleteError(failed);
  return counts;
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

/**
 * Step 2: a live link whose 7 days have passed is recorded as expired. It already reads as expired
 * everywhere from expires_at alone; this makes the stored status agree.
 */
export async function expireLinks(ctx: Pick<AppContext, "db">, now: Date): Promise<number> {
  const expired = await ctx.db
    .update(requests)
    .set({ status: "expired" })
    .where(allOf(eq(requests.status, "live"), lte(requests.expiresAt, now)))
    .returning({ id: requests.id });
  return expired.length;
}

// ---------------------------------------------------------------------------
// Interview transcripts (14 days)
// ---------------------------------------------------------------------------

/**
 * Transcripts whose purge time has come. The interview service sets transcript_purge_after to 14 days
 * after the interview ends. This is the indexed query the once-a-minute sweep job also runs, so a
 * transcript goes within a minute of its deadline rather than at the next daily run.
 */
export async function purgeDueTranscripts(ctx: Ctx): Promise<number> {
  const now = ctx.clock.now();
  return clearTranscripts(ctx, now, lte(interviews.transcriptPurgeAfter, now));
}

/**
 * Step 3: transcripts whose purge time has come. As a safety net for a row whose purge time was never
 * set, also any interview that ended more than 14 days ago, or never ended and started more than 14
 * days ago. In the test environment (see the top) the net takes only an ended interview with no purge
 * time; an open one gets its purge time when the sweep ends it. Safety cases keep their own encrypted
 * copy in safety_reports, so nothing here waits for moderation.
 */
export async function purgeTranscripts(ctx: Pick<AppContext, "db" | "config">, now: Date): Promise<number> {
  const interviewedLongAgo = lte(sql`coalesce(${interviews.endedAt}, ${interviews.startedAt})`, addDays(now, -RETENTION.transcriptDays));
  const safetyNet = isStaging(ctx.config)
    ? allOf(isNull(interviews.transcriptPurgeAfter), isNotNull(interviews.endedAt), interviewedLongAgo)
    : interviewedLongAgo;
  return clearTranscripts(ctx, now, anyOf(lte(interviews.transcriptPurgeAfter, now), safetyNet));
}

/** Removes the transcript of every interview matching `due` that still has one, recording when. */
async function clearTranscripts(ctx: Pick<AppContext, "db">, now: Date, due: SQL): Promise<number> {
  const purged = await ctx.db
    .update(interviews)
    .set({ transcriptEnc: null, transcriptDeletedAt: sql`coalesce(${interviews.transcriptDeletedAt}, ${now})` })
    .where(allOf(isNotNull(interviews.transcriptEnc), due))
    .returning({ id: interviews.id });
  return purged.length;
}

// ---------------------------------------------------------------------------
// Answers that are never pooled: a second device's, and those kept out of reports
// ---------------------------------------------------------------------------
//
// What a device sees, including what its interviewer knows (the quick taps it reads on every turn,
// interview/service.ts), may depend only on what that device did. So answers that can never be
// pooled stay exactly as long as the device that sent them could still start or continue a chat
// that reads them: while the link is live and that response's own interview hasn't ended, whatever
// any other device did. After that nothing can read them (the quick option can't follow a chat).

/**
 * Step 4 (spec: Retention, a second device's answers: kept while that device can still use them,
 * "deleted once its chat ends, and in any case once the link closes").
 *
 * - A shadow response is deleted, with its interview, transcript and theme items (cascade), once its
 *   link is no longer live (expired, stopped, wrong person or withdrawn), or once no device can see
 *   it any more (its responder session is gone).
 * - While the link is live, the shadow response row and its interview row stay: they are that
 *   device's own progress, which is what its screens are drawn from. Its quick taps stay too, for its
 *   chat. Deleting any of it early would make that device's screens or chat differ from a first
 *   device's, and whoever holds the second device (often the requester) would learn that someone
 *   else had answered first (CLAUDE.md invariant 3). Once its own chat has ended, its theme items
 *   and any transcript left behind are leftovers and go.
 */
export async function cleanUpShadowResponses(
  ctx: Pick<AppContext, "db">,
  now: Date,
): Promise<{ deleted: number; leftoversPurged: number }> {
  const deleted = await deleteUnreachableShadows(ctx, now);
  const items = await deleteThemeItemsOf(ctx, allOf(eq(responses.isShadow, true), ownInterviewEnded()));
  const transcripts = await clearTranscripts(
    ctx,
    now,
    allOf(isNotNull(interviews.endedAt), inArray(interviews.responseId, shadowResponseIds(ctx))),
  );
  return { deleted, leftoversPurged: items + transcripts };
}

async function deleteUnreachableShadows(ctx: Pick<AppContext, "db">, now: Date): Promise<number> {
  const deleted = await ctx.db
    .delete(responses)
    .where(
      allOf(
        eq(responses.isShadow, true),
        anyOf(isNull(responses.responderSessionId), inArray(responses.requestId, linksNoLongerLive(ctx, now))),
      ),
    )
    .returning({ id: responses.id });
  return deleted.length;
}

function shadowResponseIds(ctx: Pick<AppContext, "db">) {
  return ctx.db.select({ id: responses.id }).from(responses).where(eq(responses.isShadow, true));
}

/**
 * Step 5 (spec: Retention, answers of a response kept out of the pool). A link's response excluded
 * for safety or self-harm keeps its theme items for its own device's chat in the same way (a
 * minor's go at once, in excludeResponse), then loses them once its link is no longer live or its
 * own interview has ended. The response row stays: its device's screens are drawn from it, and it
 * keeps the link's answer out of reports. A response in a released report is never touched: it
 * stays as it was released.
 */
export async function purgeExcludedResponseItems(ctx: Pick<AppContext, "db">, now: Date): Promise<number> {
  return deleteThemeItemsOf(
    ctx,
    allOf(
      eq(responses.isShadow, false),
      isNotNull(responses.excludedReason),
      isNull(responses.reportId),
      anyOf(inArray(responses.requestId, linksNoLongerLive(ctx, now)), ownInterviewEnded()),
    ),
  );
}

/** Deletes the theme items of every response matching `which`. Returns how many went. */
async function deleteThemeItemsOf(ctx: Pick<AppContext, "db">, which: SQL): Promise<number> {
  const matching = ctx.db.select({ id: responses.id }).from(responses).where(which);
  const deleted = await ctx.db.delete(themeItems).where(inArray(themeItems.responseId, matching)).returning({ id: themeItems.id });
  return deleted.length;
}

/** Links that take no answers any more: not live, or past their 7 days whatever the stored status says. */
function linksNoLongerLive(ctx: Pick<AppContext, "db">, now: Date) {
  return ctx.db
    .select({ id: requests.id })
    .from(requests)
    .where(anyOf(ne(requests.status, "live"), lte(requests.expiresAt, now)));
}

/** The response's own chat has ended, so nothing reads its quick taps any more. Use inside a select from responses. */
function ownInterviewEnded(): SQL {
  return sql`exists (select 1 from ${interviews} where ${interviews.responseId} = ${responses.id} and ${interviews.endedAt} is not null)`;
}

// ---------------------------------------------------------------------------
// Paraphrases (90 days) and safety-case content (at close, at most 90 days)
// ---------------------------------------------------------------------------

/**
 * Step 6: paraphrases whose purge time has come, and as a safety net any older than 90 days whatever
 * their purge time says (in the test environment, see the top, only those with no purge time). The
 * theme item itself (a code) stays for reports.
 */
export async function purgeParaphrases(ctx: Pick<AppContext, "db" | "config">, now: Date): Promise<number> {
  const madeLongAgo = lte(themeItems.createdAt, addDays(now, -RETENTION.paraphraseDays));
  const safetyNet = isStaging(ctx.config) ? allOf(isNull(themeItems.paraphrasePurgeAfter), madeLongAgo) : madeLongAgo;
  const purged = await ctx.db
    .update(themeItems)
    .set({ paraphraseEnc: null })
    .where(allOf(isNotNull(themeItems.paraphraseEnc), anyOf(lte(themeItems.paraphrasePurgeAfter, now), safetyNet)))
    .returning({ id: themeItems.id });
  return purged.length;
}

/**
 * Step 7: a safety case's content (the form details and its transcript copy) goes when the case
 * closes, and in any case by its purge time, at most 90 days after it was filed. The case record
 * itself stays with moderation.
 */
export async function purgeSafetyCaseContent(ctx: Pick<AppContext, "db">, now: Date): Promise<number> {
  const purged = await ctx.db
    .update(safetyReports)
    .set({
      detailsEnc: null,
      transcriptEnc: null,
      contentDeletedAt: sql`coalesce(${safetyReports.contentDeletedAt}, ${now})`,
    })
    .where(
      allOf(
        anyOf(isNotNull(safetyReports.detailsEnc), isNotNull(safetyReports.transcriptEnc), isNull(safetyReports.contentDeletedAt)),
        anyOf(
          eq(safetyReports.status, "closed"),
          lte(safetyReports.contentPurgeAfter, now),
          lte(safetyReports.createdAt, addDays(now, -RETENTION.safetyTranscriptMaxDays)),
        ),
      ),
    )
    .returning({ id: safetyReports.id });
  return purged.length;
}

// ---------------------------------------------------------------------------
// Sign-in plumbing and the job queue
// ---------------------------------------------------------------------------

/** Step 8: sign-in links used or expired more than a day ago, and expired sessions. */
export async function deleteSpentAuthRows(
  ctx: Pick<AppContext, "db">,
  now: Date,
): Promise<{ magicLinks: number; sessions: number }> {
  const spentBefore = addDays(now, -OPERATIONAL_RETENTION.magicLinkDays);
  const magicLinks = await ctx.db
    .delete(authMagicLinks)
    .where(anyOf(lte(authMagicLinks.usedAt, spentBefore), lte(authMagicLinks.expiresAt, spentBefore)))
    .returning({ id: authMagicLinks.id });
  const sessions = await ctx.db
    .delete(authSessions)
    .where(lte(authSessions.expiresAt, now))
    .returning({ id: authSessions.id });
  return { magicLinks: magicLinks.length, sessions: sessions.length };
}

/** Step 9: done and failed jobs that finished more than 45 days ago. Queued and running jobs always stay. */
export async function deleteFinishedJobs(ctx: Pick<AppContext, "db">, now: Date): Promise<number> {
  const deleted = await ctx.db
    .delete(jobs)
    .where(
      allOf(
        inArray(jobs.status, ["done", "failed"]),
        lte(jobs.finishedAt, addDays(now, -OPERATIONAL_RETENTION.finishedJobDays)),
      ),
    )
    .returning({ id: jobs.id });
  return deleted.length;
}

// ---------------------------------------------------------------------------
// Short-lived shared state (every job tick, not daily)
// ---------------------------------------------------------------------------

export interface ShortLivedPurgeCounts {
  rateLimitBuckets: number;
  groupingSignals: number;
  llmCallCounters: number;
}

/**
 * Deletes rate-limit buckets whose window has ended, self-answering signals past their 24 hours and
 * model-call counters over a week old. Every job tick runs it (the cron endpoint, the worker and the
 * in-process loop alike), so the keyed hashes of IP addresses, cookies and emails in the first two
 * never outlive their window by more than a tick. Each delete runs whether or not another failed; a
 * failure is logged and left for the next tick, so cleanup never stops a tick from running jobs.
 * In the test environment its recorder then deletes what it kept about chats whose transcript is
 * gone (recordQuietly: nothing happens elsewhere, and a fault there is logged and dropped).
 */
export async function purgeShortLivedRows(ctx: Pick<AppContext, "db" | "clock" | "logger" | "testRecorder">): Promise<ShortLivedPurgeCounts> {
  const counts: ShortLivedPurgeCounts = { rateLimitBuckets: 0, groupingSignals: 0, llmCallCounters: 0 };
  const purge = async (table: keyof ShortLivedPurgeCounts, work: () => Promise<number>) => {
    try {
      counts[table] = await work();
    } catch (error) {
      ctx.logger.warn("short_lived_purge_failed", { table, ...errorFields(error) });
    }
  };
  await purge("rateLimitBuckets", () => purgeExpiredRateLimits(ctx));
  await purge("groupingSignals", () => purgeExpiredGroupingSignals(ctx));
  await purge("llmCallCounters", () =>
    purgeCallCountersBefore(ctx, addDays(callHourOf(ctx.clock.now()), -OPERATIONAL_RETENTION.llmCallCounterDays)),
  );
  await recordQuietly(ctx, "purge", (recorder) => recorder.purgeExpired());
  return counts;
}

// ---------------------------------------------------------------------------

/**
 * `and` / `or` for destructive statements. Drizzle returns undefined for an empty list, and
 * `.where(undefined)` means every row; these fall back to `false`, which matches none.
 */
function allOf(...conditions: SQL[]): SQL {
  return and(...conditions) ?? sql`false`;
}

function anyOf(...conditions: SQL[]): SQL {
  return or(...conditions) ?? sql`false`;
}

function emptyCounts(): MaintenanceCounts {
  return {
    remindersQueued: 0,
    linksExpired: 0,
    transcriptsPurged: 0,
    shadowResponsesDeleted: 0,
    shadowLeftoversPurged: 0,
    excludedItemsPurged: 0,
    paraphrasesPurged: 0,
    safetyCasesPurged: 0,
    magicLinksDeleted: 0,
    sessionsDeleted: 0,
    jobsDeleted: 0,
  };
}

/**
 * The logger drops any field whose name suggests content ("transcript", "paraphrase", "content"),
 * so counts are logged under neutral names.
 */
function logRun(ctx: Pick<AppContext, "logger">, day: string, counts: MaintenanceCounts, failed: StepName[]): void {
  ctx.logger.info("daily_maintenance_done", {
    day,
    reminders_queued: counts.remindersQueued,
    links_expired: counts.linksExpired,
    interviews_purged: counts.transcriptsPurged,
    shadow_responses_deleted: counts.shadowResponsesDeleted,
    shadow_leftovers_purged: counts.shadowLeftoversPurged,
    excluded_items_purged: counts.excludedItemsPurged,
    theme_items_purged: counts.paraphrasesPurged,
    safety_cases_purged: counts.safetyCasesPurged,
    magic_links_deleted: counts.magicLinksDeleted,
    sessions_deleted: counts.sessionsDeleted,
    jobs_deleted: counts.jobsDeleted,
    failed_steps: failed.length,
  });
}
