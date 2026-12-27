import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  TestRunCreateBody,
  TestRunEstimate,
  type TestCasesOverview,
  type TestRunBrief,
  type TestRunResponse,
  type TestRunView,
} from "@/lib/contracts";
import {
  LLM_EFFORTS,
  TEST_TOOLS,
  type LlmEffort,
  type ResponderContext,
  type TestRunScope,
  type TestRunStatus,
  type TestWaitingReason,
} from "@/lib/domain";
import { realNow } from "../../clock";
import { TEST_MODEL_CATALOG } from "../../config";
import type { AppContext } from "../../context";
import type { Db } from "../../db/client";
import { testCaseResults, testCaseRuns, testCases } from "../../db/schema";
import { conflict, notFound } from "../../errors";
import { EXTRACTION_VERSION } from "../../extraction/extract";
import { extractionPromptFingerprint } from "../../extraction/prompt";
import { parseBody, requireUuid, type StaffActor } from "../../moderation/access-log";
import { assertTestToolsCaller, logTestToolsRead } from "./guard";
import { modelLabel, requireCatalogEffort, requireCatalogModel } from "./models";
import { estimateExtraction, estimatesForEveryModel, type EstimateSubject } from "./pricing";
import { enqueueTestExtraction } from "./runs";
import { summarizeScores } from "./scoring";
import {
  changesOf,
  extractionLimits,
  listTestCases,
  resultsWithRuns,
  resultView,
  runModelOptions,
  summarizedResultOf,
  titleOf,
  type ResultChange,
  type ResultWithRun,
} from "./test-cases";

/**
 * Test-case runs (final design 5.7, decision 8): every case, or one, through the current extraction
 * prompt on a chosen model and effort, as background jobs (the run engine in runs.ts executes the
 * batches and writes the scores). A run starts only after the founder has seen its estimate, and only
 * if the estimate hasn't grown since; one runs at a time, so a double tap can't double the cost.
 * Runs and results are kept with their cases, on real time.
 */

type RunRow = typeof testCaseRuns.$inferSelect;

/** Still going: a run takes no other while one is. */
const ACTIVE: TestRunStatus[] = ["queued", "running"];

/** How many recent runs the cases page lists. */
const RECENT_RUNS_SHOWN = 20;

/**
 * Slack on the founder's confirmed amount, in dollars: the page shows rounded dollars, so a figure a
 * hair over what was shown still counts as what was confirmed.
 */
const CONFIRMED_ROUNDING_USD = 0.01;

/**
 * A transaction-level lock that run starts take one at a time (released at commit, so the
 * transaction pooler is fine with it): two starts at once can't both find no run going.
 */
const START_LOCK = sql`select pg_advisory_xact_lock(hashtext('test_case_runs:start'))`;

/**
 * The cases page: every case, the recent runs, the latest finished run of every case on each model
 * and effort under the current prompt, the run going now, and the estimates for running all of them
 * (from the stored message lengths: nothing decrypted, so no access-log row).
 */
