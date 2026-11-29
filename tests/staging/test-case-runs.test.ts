import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asc, eq } from "drizzle-orm";
import { CACHE_WRITE_PRICE_MULTIPLIER, TEST_MODEL_CATALOG } from "@/server/config";
import { HOUR_MS } from "@/server/clock";
import { jobs, llmCallCounters, staffAccessLog, testCaseResults, testCaseRuns } from "@/server/db/schema";
import { extractionPromptFingerprint } from "@/server/extraction/prompt";
import { runDueJobs } from "@/server/jobs/runner";
import { callHourOf, callLimitFor } from "@/server/llm/ceiling";
import type { FakeHandler } from "@/server/llm/fake";
import { TEST_TOOLS_ACCESS } from "@/server/staging/ai/guard";
import { estimateExtraction } from "@/server/staging/ai/pricing";
import {
  activeTestRunId,
  cancelTestRun,
  casesOverview,
  getTestRun,
  getTestRunBrief,
  startTestCaseRun,
} from "@/server/staging/ai/test-case-runs";
import { deleteTestCase, updateTestCase } from "@/server/staging/ai/test-cases";
import { tooManyCasesText } from "@/app/staff/test/cases/_components/RunForm";
import { TEST_TOOLS, type LlmEffort } from "@/lib/domain";
import type { TestRunCreateBody } from "@/lib/contracts";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { makeStaff } from "../helpers/fixtures";
import { CASE_ENTRIES, emptyCounts, extractionReply, seedTestCase, testTableCounts } from "./ai-support";

/**
 * Test-case runs (src/server/staging/ai/test-case-runs.ts, final design 5.7): one at a time, only
 * on an estimate the founder confirmed, a result per case in batches with a job each, polled in
 * counts only, cancelled, compared with the previous run on the same model and effort, and the
 * matrix of the latest runs on the current prompt.
 */

const DEFAULT_MODEL = TEST_MODEL_CATALOG[0]!;
const OTHER_MODEL = TEST_MODEL_CATALOG[1]!;
const MATCHING: FakeHandler = () => extractionReply();
const NOT_MATCHING: FakeHandler = () => extractionReply({ themes: [{ code: "planning.late", polarity: "negative" }] });

