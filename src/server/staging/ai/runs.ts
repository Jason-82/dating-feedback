import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { TestCaseExpected } from "@/lib/contracts";
import { TEST_TOOLS, type LlmEffort, type ResponderContext, type TestWaitingReason } from "@/lib/domain";
import { realNow } from "../../clock";
import type { AppContext } from "../../context";
import { interviews, requests, testCaseResults, testCaseRuns, testCases, testExperiments, testExtractionAttempts, users } from "../../db/schema";
import {
  EXTRACTION_VERSION,
  extractionAttemptEvent,
  runExtractionAttempts,
  type ExtractionAttemptsOutcome,
  type ExtractionInput,
  type ExtractionSettings,
} from "../../extraction/extract";
import { extractionPromptFingerprint } from "../../extraction/prompt";
import { decryptTranscript } from "../../interview/transcript";
import { enqueueJob, type TestExtractionTarget } from "../../jobs/queue";
import { recordedCallOf } from "../../llm/types";
import { assertStaging } from "../environment";
import {
  attemptRowFromEvent,
  caseResultAttempt,
  caseResultOutputOf,
  isUnreadable,
  openCaseMustNotAppear,
  openCaseResponder,
  openCaseTranscript,
  sealResultOutput,
  transcriptEntriesOf,
  type CaseResultOutput,
} from "./codecs";
import { serverSideFallbackFor } from "./models";
import { extractedFromKept, scoreExtraction } from "./scoring";
import { writtenSummaries } from "./views";
import { checkSummaries } from "./word-check";

export type { TestExtractionTarget } from "../../jobs/queue";

/**
 * The background runs of the AI testing tools (final design 5.2), in the job run_test_extraction: a
 * batch of re-runs of one chat, or one batch of a test-case run. Each runs production's extraction
 * loop (runExtractionAttempts) with the chosen model and effort, under the purpose the hourly ceiling
 * gives the tools their share for, and writes only test_* tables: never the chat's themes, its
 * response, a report or anything moderation sees. A reply with safety_flag set is just a result here.
 *
 * - Model calls run outside transactions, all of a batch at once. Each claim and each result is one
 *   short transaction that locks its rows and checks them again, so a run cancelled meanwhile, or a
 *   reset that took the rows, is never written over.
 * - Over the hour's calls, the work goes back to the queue with `waiting` set and the job defers to
 *   the next hour; a refused setup (config_error) fails at once, since the founder fixes it and runs
 *   again; no usable reply after both attempts is a failure of its own.
 * - Re-runs keep test time, like the chat they belong to; test cases, runs and results keep real time.
 */

type RunOutcome = { kind: "done" } | { kind: "deferred"; retryAt: Date };

/** Still to be done: a job that crashed may have left them running. */
const UNFINISHED = ["queued", "running"];

/** Queues the job for a batch of re-runs, or a test-case run's batch, inside the caller's transaction. */
export async function enqueueTestExtraction(tx: Pick<AppContext, "db" | "clock">, target: TestExtractionTarget): Promise<void> {
  const batch = target.target === "case_batch" ? target.batch : 0;
  await enqueueJob(tx, {
    kind: "run_test_extraction",
    payload: target.target === "case_batch" ? { target: "case_batch", id: target.id, batch: target.batch } : { target: "experiments", id: target.id },
    dedupeKey: `test-extraction:${target.target}:${target.id}:${batch}`,
    maxAttempts: TEST_TOOLS.jobMaxAttempts,
  });
}

/** The job's body. Returns rather than throws a deferral, so the job handler needs no class from here. */
export async function runTestExtractionJob(ctx: AppContext, target: TestExtractionTarget): Promise<RunOutcome> {
  assertStaging(ctx);
  return target.target === "experiments" ? runExperiments(ctx, target.id) : runCaseBatch(ctx, target.id, target.batch);
}