export async function casesOverview(ctx: AppContext, staff: StaffActor): Promise<TestCasesOverview> {
  assertTestToolsCaller(ctx, staff);
  const currentFingerprint = extractionPromptFingerprint();
  const cases = await listTestCases(ctx, staff);
  const subjects = (await ctx.db.select({ context: testCases.context, userMessageChars: testCases.userMessageChars }).from(testCases)).map(subjectOf);
  const recent = await ctx.db.select().from(testCaseRuns).orderBy(desc(testCaseRuns.createdAt), desc(testCaseRuns.id)).limit(RECENT_RUNS_SHOWN);
  const matrixRuns = latestPerModelAndEffort(
    await ctx.db
      .select()
      .from(testCaseRuns)
      .where(and(eq(testCaseRuns.status, "done"), eq(testCaseRuns.scope, "all"), eq(testCaseRuns.promptFingerprint, currentFingerprint)))
      .orderBy(desc(testCaseRuns.createdAt), desc(testCaseRuns.id)),
  );
  const briefs = await briefsOf(ctx.db, [...recent, ...matrixRuns], currentFingerprint);
  const active = recent.find((run) => ACTIVE.includes(run.status as TestRunStatus)) ?? (await activeRun(ctx.db));
  return {
    cases,
    runs: recent.map((run) => briefs.get(run.id)!),
    matrix: matrixRuns.map((run) => ({
      model: run.model,
      modelLabel: modelLabel(run.model),
      effort: run.effort as LlmEffort,
      runId: run.id,
      at: (run.finishedAt ?? run.createdAt).toISOString(),
      summary: briefs.get(run.id)!.summary,
    })),
    activeRunId: active?.id ?? null,
    currentFingerprint,
    extractionVersion: EXTRACTION_VERSION,
    models: runModelOptions(ctx.config),
    estimates: await estimatesForEveryModel(ctx, subjects),
  };
}

/** The run going now (queued or running), if any. Content-free. */
export async function activeTestRunId(ctx: AppContext, staff: StaffActor): Promise<string | null> {
  assertTestToolsCaller(ctx, staff);
  return (await activeRun(ctx.db))?.id ?? null;
}

/**
 * Starts a run of every case (caseId null) or one, on a catalog model and effort. The estimate is
 * worked out again here, and the run refused if its at-most figure grew past what the founder
 * confirmed (by more than TEST_TOOLS.estimateDriftFactor). One transaction inserts the run, a result
 * per case (position, and the batch of TEST_TOOLS.caseBatchSize it runs in) and a job per batch.
 */
export async function startTestCaseRun(ctx: AppContext, staff: StaffActor, body: TestRunCreateBody): Promise<TestRunResponse> {
  assertTestToolsCaller(ctx, staff);
  const input = parseBody(TestRunCreateBody, body);
  const model = requireCatalogModel(input.model).id;
  const effort = requireCatalogEffort(input.effort);
  const caseId = input.caseId === null ? null : requireUuid(input.caseId);
  const runId = randomUUID();

  const run = await ctx.db.transaction(async (db) => {
    const tx: AppContext = { ...ctx, db };
    await db.execute(START_LOCK);
    const cases = await db
      .select({ id: testCases.id, context: testCases.context, userMessageChars: testCases.userMessageChars })
      .from(testCases)
      .where(caseId === null ? undefined : eq(testCases.id, caseId))
      .orderBy(asc(testCases.createdAt), asc(testCases.sourceFile), asc(testCases.id));
    if (caseId !== null && cases.length === 0) throw notFound();
    if (await activeRun(db)) throw conflict("A run is still going. Wait for it or cancel it.");
    if (cases.length === 0) throw conflict("There are no test cases to run yet.");
    if (cases.length > TEST_TOOLS.casesPerRun) {
      throw conflict(`A run takes at most ${TEST_TOOLS.casesPerRun} test cases. Delete some, or run them one at a time.`);
    }
    const estimate = await estimateExtraction({ db }, { model, effort, subjects: cases.map(subjectOf) });
    if (estimate.atMostUsd === null || estimate.atMostUsd > input.confirmedAtMostUsd * TEST_TOOLS.estimateDriftFactor + CONFIRMED_ROUNDING_USD) {
      throw conflict("The estimate changed. Check it again before running.");
    }

    const batchCount = Math.ceil(cases.length / TEST_TOOLS.caseBatchSize);
    const [inserted] = await db
      .insert(testCaseRuns)
      .values({
        id: runId,
        model,
        effort,
        extractionVersion: EXTRACTION_VERSION,
        promptFingerprint: extractionPromptFingerprint(),
        scope: caseId === null ? "all" : "one",
        status: "queued",
        caseCount: cases.length,
        batchCount,
        estimate: { aboutUsd: estimate.aboutUsd, atMostUsd: estimate.atMostUsd, basis: estimate.basis },
        createdByStaffId: staff.id,
        createdAt: realNow(ctx.clock),
      })
      .returning();
    await db.insert(testCaseResults).values(
      cases.map((row, position) => ({
        id: randomUUID(),
        runId,
        caseId: row.id,
        position,
        batch: Math.floor(position / TEST_TOOLS.caseBatchSize),
        status: "queued",
      })),
    );
    for (let batch = 0; batch < batchCount; batch += 1) await enqueueTestExtraction(tx, { target: "case_batch", id: runId, batch });
    return inserted!;
  });
  ctx.logger.info("test_case_run_started", { run_id: run.id, cases: run.caseCount });
  return { run: await briefOf(ctx.db, run) };
}