describe("test-case runs in the test environment", () => {
  let s: StagingTestContext;
  let staff: Awaited<ReturnType<typeof makeStaff>>;
  beforeAll(async () => {
    s = await createStagingTestContext();
  });
  beforeEach(async () => {
    await s.reset();
    s.llm.setHandler("extraction_experiment", MATCHING);
    staff = await makeStaff(s.ctx);
  });
  afterAll(async () => {
    await s.close();
  });

  function start(fields: Partial<TestRunCreateBody> = {}) {
    return startTestCaseRun(s.ctx, staff, { model: DEFAULT_MODEL.id, effort: "low", caseId: null, confirmedAtMostUsd: 1000, ...fields });
  }

  /** Runs every batch that is due, as the cron tick would. */
  async function runEverything() {
    for (let i = 0; i < 10; i += 1) {
      if ((await runDueJobs(s.ctx)).claimed === 0) return;
    }
  }

  async function resultsOf(runId: string) {
    return s.ctx.db.select().from(testCaseResults).where(eq(testCaseResults.runId, runId)).orderBy(asc(testCaseResults.position));
  }

  async function seedCases(n: number) {
    const ids: string[] = [];
    for (let i = 0; i < n; i += 1) {
      ids.push((await seedTestCase(s, { title: `Case ${i}`, createdAt: new Date(s.clock.now().getTime() - (n - i) * 1000) })).caseId);
    }
    return ids;
  }

  describe("starting one", () => {
    it("inserts the run, a result per case in its batch, and one job per batch, at once", async () => {
      const cases = await seedCases(TEST_TOOLS.caseBatchSize + 1);
      const { run } = await start({ effort: "medium" });
      expect(run).toMatchObject({
        model: DEFAULT_MODEL.id,
        modelLabel: DEFAULT_MODEL.label,
        effort: "medium",
        scope: "all",
        status: "queued",
        waiting: null,
        cases: cases.length,
        done: 0,
        promptIsCurrent: true,
        finishedAt: null,
      });
      const [stored] = await s.ctx.db.select().from(testCaseRuns).where(eq(testCaseRuns.id, run.id));
      expect(stored).toMatchObject({
        extractionVersion: "extraction-v1",
        promptFingerprint: extractionPromptFingerprint(),
        caseCount: cases.length,
        batchCount: 2,
        createdByStaffId: staff.id,
        createdAt: s.clock.now(),
      });
      const expected = await estimateExtraction(s.ctx, {
        model: DEFAULT_MODEL.id,
        effort: "medium",
        subjects: cases.map(() => ({ context: "single_date" as const, userMessageChars: 0 })),
      });
      expect(stored!.estimate.basis).toBe(expected.basis);
      expect(stored!.estimate.atMostUsd).toBeGreaterThan(0);

      const results = await resultsOf(run.id);
      expect(results.map((result) => [result.caseId, result.position, result.batch, result.status])).toEqual(
        cases.map((caseId, position) => [caseId, position, position < TEST_TOOLS.caseBatchSize ? 0 : 1, "queued"]),
      );
      const queued = await s.ctx.db.select().from(jobs).where(eq(jobs.kind, "run_test_extraction")).orderBy(asc(jobs.dedupeKey));
      expect(queued.map((job) => job.payload)).toEqual([
        { target: "case_batch", id: run.id, batch: 0 },
        { target: "case_batch", id: run.id, batch: 1 },
      ]);
      expect(s.logger.entries).toContainEqual({ level: "info", event: "test_case_run_started", fields: { run_id: run.id, cases: cases.length } });
    });

    it("runs one case on its own when asked", async () => {
      const [first, second] = await seedCases(2);
      const { run } = await start({ caseId: second! });
      expect(run).toMatchObject({ scope: "one", cases: 1 });
      expect((await resultsOf(run.id)).map((result) => result.caseId)).toEqual([second]);
      expect(first).not.toBe(second);
      await expect(start({ caseId: randomUUID() })).rejects.toMatchObject({ code: "not_found" });
    });

    it("refuses while another run is going, and starts again once it is cancelled or done", async () => {
      await seedCases(1);
      const { run } = await start();
      expect(await activeTestRunId(s.ctx, staff)).toBe(run.id);
      await expect(start({ model: OTHER_MODEL.id })).rejects.toMatchObject({ code: "conflict", message: "A run is still going. Wait for it or cancel it." });
      await cancelTestRun(s.ctx, staff, run.id);
      expect(await activeTestRunId(s.ctx, staff)).toBeNull();
      const second = await start();
      await runEverything();
      expect((await getTestRunBrief(s.ctx, staff, second.run.id)).run.status).toBe("done");
      await expect(start()).resolves.toBeTruthy();
    });

    it("lets only one of two starts sent at once through", async () => {
      await seedCases(1);
      const settled = await Promise.allSettled([start(), start({ effort: "high" })]);
      expect(settled.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(settled.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "conflict" } });
      expect(await s.ctx.db.select().from(testCaseRuns)).toHaveLength(1);
    });

    it("refuses when the estimate grew past what was confirmed, and allows the drift factor", async () => {
      const cases = await seedCases(3);
      const subjects = cases.map(() => ({ context: "single_date" as const, userMessageChars: 0 }));
      // The cases' messages are longer than 0 characters, so read their own estimate as the page would.
      const overview = await casesOverview(s.ctx, staff);
      const shown = overview.estimates.find((estimate) => estimate.model === DEFAULT_MODEL.id && estimate.effort === "low")!;
      expect(shown.atMostUsd).toBeGreaterThan((await estimateExtraction(s.ctx, { model: DEFAULT_MODEL.id, effort: "low", subjects })).atMostUsd!);

      const tooLow = (shown.atMostUsd! - 0.02) / TEST_TOOLS.estimateDriftFactor;
      await expect(start({ confirmedAtMostUsd: tooLow })).rejects.toMatchObject({ code: "conflict", message: "The estimate changed. Check it again before running." });
      expect(await s.ctx.db.select().from(testCaseRuns)).toEqual([]);
      expect(await s.ctx.db.select().from(jobs)).toEqual([]);

      const { run } = await start({ confirmedAtMostUsd: shown.atMostUsd! / TEST_TOOLS.estimateDriftFactor });
      expect(run.status).toBe("queued");
    });

    it("takes catalog models and efforts only, some cases, and at most TEST_TOOLS.casesPerRun of them", async () => {
      await expect(start()).rejects.toMatchObject({ code: "conflict", message: "There are no test cases to run yet." });
      await seedCases(1);
      await expect(start({ model: "not-a-catalog-model" })).rejects.toMatchObject({ code: "bad_request", message: "Pick one of the listed models." });
      await expect(start({ effort: "extreme" as LlmEffort })).rejects.toMatchObject({ code: "bad_request" });
      await expect(start({ confirmedAtMostUsd: -1 })).rejects.toMatchObject({ code: "bad_request" });
      await seedCases(TEST_TOOLS.casesPerRun);
      await expect(start()).rejects.toMatchObject({ code: "conflict", message: `A run takes at most ${TEST_TOOLS.casesPerRun} test cases. Delete some, or run them one at a time.` });
      // The run form says so before anyone taps, in the same words.
      expect(tooManyCasesText()).toBe(`A run takes at most ${TEST_TOOLS.casesPerRun} test cases. Delete some, or run them one at a time.`);
      expect(await s.ctx.db.select().from(testCaseRuns)).toEqual([]);
    });
  });

  describe("following one", () => {
    it("polls in counts only: no access-log row, and nothing a case or the AI said", async () => {
      await seedTestCase(s, { title: "TITLE-SENTINEL", entries: [{ role: "responder", kind: "answer", text: "CHAT-SENTINEL" }] });
      s.llm.setHandler("extraction_experiment", () => extractionReply({ themes: [{ code: "conversation.work_talk", polarity: "negative", paraphrase: "REPLY-SENTINEL" }] }));
      const { run } = await start();
      await runEverything();
      const { run: brief } = await getTestRunBrief(s.ctx, staff, run.id);
      expect(brief).toMatchObject({ status: "done", cases: 1, done: 1, summary: { cases: 1, done: 1, passed: 1 } });
      const text = JSON.stringify(brief);
      for (const sentinel of ["TITLE-SENTINEL", "CHAT-SENTINEL", "REPLY-SENTINEL"]) expect(text).not.toContain(sentinel);
      expect(await s.ctx.db.select().from(staffAccessLog)).toEqual([]);

      const view = await getTestRun(s.ctx, staff, run.id);
      expect(view.results[0]).toMatchObject({ caseTitle: "TITLE-SENTINEL", status: "done", outcome: "pass", change: "new" });
      expect(view.results[0]!.attempts[0]!.rawReply).toContain("REPLY-SENTINEL");
      expect(await s.ctx.db.select().from(staffAccessLog)).toEqual([
        expect.objectContaining({ objectType: "interview_transcript", objectId: run.id, reason: TEST_TOOLS_ACCESS.run }),
      ]);
    });

    it("shows a run's results in order with their scores, costs, times and summary", async () => {
      const pass = (await seedTestCase(s, { createdAt: new Date(s.clock.now().getTime() - 2000) })).caseId;
      const fail = (await seedTestCase(s, { entries: [...CASE_ENTRIES, { role: "responder", kind: "answer", text: "They were late." }] })).caseId;
      const { run } = await start();
      const usage = { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 3000 };
      s.llm.setHandler("extraction_experiment", async (request, index) => ({
        ok: true,
        text: String(await (request.messages[0]!.content.includes("They were late.") ? NOT_MATCHING : MATCHING)(request, index)),
        model: request.model,
        latencyMs: 1500,
        usage,
      }));
      await runEverything();
      const view = await getTestRun(s.ctx, staff, run.id);
      expect(view.results.map((result) => [result.caseId, result.position, result.status])).toEqual([
        [pass, 0, "done"],
        [fail, 1, "done"],
      ]);
      expect(view).toMatchObject({
        status: "done",
        extractionVersion: "extraction-v1",
        promptFingerprint: extractionPromptFingerprint(),
        limits: { maxItems: 20, attemptTimeoutSeconds: 120 },
      });
      const price = DEFAULT_MODEL.price;
      const usd = (1000 * price.inputPerMTok + 3000 * price.inputPerMTok * CACHE_WRITE_PRICE_MULTIPLIER + 200 * price.outputPerMTok) / 1e6;
      for (const result of view.results) {
        expect(result.cost).toEqual({ usd: expect.closeTo(usd, 10), approximate: false });
        expect(result.latencyMs).toBe(1500);
        expect(result.attempts).toHaveLength(1);
        expect(result.attempts[0]).toMatchObject({ source: "test_case", promptIsCurrent: true, outcome: "usable" });
      }
      expect(view.results.map((result) => result.outcome)).toEqual(["pass", "fail"]);
      expect(view.results[1]!.score).toMatchObject({ matched: 0, missing: 1, extra: 1 });
      expect(view.summary).toMatchObject({ cases: 2, done: 2, passed: 1, failed: 1, matched: 1, missing: 1, extra: 1, meanLatencyMs: 1500 });
      expect(view.summary.cost.usd).toBeCloseTo(2 * usd, 10);
      expect(view.estimate.atMostUsd).toBeGreaterThan(0);
    });

    it("says how each case changed since the previous run on the same model and effort", async () => {
      const [caseId] = await seedCases(1);
      const runWith = async (handler: FakeHandler, fields: Partial<TestRunCreateBody> = {}) => {
        s.llm.setHandler("extraction_experiment", handler);
        const { run } = await start(fields);
        await runEverything();
        return (await getTestRun(s.ctx, staff, run.id)).results[0]!;
      };
      expect((await runWith(MATCHING)).change).toBe("new");
      s.clock.advance(1000);
      expect((await runWith(NOT_MATCHING)).change).toBe("worse");
      s.clock.advance(1000);
      expect((await runWith(MATCHING)).change).toBe("better");
      s.clock.advance(1000);
      expect((await runWith(MATCHING)).change).toBe("same");
      s.clock.advance(1000);
      // Another effort, or another model, starts its own history.
      expect((await runWith(NOT_MATCHING, { effort: "high" })).change).toBe("new");
      s.clock.advance(1000);
      expect((await runWith(MATCHING, { model: OTHER_MODEL.id })).change).toBe("new");
      s.clock.advance(1000);
      // A case that couldn't run is worse than one that ran.
      const failed = await runWith(() => ({ ok: false, reason: "config_error", configProblem: "authentication", httpStatus: 401, latencyMs: 5 }));
      expect(failed).toMatchObject({ status: "error", error: "config_error", configProblem: "authentication", change: "worse" });
      const brief = (await getTestRunBrief(s.ctx, staff, failed.runId)).run;
      expect(brief.summary).toMatchObject({ errors: 1, worse: 1, better: 0 });
      expect(caseId).toBeTruthy();
    });
  });

  describe("while it runs", () => {
    /** Takes every call this hour the test tools may make. */
    async function useUpTheToolsShare() {
      const limit = callLimitFor("extraction_experiment", s.ctx.config.llm.maxCallsPerHour, { testToolsAllowed: true });
      await s.ctx.db
        .insert(llmCallCounters)
        .values({ hour: callHourOf(s.ctx.clock.now()), calls: limit })
        .onConflictDoUpdate({ target: llmCallCounters.hour, set: { calls: limit } });
    }

    it("waits for the next hour when the tools' share of model calls is used up, says so while polled, then finishes", async () => {
      await seedCases(2);
      const { run } = await start();
      await useUpTheToolsShare();
      s.llm.calls.length = 0;
      expect(await runDueJobs(s.ctx)).toMatchObject({ deferred: 1 });
      expect(s.llm.calls).toEqual([]);
      const { run: waiting } = await getTestRunBrief(s.ctx, staff, run.id);
      expect(waiting).toMatchObject({ status: "running", waiting: "over_budget", cases: 2, done: 0 });
      expect((await resultsOf(run.id)).map((result) => [result.status, result.startedAt])).toEqual([
        ["queued", null],
        ["queued", null],
      ]);
      // Another run still can't start: this one is going, only waiting.
      await expect(start({ effort: "high" })).rejects.toMatchObject({ code: "conflict" });

      s.clock.advance(HOUR_MS);
      await runEverything();
      expect((await getTestRunBrief(s.ctx, staff, run.id)).run).toMatchObject({ status: "done", waiting: null, done: 2, summary: { passed: 2 } });
    });

    it("finishes with the other cases when one is deleted before its batch runs", async () => {
      const [kept, deleted] = await seedCases(2);
      const { run } = await start();
      await deleteTestCase(s.ctx, staff, deleted!);
      await runEverything();
      expect((await getTestRunBrief(s.ctx, staff, run.id)).run).toMatchObject({ status: "done", cases: 1, done: 1 });
      expect((await getTestRun(s.ctx, staff, run.id)).results.map((result) => result.caseId)).toEqual([kept]);
    });

    it("scores the next run against what a case expects now, and re-scores nothing already run", async () => {
      const [caseId] = await seedCases(1);
      const first = await start();
      await runEverything();
      await updateTestCase(s.ctx, staff, caseId!, { expected: { safetyFlag: false, items: [{ code: "planning.late", polarity: "negative", kind: null, stage: null }] } });
      s.clock.advance(1000);
      const second = await start();
      await runEverything();
      expect((await getTestRun(s.ctx, staff, first.run.id)).results[0]).toMatchObject({ outcome: "pass", score: { matched: 1 } });
      expect((await getTestRun(s.ctx, staff, second.run.id)).results[0]).toMatchObject({ outcome: "fail", change: "worse", score: { matched: 0, missing: 1, extra: 1 } });
    });
  });

  describe("cancelling one", () => {
    it("cancels the cases still waiting and the run; a case already running is left to finish", async () => {
      await seedCases(TEST_TOOLS.caseBatchSize + 2);
      const { run } = await start();
      expect(await runDueJobs(s.ctx, { limit: 1 })).toMatchObject({ claimed: 1, done: 1 });
      // Jobs due at the same time run in no set order: whichever batch ran, the other one waits.
      const ranBatch = (await resultsOf(run.id)).find((result) => result.status === "done")!.batch;
      const ran = (await resultsOf(run.id)).filter((result) => result.batch === ranBatch);
      const waiting = (await resultsOf(run.id)).filter((result) => result.batch !== ranBatch);
      expect(waiting.every((result) => result.status === "queued")).toBe(true);
      // One of the waiting batch's cases is running somewhere else.
      await s.ctx.db.update(testCaseResults).set({ status: "running", startedAt: s.clock.now() }).where(eq(testCaseResults.id, waiting[0]!.id));

      s.llm.calls.length = 0;
      const { run: cancelled } = await cancelTestRun(s.ctx, staff, run.id);
      expect(cancelled).toMatchObject({ status: "cancelled", waiting: null, finishedAt: s.clock.now().toISOString() });
      const results = await resultsOf(run.id);
      expect(results.filter((result) => result.batch === ranBatch).every((result) => result.status === "done")).toBe(true);
      expect(results.filter((result) => result.batch !== ranBatch).map((result) => result.status)).toEqual([
        "running",
        ...waiting.slice(1).map(() => "cancelled"),
      ]);
      expect(cancelled.summary).toMatchObject({ cases: TEST_TOOLS.caseBatchSize + 2, done: ran.length, cancelled: waiting.length - 1 });

      // The waiting batch's job runs nothing for a cancelled run.
      await runEverything();
      expect(s.llm.calls).toEqual([]);
      expect(s.logger.entries).toContainEqual({ level: "info", event: "test_case_run_cancelled", fields: { run_id: run.id, cases: waiting.length - 1 } });

      // A finished run is left as it is.
      expect((await cancelTestRun(s.ctx, staff, run.id)).run.status).toBe("cancelled");
      await expect(cancelTestRun(s.ctx, staff, randomUUID())).rejects.toMatchObject({ code: "not_found" });
    });
  });

  describe("the cases page", () => {
    it("has the cases, the recent runs, the run going, the estimates for every model and effort, and the prompt", async () => {
      const cases = await seedCases(2);
      const empty = await casesOverview(s.ctx, staff);
      expect(empty).toMatchObject({ runs: [], matrix: [], activeRunId: null, currentFingerprint: extractionPromptFingerprint(), extractionVersion: "extraction-v1" });
      expect(empty.cases.map((item) => item.id).sort()).toEqual([...cases].sort());
      expect(empty.estimates).toHaveLength(TEST_MODEL_CATALOG.length * 3);
      expect(empty.estimates.every((estimate) => estimate.cases === 2)).toBe(true);
      expect(empty.models.map((model) => model.id)).toEqual(TEST_MODEL_CATALOG.map((spec) => spec.id));

      const { run } = await start();
      const going = await casesOverview(s.ctx, staff);
      expect(going.activeRunId).toBe(run.id);
      expect(going.runs.map((brief) => brief.id)).toEqual([run.id]);
      expect(await s.ctx.db.select().from(staffAccessLog)).toEqual([]);
    });

    it("compares the latest finished run of every case on each model and effort, on the current prompt only", async () => {
      await seedCases(2);
      const first = await start();
      await runEverything();
      s.clock.advance(1000);
      const latest = await start();
      await runEverything();
      s.clock.advance(1000);
      const other = await start({ model: OTHER_MODEL.id, effort: "high" });
      await runEverything();
      s.clock.advance(1000);
      // A single case's run, an unfinished one and one on an older prompt aren't in it.
      const [oneCase] = await s.ctx.db.select({ id: testCaseResults.caseId }).from(testCaseResults).limit(1);
      await start({ caseId: oneCase!.id, effort: "medium" });
      await runEverything();
      const older = randomUUID();
      await s.ctx.db.insert(testCaseRuns).values({
        id: older,
        model: DEFAULT_MODEL.id,
        effort: "high",
        extractionVersion: "extraction-v0",
        promptFingerprint: "000000000000",
        scope: "all",
        status: "done",
        caseCount: 0,
        batchCount: 0,
        estimate: { aboutUsd: 0, atMostUsd: 0, basis: "typical" },
        createdAt: s.clock.now(),
        finishedAt: s.clock.now(),
      });

      const { matrix, runs } = await casesOverview(s.ctx, staff);
      expect(matrix.map((row) => [row.model, row.effort, row.runId])).toEqual([
        [DEFAULT_MODEL.id, "low", latest.run.id],
        [OTHER_MODEL.id, "high", other.run.id],
      ]);
      expect(matrix[0]).toMatchObject({ modelLabel: DEFAULT_MODEL.label, summary: { cases: 2, done: 2, passed: 2 } });
      expect(runs.map((brief) => brief.id)).toContain(first.run.id);
      expect(runs.find((brief) => brief.id === older)).toMatchObject({ promptIsCurrent: false });
    });
  });

  it("refuses a disabled staff account", async () => {
    await seedCases(1);
    const disabled = { ...staff, disabledAt: s.ctx.clock.now() };
    await expect(startTestCaseRun(s.ctx, disabled, { model: DEFAULT_MODEL.id, effort: "low", caseId: null, confirmedAtMostUsd: 1000 })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(casesOverview(s.ctx, disabled)).rejects.toMatchObject({ code: "forbidden" });
    expect(await s.ctx.db.select().from(testCaseRuns)).toEqual([]);
  });
});

describe("test-case runs anywhere else", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  afterAll(async () => {
    await t.close();
  });

  it("are not found, for staff too, and nothing is written", async () => {
    const staff = await makeStaff(t.ctx);
    const id = randomUUID();
    const calls = [
      () => casesOverview(t.ctx, staff),
      () => activeTestRunId(t.ctx, staff),
      () => startTestCaseRun(t.ctx, staff, { model: DEFAULT_MODEL.id, effort: "low", caseId: null, confirmedAtMostUsd: 1000 }),
      () => getTestRun(t.ctx, staff, id),
      () => getTestRunBrief(t.ctx, staff, id),
      () => cancelTestRun(t.ctx, staff, id),
    ];
    for (const call of calls) await expect(call()).rejects.toMatchObject({ code: "not_found" });
    expect(await testTableCounts(t.ctx)).toEqual(emptyCounts());
    expect(await t.ctx.db.select().from(jobs)).toEqual([]);
  });
});