/** After the job's last attempt failed: what it left unfinished is marked as failed (job_failed), and the run rolled up. */
export async function failTestExtractionJob(ctx: AppContext, target: TestExtractionTarget): Promise<void> {
  assertStaging(ctx);
  if (target.target === "experiments") {
    await ctx.db
      .update(testExperiments)
      .set({ status: "failed", failure: "job_failed", waiting: null, finishedAt: ctx.clock.now() })
      .where(and(eq(testExperiments.batchId, target.id), inArray(testExperiments.status, UNFINISHED)));
    return;
  }
  await ctx.db
    .update(testCaseResults)
    .set({ status: "error", error: "job_failed", finishedAt: realNow(ctx.clock) })
    .where(and(eq(testCaseResults.runId, target.id), eq(testCaseResults.batch, target.batch), inArray(testCaseResults.status, UNFINISHED)));
  await rollUpRun(ctx, target.id, "unchanged");
}

// ---------------------------------------------------------------------------
// Re-runs of one chat
// ---------------------------------------------------------------------------

type ExperimentRow = typeof testExperiments.$inferSelect;

async function runExperiments(ctx: AppContext, batchId: string): Promise<RunOutcome> {
  const claimed = await inTransaction(ctx, async (tx) => {
    const rows = await tx.db
      .select()
      .from(testExperiments)
      .where(and(eq(testExperiments.batchId, batchId), inArray(testExperiments.status, UNFINISHED)))
      .for("update");
    if (rows.length > 0) {
      await tx.db
        .update(testExperiments)
        .set({ status: "running", waiting: null, startedAt: tx.clock.now() })
        .where(inArray(testExperiments.id, rows.map((row) => row.id)));
    }
    return rows;
  });
  // One request makes a batch for one chat; grouped all the same, so each chat is read once.
  const outcomes: RunOutcome[] = [];
  for (const [interviewId, experiments] of groupBy(claimed, (row) => row.interviewId)) {
    outcomes.push(await runExperimentsOn(ctx, interviewId, experiments));
  }
  return combined(outcomes);
}

async function runExperimentsOn(ctx: AppContext, interviewId: string, experiments: ExperimentRow[]): Promise<RunOutcome> {
  const chat = await experimentInput(ctx, interviewId);
  if (!chat) {
    for (const experiment of experiments) await writeExperiment(ctx, interviewId, experiment.id, { gone: true });
    return { kind: "done" };
  }
  const settled = await Promise.allSettled(
    experiments.map((experiment) =>
      runExtractionAttempts(ctx, { ...chat, logFields: { interview_id: interviewId, experiment_id: experiment.id } }, settingsFor(experiment)),
    ),
  );
  const outcomes: RunOutcome[] = [];
  for (const [index, experiment] of experiments.entries()) {
    const result = settled[index]!;
    outcomes.push(deferralOf(result));
    await writeExperiment(ctx, interviewId, experiment.id, { result });
  }
  return combined(outcomes);
}

/** The chat as extraction reads it, or null once its transcript is gone. A transcript that can't be decrypted throws, so the job retries. */
async function experimentInput(ctx: AppContext, interviewId: string): Promise<Omit<ExtractionInput, "logFields"> | null> {
  const [row] = await ctx.db
    .select({ id: interviews.id, context: interviews.context, transcriptEnc: interviews.transcriptEnc, ownerFirstName: users.firstName })
    .from(interviews)
    .innerJoin(requests, eq(requests.id, interviews.requestId))
    .innerJoin(users, eq(users.id, requests.userId))
    .where(eq(interviews.id, interviewId));
  if (!row || row.transcriptEnc === null) return null;
  const transcript = decryptTranscript(ctx.crypto, row.id, row.transcriptEnc);
  if (!transcript) return null;
  return { context: contextOf(row.context), entries: transcript.entries, requesterFirstName: row.ownerFirstName };
}

function settingsFor(run: { model: string; effort: string }): ExtractionSettings {
  // The effort column is checked against LLM_EFFORTS.
  return { model: run.model, effort: run.effort as LlmEffort, purpose: "extraction_experiment", serverSideFallback: serverSideFallbackFor(run.model) };
}