/**
 * One run with every result: what the AI sent back for each case, the score in detail, and the
 * change since the previous run on the same model and effort. The access log first.
 */
export async function getTestRun(ctx: AppContext, staff: StaffActor, runId: string): Promise<TestRunView> {
  assertTestToolsCaller(ctx, staff);
  const run = await requireRun(ctx.db, requireUuid(runId));
  await logTestToolsRead(ctx, staff, "run", run.id);
  const currentFingerprint = extractionPromptFingerprint();
  const results = await resultsWithRuns(ctx.db, { runId: run.id });
  const changes = await changesOf(ctx.db, results);
  const titles = await caseTitles(ctx, results);
  const estimate = TestRunEstimate.safeParse(run.estimate);
  return {
    ...briefFrom(run, results, changes, currentFingerprint),
    extractionVersion: run.extractionVersion,
    promptFingerprint: run.promptFingerprint,
    estimate: estimate.success ? { aboutUsd: estimate.data.aboutUsd, atMostUsd: estimate.data.atMostUsd } : { aboutUsd: null, atMostUsd: null },
    results: results.map((result) =>
      resultView(ctx, result, { caseTitle: titles.get(result.result.caseId) ?? "", change: changes.get(result.result.id) ?? null, currentFingerprint }),
    ),
    limits: extractionLimits(ctx.config),
  };
}

/** A run in counts only, for polling: nothing decrypted and no access-log row. */
export async function getTestRunBrief(ctx: AppContext, staff: StaffActor, runId: string): Promise<TestRunResponse> {
  assertTestToolsCaller(ctx, staff);
  const run = await requireRun(ctx.db, requireUuid(runId));
  return { run: await briefOf(ctx.db, run) };
}

/**
 * Stops a run: its queued cases are cancelled and the run with them. Cases already running may still
 * finish, and what they find is kept. A finished run is left as it is.
 */
