import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asc, eq, ne } from "drizzle-orm";
import { MINUTE_MS } from "@/server/clock";
import { TEST_MODEL_CATALOG } from "@/server/config";
import {
  allTimeViews,
  interviews,
  jobs,
  llmCallCounters,
  moderationFlags,
  reports,
  responses,
  safetyReports,
  testCaseResults,
  testCaseRuns,
  testExperiments,
  testExtractionAttempts,
  themeItems,
} from "@/server/db/schema";
import { extractionPromptFingerprint } from "@/server/extraction/prompt";
import { jobHandlers } from "@/server/jobs/handlers";
import type { JobPayload } from "@/server/jobs/queue";
import { runDueJobs } from "@/server/jobs/runner";
import { callHourOf, callLimitFor } from "@/server/llm/ceiling";
import type { FakeHandler } from "@/server/llm/fake";
import { caseResultAttemptsOf, openRawReply, openResultOutput } from "@/server/staging/ai/codecs";
import { enqueueTestExtraction, failTestExtractionJob, runTestExtractionJob } from "@/server/staging/ai/runs";
import { TEST_TOOLS, type LlmEffort } from "@/lib/domain";
import { createStagingTestContext, type StagingTestContext } from "../helpers/context";
import { answerChat, extractionReply, seedTestCase } from "./ai-support";

/**
 * The background runs of the AI testing tools (src/server/staging/ai/runs.ts, final design 5.2):
 * re-runs of one chat and batches of a test-case run. They write only test_* tables (guardrail G5),
 * wait for the next hour when the tools' share of the calls is used up, fail at once on a refused
 * setup, and leave a cancelled run uncalled.
 */

const DEFAULT = TEST_MODEL_CATALOG[0]!;
const NO_FALLBACK = TEST_MODEL_CATALOG.find((spec) => !spec.serverSideFallback)!;
const OTHER = TEST_MODEL_CATALOG.find((spec) => spec.id !== DEFAULT.id && spec.serverSideFallback)!;