/** Writes one re-run's attempts and how it ended, unless it stopped being this job's to finish (a reset took it). */
async function writeExperiment(
  ctx: AppContext,
  interviewId: string,
  experimentId: string,
  ran: { gone: true } | { result: PromiseSettledResult<ExtractionAttemptsOutcome> },
): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    const [current] = await tx.db
      .select({ status: testExperiments.status })
      .from(testExperiments)
      .where(eq(testExperiments.id, experimentId))
      .for("update");
    if (current?.status !== "running") return;
    const now = tx.clock.now();
    const finish = (fields: Partial<typeof testExperiments.$inferInsert>) =>
      tx.db.update(testExperiments).set(fields).where(eq(testExperiments.id, experimentId));
    if ("gone" in ran) return finish({ status: "failed", failure: "transcript_gone", finishedAt: now });
    if (ran.result.status === "rejected") return finish({ status: "failed", failure: "job_failed", finishedAt: now });

    const outcome = ran.result.value;
    const runId = randomUUID();
    const rows = outcome.attempts.map((attempt) =>
      attemptRowFromEvent(tx.crypto, extractionAttemptEvent(attempt, { interviewId, experimentId, runId }), { id: randomUUID(), createdAt: now }),
    );
    if (rows.length > 0) await tx.db.insert(testExtractionAttempts).values(rows);
    const asRun = { extractionVersion: EXTRACTION_VERSION, promptFingerprint: outcome.attempts[0]?.promptFingerprint ?? extractionPromptFingerprint() };
    switch (outcome.kind) {
      case "usable":
        return finish({ ...asRun, status: "done", failure: null, configProblem: null, finishedAt: now });
      case "unusable":
        return finish({ ...asRun, status: "failed", failure: "no_usable_reply", finishedAt: now });
      case "deferred":
        // Over the hour's calls: back in the queue for the next hour. A refused setup fails at once.
        return outcome.why === "over_budget"
          ? finish({ ...asRun, status: "queued", waiting: "over_budget" })
          : finish({ ...asRun, status: "failed", failure: "config_error", configProblem: outcome.configProblem, finishedAt: now });
    }
  });
}

// ---------------------------------------------------------------------------
// A batch of a test-case run
// ---------------------------------------------------------------------------

type ResultRow = typeof testCaseResults.$inferSelect;
type RunRow = typeof testCaseRuns.$inferSelect;

interface PreparedCase {
  input: Omit<ExtractionInput, "logFields">;
  expected: TestCaseExpected;
  /** A written chat's words no summary may hold; none for a saved answer. */
  mustNotAppear: string[];
}

async function runCaseBatch(ctx: AppContext, runId: string, batch: number): Promise<RunOutcome> {
  const claim = await claimCaseBatch(ctx, runId, batch);
  if (claim.kind === "nothing") return { kind: "done" };
  if (claim.kind === "already_run") {
    // Its results are finished (an earlier run of this job ended before rolling up): roll up now.
    await rollUpRun(ctx, runId, "unchanged");
    return { kind: "done" };
  }
  const { run, results } = claim;
  const cases = await prepareCases(ctx, results.map((result) => result.caseId));
  const settled = await Promise.allSettled(
    results.map((result) => {
      const prepared = cases.get(result.caseId);
      if (!prepared) return Promise.reject(new TestCaseUnreadableError());
      return runExtractionAttempts(ctx, { ...prepared.input, logFields: { test_case_id: result.caseId, test_case_run_id: runId } }, settingsFor(run));
    }),
  );
  const outcomes: RunOutcome[] = [];
  for (const [index, result] of results.entries()) {
    const ran = settled[index]!;
    outcomes.push(deferralOf(ran));
    await writeCaseResult(ctx, result, cases.get(result.caseId) ?? null, ran);
  }
  const outcome = combined(outcomes);
  await rollUpRun(ctx, runId, outcome.kind === "deferred" ? "over_budget" : null);
  return outcome;
}

/** A test case whose content couldn't be read back (a changed key ring, say). */
class TestCaseUnreadableError extends Error {
  constructor() {
    super("The test case couldn't be read.");
    this.name = "TestCaseUnreadableError";
  }
}

type BatchClaim = { kind: "nothing" } | { kind: "already_run" } | { kind: "claimed"; run: RunRow; results: ResultRow[] };

/**
 * Locks the run, and its batch's unfinished results, which become running. A cancelled run runs
 * nothing: its batch's queued results are cancelled too.
 */