export async function cancelTestRun(ctx: AppContext, staff: StaffActor, runId: string): Promise<TestRunResponse> {
  assertTestToolsCaller(ctx, staff);
  const id = requireUuid(runId);
  const { run, cancelled } = await ctx.db.transaction(async (db) => {
    const [locked] = await db.select().from(testCaseRuns).where(eq(testCaseRuns.id, id)).for("update");
    if (!locked) throw notFound();
    if (!ACTIVE.includes(locked.status as TestRunStatus)) return { run: locked, cancelled: null };
    const now = realNow(ctx.clock);
    const stopped = await db
      .update(testCaseResults)
      .set({ status: "cancelled", finishedAt: now })
      .where(and(eq(testCaseResults.runId, id), eq(testCaseResults.status, "queued")))
      .returning({ id: testCaseResults.id });
    const [updated] = await db.update(testCaseRuns).set({ status: "cancelled", waiting: null, finishedAt: now }).where(eq(testCaseRuns.id, id)).returning();
    return { run: updated!, cancelled: stopped.length };
  });
  if (cancelled !== null) ctx.logger.info("test_case_run_cancelled", { run_id: id, cases: cancelled });
  return { run: await briefOf(ctx.db, run) };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function activeRun(db: Db): Promise<RunRow | null> {
  const [run] = await db.select().from(testCaseRuns).where(inArray(testCaseRuns.status, ACTIVE)).orderBy(desc(testCaseRuns.createdAt)).limit(1);
  return run ?? null;
}

async function requireRun(db: Db, id: string): Promise<RunRow> {
  const [run] = await db.select().from(testCaseRuns).where(eq(testCaseRuns.id, id));
  if (!run) throw notFound();
  return run;
}

async function briefOf(db: Db, run: RunRow): Promise<TestRunBrief> {
  const briefs = await briefsOf(db, [run], extractionPromptFingerprint());
  return briefs.get(run.id)!;
}

/** Briefs for several runs, their results read in one query. */
async function briefsOf(db: Db, runs: readonly RunRow[], currentFingerprint: string): Promise<Map<string, TestRunBrief>> {
  const briefs = new Map<string, TestRunBrief>();
  if (runs.length === 0) return briefs;
  const all = await resultsWithRuns(db, { runIds: [...new Set(runs.map((run) => run.id))] });
  const changes = await changesOf(db, all);
  const byRun = new Map<string, ResultWithRun[]>();
  for (const result of all) {
    const rows = byRun.get(result.run.id);
    if (rows) rows.push(result);
    else byRun.set(result.run.id, [result]);
  }
  for (const run of runs) {
    if (!briefs.has(run.id)) briefs.set(run.id, briefFrom(run, byRun.get(run.id) ?? [], changes, currentFingerprint));
  }
  return briefs;
}

function briefFrom(run: RunRow, results: readonly ResultWithRun[], changes: ReadonlyMap<string, ResultChange>, currentFingerprint: string): TestRunBrief {
  const summary = summarizeScores(results.map((result) => summarizedResultOf(result, changes.get(result.result.id) ?? null)));
  return {
    id: run.id,
    model: run.model,
    modelLabel: modelLabel(run.model),
    effort: run.effort as LlmEffort,
    scope: run.scope as TestRunScope,
    status: run.status as TestRunStatus,
    waiting: run.waiting as TestWaitingReason | null,
    createdAt: run.createdAt.toISOString(),
    finishedAt: run.finishedAt?.toISOString() ?? null,
    cases: summary.cases,
    done: summary.done + summary.errors,
    promptIsCurrent: run.promptFingerprint === currentFingerprint,
    summary,
  };
}

/** The newest run of each model and effort, in catalog order, then effort order. */
function latestPerModelAndEffort(runs: readonly RunRow[]): RunRow[] {
  const latest = new Map<string, RunRow>();
  for (const run of runs) {
    const key = `${run.model}|${run.effort}`;
    if (!latest.has(key)) latest.set(key, run);
  }
  const order = (run: RunRow) => {
    const model = TEST_MODEL_CATALOG.findIndex((spec) => spec.id === run.model);
    return (model === -1 ? TEST_MODEL_CATALOG.length : model) * LLM_EFFORTS.length + LLM_EFFORTS.indexOf(run.effort as LlmEffort);
  };
  return [...latest.values()].sort((a, b) => order(a) - order(b));
}

function subjectOf(row: { context: string; userMessageChars: number }): EstimateSubject {
  const context: ResponderContext = row.context === "ended_after_dates" ? "ended_after_dates" : "single_date";
  return { context, userMessageChars: row.userMessageChars };
}

/** Each case's title, for the results of a run. */
async function caseTitles(ctx: AppContext, results: readonly ResultWithRun[]): Promise<Map<string, string>> {
  const ids = [...new Set(results.map(({ result }) => result.caseId))];
  if (ids.length === 0) return new Map();
  const rows = await ctx.db.select({ id: testCases.id, titleEnc: testCases.titleEnc }).from(testCases).where(inArray(testCases.id, ids));
  return new Map(rows.map((row) => [row.id, titleOf(ctx, row)]));
}