describe("the AI testing tools' run engine", () => {
  let s: StagingTestContext;
  beforeAll(async () => {
    s = await createStagingTestContext();
  });
  beforeEach(async () => {
    await s.reset();
    s.llm.setHandler("extraction_experiment", () => extractionReply());
  });
  afterAll(async () => {
    await s.close();
  });

  /** Everything production keeps that a run must never touch, and every job but the tools' own. */
  async function productionSnapshot() {
    return {
      themeItems: await s.ctx.db.select().from(themeItems).orderBy(asc(themeItems.id)),
      responses: await s.ctx.db.select().from(responses).orderBy(asc(responses.id)),
      interviews: await s.ctx.db.select().from(interviews).orderBy(asc(interviews.id)),
      reports: await s.ctx.db.select().from(reports).orderBy(asc(reports.id)),
      allTimeViews: await s.ctx.db.select().from(allTimeViews),
      safetyReports: await s.ctx.db.select().from(safetyReports).orderBy(asc(safetyReports.id)),
      moderationFlags: await s.ctx.db.select().from(moderationFlags).orderBy(asc(moderationFlags.id)),
      jobs: await s.ctx.db.select().from(jobs).where(ne(jobs.kind, "run_test_extraction")).orderBy(asc(jobs.id)),
    };
  }

  async function queueExperiments(interviewId: string, runs: { model: string; effort: LlmEffort }[]): Promise<string> {
    const batchId = randomUUID();
    await s.ctx.db.transaction(async (db) => {
      const tx = { ...s.ctx, db };
      await tx.db.insert(testExperiments).values(
        runs.map((run) => ({ id: randomUUID(), interviewId, batchId, model: run.model, effort: run.effort, createdAt: tx.clock.now() })),
      );
      await enqueueTestExtraction(tx, { target: "experiments", id: batchId });
    });
    return batchId;
  }

  async function experimentsOf(batchId: string) {
    return s.ctx.db.select().from(testExperiments).where(eq(testExperiments.batchId, batchId)).orderBy(asc(testExperiments.model), asc(testExperiments.effort));
  }

  async function queueCaseRun(caseIds: string[], run: { model: string; effort: LlmEffort } = { model: DEFAULT.id, effort: "low" }): Promise<string> {
    const runId = randomUUID();
    const batches = Math.ceil(caseIds.length / TEST_TOOLS.caseBatchSize);
    await s.ctx.db.transaction(async (db) => {
      const tx = { ...s.ctx, db };
      const now = s.clock.now();
      await tx.db.insert(testCaseRuns).values({
        id: runId,
        ...run,
        extractionVersion: "extraction-v1",
        promptFingerprint: extractionPromptFingerprint(),
        scope: "all",
        caseCount: caseIds.length,
        batchCount: batches,
        estimate: { aboutUsd: 0.01, atMostUsd: 0.05, basis: "typical" },
        createdAt: now,
      });
      await tx.db.insert(testCaseResults).values(
        caseIds.map((caseId, position) => ({ id: randomUUID(), runId, caseId, position, batch: Math.floor(position / TEST_TOOLS.caseBatchSize) })),
      );
      for (let batch = 0; batch < batches; batch += 1) await enqueueTestExtraction(tx, { target: "case_batch", id: runId, batch });
    });
    return runId;
  }

  async function resultsOf(runId: string) {
    return s.ctx.db.select().from(testCaseResults).where(eq(testCaseResults.runId, runId)).orderBy(asc(testCaseResults.position));
  }

  async function runOf(runId: string) {
    const [run] = await s.ctx.db.select().from(testCaseRuns).where(eq(testCaseRuns.id, runId));
    return run!;
  }

  async function toolJobs() {
    return s.ctx.db.select().from(jobs).where(eq(jobs.kind, "run_test_extraction")).orderBy(asc(jobs.createdAt));
  }

  /** Takes all of this hour's calls the tools may make. */
  async function useUpTheToolsShare() {
    const limit = callLimitFor("extraction_experiment", s.ctx.config.llm.maxCallsPerHour, { testToolsAllowed: true });
    await s.ctx.db.insert(llmCallCounters).values({ hour: callHourOf(s.ctx.clock.now()), calls: limit }).onConflictDoUpdate({ target: llmCallCounters.hour, set: { calls: limit } });
  }

  describe("re-runs of a chat", () => {
    it("run every model and effort asked for at once, each on its own model, and change nothing production keeps, a flagged reply included", async () => {
      const chat = await answerChat(s);
      const before = await productionSnapshot();
      s.llm.calls.length = 0;
      let calls = 0;
      s.llm.setHandler("extraction_experiment", () => (++calls === 1 ? extractionReply({ safetyFlag: true, themes: [] }) : extractionReply()));
      const batchId = await queueExperiments(chat.interviewId, [
        { model: DEFAULT.id, effort: "high" },
        { model: NO_FALLBACK.id, effort: "low" },
      ]);

      expect(await runDueJobs(s.ctx)).toMatchObject({ claimed: 1, done: 1 });
      expect(await productionSnapshot()).toEqual(before);

      const experiments = await experimentsOf(batchId);
      expect(experiments.map((e) => [e.status, e.failure, e.waiting])).toEqual([
        ["done", null, null],
        ["done", null, null],
      ]);
      for (const experiment of experiments) {
        expect(experiment).toMatchObject({ extractionVersion: "extraction-v1", promptFingerprint: extractionPromptFingerprint() });
        expect(experiment.startedAt).not.toBeNull();
        expect(experiment.finishedAt).not.toBeNull();
      }
      // Each request named its own model and effort, under the tools' purpose, with the fallback only where the model has one.
      const sent = s.llm.calls.map((call) => [call.purpose, call.model, call.effort, call.serverSideFallback]);
      expect(sent).toEqual(
        expect.arrayContaining([
          ["extraction_experiment", DEFAULT.id, "high", true],
          ["extraction_experiment", NO_FALLBACK.id, "low", false],
        ]),
      );
      expect(sent).toHaveLength(2);

      // Each re-run's attempt is kept under it, in a run of its own, its reply sealed.
      const attempts = await s.ctx.db.select().from(testExtractionAttempts).where(eq(testExtractionAttempts.interviewId, chat.interviewId));
      const rerun = attempts.filter((attempt) => attempt.experimentId !== null);
      expect(rerun).toHaveLength(2);
      expect(new Set(rerun.map((attempt) => attempt.runId)).size).toBe(2);
      expect(new Set(rerun.map((attempt) => attempt.experimentId))).toEqual(new Set(experiments.map((e) => e.id)));
      expect(rerun.map((attempt) => attempt.safetyFlag).sort()).toEqual([false, true]);
      for (const attempt of rerun) expect(openRawReply(s.ctx.crypto, attempt.id, attempt.rawReplyEnc)).toContain('"safety_flag"');
    });

    it("go back to the queue, waiting, when the tools' share of the hour is used up, and run the next hour", async () => {
      const chat = await answerChat(s);
      const batchId = await queueExperiments(chat.interviewId, [{ model: OTHER.id, effort: "medium" }]);
      await useUpTheToolsShare();
      s.llm.calls.length = 0;

      expect(await runDueJobs(s.ctx)).toMatchObject({ claimed: 1, deferred: 1 });
      expect(s.llm.calls).toEqual([]);
      expect((await experimentsOf(batchId)).map((e) => [e.status, e.waiting])).toEqual([["queued", "over_budget"]]);
      const [job] = await toolJobs();
      expect(job).toMatchObject({ status: "queued", attempts: 0, runAt: new Date("2026-11-02T16:00:00.000Z") });

      s.clock.set("2026-11-02T16:00:00.000Z");
      expect(await runDueJobs(s.ctx)).toMatchObject({ claimed: 1, done: 1 });
      expect((await experimentsOf(batchId)).map((e) => [e.status, e.waiting])).toEqual([["done", null]]);
    });

    it("fail at once on a refused setup, naming the problem, and when the chat's transcript is gone, without a call", async () => {
      const chat = await answerChat(s);
      s.llm.setHandler("extraction_experiment", () => ({ ok: false, reason: "config_error", configProblem: "permission", httpStatus: 403, latencyMs: 9 }));
      const refused = await queueExperiments(chat.interviewId, [{ model: OTHER.id, effort: "low" }]);
      expect(await runDueJobs(s.ctx)).toMatchObject({ done: 1, retried: 0 });
      expect((await experimentsOf(refused)).map((e) => [e.status, e.failure, e.configProblem])).toEqual([["failed", "config_error", "permission"]]);

      const gone = await answerChat(s);
      await s.ctx.db.update(interviews).set({ transcriptEnc: null, transcriptDeletedAt: s.ctx.clock.now() }).where(eq(interviews.id, gone.interviewId));
      const later = await queueExperiments(gone.interviewId, [{ model: OTHER.id, effort: "low" }]);
      s.llm.calls.length = 0;
      expect(await runDueJobs(s.ctx)).toMatchObject({ done: 1 });
      expect(s.llm.calls).toEqual([]);
      expect((await experimentsOf(later)).map((e) => [e.status, e.failure])).toEqual([["failed", "transcript_gone"]]);
    });

    it("fail as no usable reply after both attempts", async () => {
      const chat = await answerChat(s);
      s.llm.setHandler("extraction_experiment", () => "not json");
      const batchId = await queueExperiments(chat.interviewId, [{ model: OTHER.id, effort: "low" }]);
      await runDueJobs(s.ctx);
      expect((await experimentsOf(batchId)).map((e) => [e.status, e.failure])).toEqual([["failed", "no_usable_reply"]]);
      const attempts = await s.ctx.db.select().from(testExtractionAttempts).where(eq(testExtractionAttempts.experimentId, (await experimentsOf(batchId))[0]!.id));
      expect(attempts.map((attempt) => attempt.outcome)).toEqual(["not_json", "not_json"]);
    });

    it("are marked as failed when their job fails for the last time", async () => {
      const chat = await answerChat(s);
      // A transcript that can't be decrypted makes every attempt of the job throw.
      await s.ctx.db.update(interviews).set({ transcriptEnc: "not-an-envelope" }).where(eq(interviews.id, chat.interviewId));
      const batchId = await queueExperiments(chat.interviewId, [{ model: OTHER.id, effort: "low" }]);
      for (let attempt = 1; attempt <= TEST_TOOLS.jobMaxAttempts; attempt += 1) {
        await runDueJobs(s.ctx);
        s.clock.advance(30 * MINUTE_MS);
      }
      const [job] = await toolJobs();
      expect(job).toMatchObject({ status: "failed", attempts: TEST_TOOLS.jobMaxAttempts });
      expect((await experimentsOf(batchId)).map((e) => [e.status, e.failure])).toEqual([["failed", "job_failed"]]);
    });
  });

  describe("a test-case run", () => {
    it("runs a batch's cases at once, scores each against what it expects, and rolls the run up", async () => {
      const expectsWorkTalk = await seedTestCase(s);
      const expectsLateness = await seedTestCase(s, { expected: { safetyFlag: false, items: [{ code: "planning.late", polarity: "negative", kind: null, stage: null }] } });
      const expectsAFlag = await seedTestCase(s, { expected: { safetyFlag: true, items: [] } });
      const before = await productionSnapshot();

      let inFlight = 0;
      let mostAtOnce = 0;
      const slowReply: FakeHandler = async () => {
        inFlight += 1;
        mostAtOnce = Math.max(mostAtOnce, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight -= 1;
        return extractionReply();
      };
      s.llm.setHandler("extraction_experiment", slowReply);
      const runId = await queueCaseRun([expectsWorkTalk.caseId, expectsLateness.caseId, expectsAFlag.caseId]);

      expect(await runDueJobs(s.ctx)).toMatchObject({ claimed: 1, done: 1 });
      expect(mostAtOnce).toBe(3);
      expect(await productionSnapshot()).toEqual(before);

      const results = await resultsOf(runId);
      expect(results.map((r) => [r.status, r.outcome, r.error])).toEqual([
        ["done", "pass", null],
        ["done", "fail", null],
        ["done", "fail", null],
      ]);
      expect(results[0]!.score).toMatchObject({ outcome: "pass", matched: 1, missing: 0, extra: 0, safety: { result: "correct" } });
      expect(results[1]!.score).toMatchObject({ outcome: "fail", matched: 0, missing: 1, extra: 1 });
      expect(results[2]!.score).toMatchObject({ outcome: "fail", safety: { expected: true, actual: false, result: "missed" } });
      for (const result of results) {
        expect(result.startedAt).not.toBeNull();
        expect(result.finishedAt).toEqual(s.clock.now());
        expect(caseResultAttemptsOf(result.attempts)).toEqual([expect.objectContaining({ attempt: 1, model: DEFAULT.id, effort: "low", outcome: "usable" })]);
        const output = openResultOutput(s.ctx.crypto, result.id, result.outputEnc);
        expect(output).toMatchObject({ rawReplies: [extractionReply()], safetyFlag: false, kept: [expect.objectContaining({ index: 0 })] });
      }
      expect(await runOf(runId)).toMatchObject({ status: "done", waiting: null, finishedAt: s.clock.now() });
    });

    it("runs each batch in its own job and is done only when the last one is", async () => {
      const cases = [];
      for (let i = 0; i < TEST_TOOLS.caseBatchSize + 1; i += 1) cases.push((await seedTestCase(s)).caseId);
      const runId = await queueCaseRun(cases);
      expect(await toolJobs()).toHaveLength(2);

      expect(await runDueJobs(s.ctx, { limit: 1 })).toMatchObject({ claimed: 1, done: 1 });
      expect(await runOf(runId)).toMatchObject({ status: "running", finishedAt: null });
      expect(await runDueJobs(s.ctx)).toMatchObject({ claimed: 1, done: 1 });
      expect(await runOf(runId)).toMatchObject({ status: "done" });
      expect((await resultsOf(runId)).every((result) => result.status === "done")).toBe(true);
    });

    it("waits for the next hour when the tools' share is used up, with the run saying so", async () => {
      const { caseId } = await seedTestCase(s);
      const runId = await queueCaseRun([caseId]);
      await useUpTheToolsShare();
      expect(await runDueJobs(s.ctx)).toMatchObject({ deferred: 1 });
      expect((await resultsOf(runId)).map((r) => [r.status, r.startedAt])).toEqual([["queued", null]]);
      expect(await runOf(runId)).toMatchObject({ status: "running", waiting: "over_budget" });

      s.clock.set("2026-11-02T16:00:00.000Z");
      expect(await runDueJobs(s.ctx)).toMatchObject({ done: 1 });
      expect(await runOf(runId)).toMatchObject({ status: "done", waiting: null });
    });

    it("records a refused setup and a reply it couldn't use as errors at once", async () => {
      const refusedCase = await seedTestCase(s);
      s.llm.setHandler("extraction_experiment", () => ({ ok: false, reason: "config_error", configProblem: "spend_limit", httpStatus: 429, latencyMs: 3 }));
      const refusedRun = await queueCaseRun([refusedCase.caseId]);
      await runDueJobs(s.ctx);
      expect((await resultsOf(refusedRun)).map((r) => [r.status, r.error, r.configProblem, r.outcome])).toEqual([["error", "config_error", "spend_limit", null]]);
      expect(caseResultAttemptsOf((await resultsOf(refusedRun))[0]!.attempts)).toEqual([expect.objectContaining({ outcome: "llm_config_error", httpStatus: 429 })]);

      s.llm.setHandler("extraction_experiment", () => "still not json");
      const unusableRun = await queueCaseRun([refusedCase.caseId]);
      await runDueJobs(s.ctx);
      const [unusable] = await resultsOf(unusableRun);
      expect([unusable!.status, unusable!.error]).toEqual(["error", "no_usable_reply"]);
      expect(openResultOutput(s.ctx.crypto, unusable!.id, unusable!.outputEnc)).toMatchObject({ rawReplies: ["still not json", "still not json"], kept: null });
      expect(await runOf(unusableRun)).toMatchObject({ status: "done" });
    });

    it("makes no call for a run cancelled before its batch ran, and cancels the batch's queued cases", async () => {
      const { caseId } = await seedTestCase(s);
      const runId = await queueCaseRun([caseId]);
      await s.ctx.db.update(testCaseRuns).set({ status: "cancelled", finishedAt: s.clock.now() }).where(eq(testCaseRuns.id, runId));
      s.llm.calls.length = 0;
      expect(await runDueJobs(s.ctx)).toMatchObject({ done: 1 });
      expect(s.llm.calls).toEqual([]);
      expect((await resultsOf(runId)).map((r) => r.status)).toEqual(["cancelled"]);
      expect(await runOf(runId)).toMatchObject({ status: "cancelled" });
    });

    it("discards what a batch found for a case cancelled while it ran", async () => {
      const { caseId } = await seedTestCase(s);
      const runId = await queueCaseRun([caseId]);
      s.llm.setHandler("extraction_experiment", async () => {
        // Staff cancel the run (and its waiting results) while the model is writing.
        await s.ctx.db.update(testCaseResults).set({ status: "cancelled" }).where(eq(testCaseResults.runId, runId));
        await s.ctx.db.update(testCaseRuns).set({ status: "cancelled" }).where(eq(testCaseRuns.id, runId));
        return extractionReply();
      });
      await runDueJobs(s.ctx);
      expect((await resultsOf(runId)).map((r) => [r.status, r.score, r.outputEnc])).toEqual([["cancelled", null, null]]);
      expect(await runOf(runId)).toMatchObject({ status: "cancelled" });
    });

    it("marks a batch's unfinished cases as failed when its job fails for the last time, and rolls the run up", async () => {
      const { caseId } = await seedTestCase(s);
      const runId = await queueCaseRun([caseId]);
      await failTestExtractionJob(s.ctx, { target: "case_batch", id: runId, batch: 0 });
      expect((await resultsOf(runId)).map((r) => [r.status, r.error])).toEqual([["error", "job_failed"]]);
      expect(await runOf(runId)).toMatchObject({ status: "done" });
      // The handler's final-failure hook does the same.
      const other = await queueCaseRun([caseId]);
      const [job] = (await toolJobs()).filter((row) => (row.payload as { id?: string }).id === other);
      await jobHandlers.run_test_extraction.onFinalFailure!(s.ctx, {
        id: job!.id,
        kind: "run_test_extraction",
        payload: job!.payload as JobPayload,
        runAt: job!.runAt,
        attempts: TEST_TOOLS.jobMaxAttempts,
        maxAttempts: TEST_TOOLS.jobMaxAttempts,
        dedupeKey: job!.dedupeKey,
      });
      expect((await resultsOf(other)).map((r) => [r.status, r.error])).toEqual([["error", "job_failed"]]);
    });

    it("can be called only in the test environment", async () => {
      const elsewhere = { ...s.ctx, config: { ...s.ctx.config, staging: null } };
      await expect(runTestExtractionJob(elsewhere, { target: "experiments", id: randomUUID() })).rejects.toMatchObject({ code: "not_found" });
      await expect(failTestExtractionJob(elsewhere, { target: "experiments", id: randomUUID() })).rejects.toMatchObject({ code: "not_found" });
    });
  });
});