async function claimCaseBatch(ctx: AppContext, runId: string, batch: number): Promise<BatchClaim> {
  return inTransaction(ctx, async (tx): Promise<BatchClaim> => {
    const [run] = await tx.db.select().from(testCaseRuns).where(eq(testCaseRuns.id, runId)).for("update");
    if (!run || run.status === "done") return { kind: "nothing" };
    const now = realNow(tx.clock);
    const inBatch = and(eq(testCaseResults.runId, runId), eq(testCaseResults.batch, batch));
    if (run.status === "cancelled") {
      await tx.db.update(testCaseResults).set({ status: "cancelled", finishedAt: now }).where(and(inBatch, eq(testCaseResults.status, "queued")));
      return { kind: "nothing" };
    }
    const results = await tx.db
      .select()
      .from(testCaseResults)
      .where(and(inBatch, inArray(testCaseResults.status, UNFINISHED)))
      .orderBy(testCaseResults.position)
      .for("update");
    if (results.length === 0) return { kind: "already_run" };
    await tx.db
      .update(testCaseResults)
      .set({ status: "running", startedAt: now })
      .where(inArray(testCaseResults.id, results.map((result) => result.id)));
    if (run.status !== "running") await tx.db.update(testCaseRuns).set({ status: "running" }).where(eq(testCaseRuns.id, runId));
    return { kind: "claimed", run, results };
  });
}

/** Each case's chat and what it expects, opened; a case that can't be read is left out. */
async function prepareCases(ctx: AppContext, caseIds: string[]): Promise<Map<string, PreparedCase>> {
  const rows = await ctx.db.select().from(testCases).where(inArray(testCases.id, caseIds));
  const prepared = new Map<string, PreparedCase>();
  for (const row of rows) {
    const transcript = openCaseTranscript(ctx.crypto, row.id, row.transcriptEnc);
    const responder = openCaseResponder(ctx.crypto, row.id, row.responderEnc);
    const mustNotAppear = openCaseMustNotAppear(ctx.crypto, row.id, row.mustNotAppearEnc);
    const expected = TestCaseExpected.safeParse(row.expected);
    if (transcript === null || isUnreadable(transcript) || responder === null || isUnreadable(responder) || isUnreadable(mustNotAppear) || !expected.success) continue;
    prepared.set(row.id, {
      input: {
        context: contextOf(row.context),
        entries: transcriptEntriesOf(transcript.entries, row.createdAt),
        requesterFirstName: responder.requesterFirstName,
      },
      expected: expected.data,
      mustNotAppear: mustNotAppear ?? [],
    });
  }
  return prepared;
}

/**
 * Writes one case's result: its attempts (content-free), what the AI sent back (encrypted), the score
 * and the outcome. Skipped unless it is still running: a cancel, a reset or a deleted case got there first.
 */
async function writeCaseResult(
  ctx: AppContext,
  result: ResultRow,
  prepared: PreparedCase | null,
  ran: PromiseSettledResult<ExtractionAttemptsOutcome>,
): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    const [current] = await tx.db
      .select({ status: testCaseResults.status })
      .from(testCaseResults)
      .where(eq(testCaseResults.id, result.id))
      .for("update");
    if (current?.status !== "running") return;
    const now = realNow(tx.clock);
    const finish = (fields: Partial<typeof testCaseResults.$inferInsert>) => tx.db.update(testCaseResults).set(fields).where(eq(testCaseResults.id, result.id));
    if (ran.status === "rejected" || !prepared) return finish({ status: "error", error: "job_failed", finishedAt: now });

    const outcome = ran.value;
    // Over the hour's calls: queued again, and the run says it is waiting. Nothing of the attempt is kept.
    if (outcome.kind === "deferred" && outcome.why === "over_budget") return finish({ status: "queued", startedAt: null });

    const records = outcome.attempts.map((attempt) => ({ attempt, call: recordedCallOf(attempt.result) }));
    const output = caseResultOutputOf(records.map(({ attempt, call }) => ({ call, judgement: attempt.judgement })));
    const words = outcome.kind === "usable" ? wordsFound(prepared, output) : null;
    const kept = {
      attempts: records.map(({ attempt, call }) =>
        caseResultAttempt({ attempt: attempt.attempt, model: attempt.model, effort: attempt.effort, promptChars: attempt.promptChars, call, judgement: attempt.judgement }),
      ),
      outputEnc: sealResultOutput(tx.crypto, result.id, words ? { ...output, foundWords: words.found } : output),
      wordCheck: words?.check ?? null,
      finishedAt: now,
    };
    switch (outcome.kind) {
      case "usable": {
        const actual = extractedFromKept({ safetyFlag: outcome.result.safetyFlag, kept: outcome.explained.kept.map(({ item }) => item) });
        const score = scoreExtraction(prepared.expected, actual);
        return finish({ ...kept, status: "done", error: null, configProblem: null, outcome: score.outcome, score });
      }
      case "unusable":
        return finish({ ...kept, status: "error", error: "no_usable_reply" });
      case "deferred":
        return finish({ ...kept, status: "error", error: "config_error", configProblem: outcome.configProblem });
    }
  });
}

/** A written case's words looked for in the usable reply, the last one; null for a saved answer, which has none. It says nothing about passing. */
function wordsFound(prepared: PreparedCase, output: CaseResultOutput): ReturnType<typeof checkSummaries> | null {
  if (prepared.mustNotAppear.length === 0) return null;
  return checkSummaries({
    mustNotAppear: prepared.mustNotAppear,
    written: writtenSummaries(output.rawReplies.at(-1) ?? null),
    stored: (output.kept ?? []).flatMap(({ item }) => item.paraphrase ?? []),
  });
}

/**
 * The run is done once none of its results is left to run (a cancelled run stays cancelled); until
 * then `waiting` says whether its latest batch is waiting for the next hour's calls.
 */
async function rollUpRun(ctx: AppContext, runId: string, waiting: TestWaitingReason | null | "unchanged"): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    const [run] = await tx.db.select({ status: testCaseRuns.status }).from(testCaseRuns).where(eq(testCaseRuns.id, runId)).for("update");
    if (!run || run.status === "cancelled" || run.status === "done") return;
    const [left] = await tx.db
      .select({ n: sql<number>`count(*)::int` })
      .from(testCaseResults)
      .where(and(eq(testCaseResults.runId, runId), inArray(testCaseResults.status, UNFINISHED)));
    if (Number(left?.n ?? 0) === 0) {
      await tx.db.update(testCaseRuns).set({ status: "done", waiting: null, finishedAt: realNow(tx.clock) }).where(eq(testCaseRuns.id, runId));
    } else if (waiting !== "unchanged") {
      await tx.db.update(testCaseRuns).set({ waiting }).where(eq(testCaseRuns.id, runId));
    }
  });
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Over the hour's calls, the work waits for `retryAt`; anything else is done with, one way or another. */
function deferralOf(ran: PromiseSettledResult<ExtractionAttemptsOutcome>): RunOutcome {
  return ran.status === "fulfilled" && ran.value.kind === "deferred" && ran.value.why === "over_budget"
    ? { kind: "deferred", retryAt: ran.value.retryAt }
    : { kind: "done" };
}

/** Deferred if any part is, until the latest time any part named. */
function combined(outcomes: readonly RunOutcome[]): RunOutcome {
  let retryAt: Date | null = null;
  for (const outcome of outcomes) {
    if (outcome.kind === "deferred" && (retryAt === null || outcome.retryAt > retryAt)) retryAt = outcome.retryAt;
  }
  return retryAt ? { kind: "deferred", retryAt } : { kind: "done" };
}

function contextOf(context: string): ResponderContext {
  return context === "ended_after_dates" ? "ended_after_dates" : "single_date";
}

function groupBy<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) groups.set(keyOf(row), [...(groups.get(keyOf(row)) ?? []), row]);
  return groups;
}

/** One transaction whose context's db is the transaction: everything inside uses it, never the outer handle. */
function inTransaction<T>(ctx: AppContext, work: (tx: AppContext) => Promise<T>): Promise<T> {
  return ctx.db.transaction((db) => work({ ...ctx, db }));
}
