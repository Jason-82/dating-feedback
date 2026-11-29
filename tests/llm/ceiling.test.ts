import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "@/server/clock";
import type { Db } from "@/server/db/client";
import { jobs, llmCallCounters } from "@/server/db/schema";
import { readState } from "@/server/interview/engine";
import { startInterview, submitAnswer } from "@/server/interview/service";
import { enqueueJob } from "@/server/jobs/queue";
import { runCronTick, runDueJobs } from "@/server/jobs/runner";
import { callHourOf, callLimitFor, nextCallHour, withHourlyCallCeiling } from "@/server/llm/ceiling";
import { createFakeLlm } from "@/server/llm/fake";
import type { LlmJsonRequest } from "@/server/llm/types";
import { createMemoryLogger } from "@/server/logger";
import { INTERVIEW_CALL_SHARE_PERCENT, TEST_TOOL_LLM_PURPOSES, TEST_TOOLS } from "@/lib/domain";
import { MIN_LLM_CALLS_PER_HOUR } from "@/server/config";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { interviewItems, interviewRow, makeEndedInterview, reply } from "../extraction/helpers";
import { forwardModel, interviewCalls, interviewFor, makeInterviewLink, transcriptOf } from "../interview/helpers";

/**
 * The app-wide ceiling on model calls per clock hour (llm/ceiling.ts, around ctx.llm). Responder
 * budgets are per link and network, so without it someone with many IP addresses could multiply
 * model calls on one link. It is global: nothing about it depends on any link. Interview turns, which
 * anyone holding a link can drive, may take only their share of each hour, so extraction always has
 * calls left.
 */
const MAX = 3;
/** Interview turns' share of the hour: 80% of 3, rounded down. */
const INTERVIEW_MAX = 2;
const HOUR = new Date("2026-11-02T15:00:00.000Z");

function request(purpose: LlmJsonRequest["purpose"] = "interview_turn"): LlmJsonRequest {
  return { purpose, model: "m", system: "s", messages: [{ role: "user", content: "u" }], jsonSchema: {}, maxTokens: 10, effort: "low", timeoutMs: 1000 };
}

describe("hourly model-call ceiling", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext({ env: { LLM_MAX_CALLS_PER_HOUR: String(MAX) } });
  });
  beforeEach(async () => {
    await t.reset("2026-11-02T15:30:00.000Z");
    t.llm.setHandler("interview_turn", () => '{"ok":true}');
    t.llm.setHandler("extraction", () => '{"ok":true}');
  });
  afterAll(async () => {
    await t.close();
  });

  async function counters() {
    return t.ctx.db.select().from(llmCallCounters).orderBy(llmCallCounters.hour);
  }

  async function okCount(purpose: LlmJsonRequest["purpose"], tries: number): Promise<number> {
    let ok = 0;
    for (let i = 0; i < tries; i += 1) if ((await t.ctx.llm.completeJson(request(purpose))).ok) ok += 1;
    return ok;
  }

  describe("each purpose's limit", () => {
    it(`gives interview turns ${INTERVIEW_CALL_SHARE_PERCENT}% of the hour, rounded down and at least one call, and extraction all of it`, () => {
      expect(INTERVIEW_CALL_SHARE_PERCENT).toBe(80);
      expect(callLimitFor("interview_turn", MAX)).toBe(INTERVIEW_MAX);
      expect(callLimitFor("interview_turn", 2000)).toBe(1600);
      expect(callLimitFor("interview_turn", 2)).toBe(1);
      expect(callLimitFor("interview_turn", 1)).toBe(1);
      expect(callLimitFor("extraction", MAX)).toBe(MAX);
      expect(callLimitFor("extraction", 2000)).toBe(2000);
    });

    it(`leaves extraction at least one call an hour for every ceiling config allows (${MIN_LLM_CALLS_PER_HOUR} and up)`, () => {
      for (let ceiling = MIN_LLM_CALLS_PER_HOUR; ceiling <= 3000; ceiling += 1) {
        expect(callLimitFor("interview_turn", ceiling), String(ceiling)).toBeLessThan(callLimitFor("extraction", ceiling));
      }
    });
  });

  describe("the counter", () => {
    it(`lets extraction use all ${MAX} of an hour's calls, then answers over_budget without calling the provider`, async () => {
      const results = [];
      for (let i = 0; i < MAX + 2; i += 1) results.push(await t.ctx.llm.completeJson(request("extraction")));
      expect(results.slice(0, MAX).every((result) => result.ok)).toBe(true);
      expect(results.slice(MAX)).toEqual([
        { ok: false, reason: "over_budget", latencyMs: 0 },
        { ok: false, reason: "over_budget", latencyMs: 0 },
      ]);
      expect(t.llm.calls).toHaveLength(MAX);
      // An hour and a count: nothing about any link, requester or call.
      expect(await counters()).toEqual([{ hour: HOUR, calls: MAX }]);
    });

    it(`stops interview turns at their share (${INTERVIEW_MAX} of ${MAX}), while extraction still gets the hour's last call`, async () => {
      const turns = [];
      for (let i = 0; i < MAX; i += 1) turns.push(await t.ctx.llm.completeJson(request("interview_turn")));
      expect(turns.map((result) => result.ok)).toEqual([true, true, false]);
      expect(turns[INTERVIEW_MAX]).toEqual({ ok: false, reason: "over_budget", latencyMs: 0 });

      expect(await t.ctx.llm.completeJson(request("extraction"))).toMatchObject({ ok: true });
      // Now the whole ceiling is taken: nothing gets through, extraction included.
      expect(await t.ctx.llm.completeJson(request("extraction"))).toEqual({ ok: false, reason: "over_budget", latencyMs: 0 });
      expect(await t.ctx.llm.completeJson(request("interview_turn"))).toEqual({ ok: false, reason: "over_budget", latencyMs: 0 });
      expect(t.llm.calls.map((call) => call.purpose)).toEqual(["interview_turn", "interview_turn", "extraction"]);
      expect(await counters()).toEqual([{ hour: HOUR, calls: MAX }]);
    });

    it("counts every purpose against the same hour", async () => {
      await t.ctx.llm.completeJson(request("interview_turn"));
      await t.ctx.llm.completeJson(request("extraction"));
      expect(await counters()).toEqual([{ hour: HOUR, calls: 2 }]);
    });

    it("counts extraction's calls towards the interview share too, so the ceiling caps all calls together", async () => {
      expect(await okCount("extraction", INTERVIEW_MAX)).toBe(INTERVIEW_MAX);
      expect(await t.ctx.llm.completeJson(request("interview_turn"))).toMatchObject({ ok: false, reason: "over_budget" });
      expect(await okCount("extraction", MAX)).toBe(MAX - INTERVIEW_MAX);
    });

    it("logs one warning per limit each hour, naming the purpose it stops, with counts only", async () => {
      await okCount("interview_turn", MAX + 2);
      await okCount("extraction", MAX);
      const warnings = () => t.logger.entries.filter((entry) => entry.event === "llm_call_ceiling_reached");
      expect(warnings()).toEqual([
        { level: "warn", event: "llm_call_ceiling_reached", fields: { purpose: "interview_turn", calls: INTERVIEW_MAX, max_calls_per_hour: MAX } },
        { level: "warn", event: "llm_call_ceiling_reached", fields: { purpose: "extraction", calls: MAX, max_calls_per_hour: MAX } },
      ]);

      // The next hour warns afresh, once per limit, even when extraction's calls are what reach the
      // interview share.
      t.clock.set("2026-11-02T16:00:00.000Z");
      await okCount("extraction", MAX + 2);
      await okCount("interview_turn", 2);
      expect(warnings().slice(2).map((entry) => entry.fields)).toEqual([
        { purpose: "interview_turn", calls: INTERVIEW_MAX, max_calls_per_hour: MAX },
        { purpose: "extraction", calls: MAX, max_calls_per_hour: MAX },
      ]);
    });

    it("starts each clock hour afresh, at the hour's first millisecond", async () => {
      for (let i = 0; i < MAX; i += 1) await t.ctx.llm.completeJson(request("extraction"));
      t.clock.set("2026-11-02T15:59:59.999Z");
      expect(await t.ctx.llm.completeJson(request("extraction"))).toMatchObject({ ok: false, reason: "over_budget" });
      t.clock.set("2026-11-02T16:00:00.000Z");
      expect(await t.ctx.llm.completeJson(request("extraction"))).toMatchObject({ ok: true });
      expect(await counters()).toEqual([
        { hour: HOUR, calls: MAX },
        { hour: new Date("2026-11-02T16:00:00.000Z"), calls: 1 },
      ]);
      expect(callHourOf(new Date("2026-11-02T16:59:59.999Z"))).toEqual(new Date("2026-11-02T16:00:00.000Z"));
      expect(nextCallHour(new Date("2026-11-02T16:00:00.000Z"))).toEqual(new Date("2026-11-02T17:00:00.000Z"));
    });

    it("never lets concurrent calls take more than their limits between them", async () => {
      const turns = await Promise.all(Array.from({ length: MAX * 4 }, () => t.ctx.llm.completeJson(request("interview_turn"))));
      expect(turns.filter((result) => result.ok)).toHaveLength(INTERVIEW_MAX);
      const extractions = await Promise.all(Array.from({ length: MAX * 4 }, () => t.ctx.llm.completeJson(request("extraction"))));
      expect(extractions.filter((result) => result.ok)).toHaveLength(MAX - INTERVIEW_MAX);
      expect(t.llm.calls).toHaveLength(MAX);
      expect(await counters()).toEqual([{ hour: HOUR, calls: MAX }]);
    });

    it("never lets concurrent calls of both purposes, interleaved, take more than the ceiling or interviews more than their share", async () => {
      const purposes = Array.from({ length: MAX * 8 }, (_, i): LlmJsonRequest["purpose"] => (i % 2 === 0 ? "interview_turn" : "extraction"));
      const results = await Promise.all(purposes.map((purpose) => t.ctx.llm.completeJson(request(purpose))));
      expect(results.filter((result) => result.ok)).toHaveLength(MAX);
      expect(t.llm.calls.filter((call) => call.purpose === "interview_turn").length).toBeLessThanOrEqual(INTERVIEW_MAX);
      expect(await counters()).toEqual([{ hour: HOUR, calls: MAX }]);
    });

    it("makes no call when it can't count one, and reports a provider error", async () => {
      const provider = createFakeLlm({ interview_turn: () => "{}" });
      const logger = createMemoryLogger();
      const brokenDb = {
        insert: () => {
          throw new Error("connection refused");
        },
      } as unknown as Db;
      const llm = withHourlyCallCeiling(provider, { db: brokenDb, clock: t.clock, logger, maxCallsPerHour: MAX });
      expect(await llm.completeJson(request())).toEqual({ ok: false, reason: "provider_error", latencyMs: 0, detail: "call_count_failed" });
      expect(provider.calls).toHaveLength(0);
      expect(logger.entries).toEqual([{ level: "warn", event: "llm_call_count_failed", fields: { error_name: "Error" } }]);
    });

    it("keeps a week of hourly counts, which the job tick then deletes", async () => {
      await t.ctx.llm.completeJson(request());
      t.clock.advance(7 * DAY_MS);
      await runCronTick(t.ctx, { handlers: {} });
      expect(await counters()).toHaveLength(1);
      t.clock.advance(HOUR_MS);
      await runCronTick(t.ctx, { handlers: {} });
      expect(await counters()).toEqual([]);
    });
  });

  describe("an interview over its share", () => {
    it("asks the script's fixed question at once, as for a failed call, without reaching the provider", async () => {
      // Near the end of an hour, so the next one starts within the chat's 10 minutes.
      t.clock.set("2026-11-02T15:57:00.000Z");
      t.llm.setHandler("interview_turn", forwardModel);
      const { p } = await makeInterviewLink(t);
      await startInterview(t.ctx, p);
      // Every call interview turns may take this hour but one is already taken (by anyone: the count is app-wide).
      await t.ctx.db.insert(llmCallCounters).values({ hour: callHourOf(t.clock.now()), calls: INTERVIEW_MAX - 1 });

      const answered = await submitAnswer(t.ctx, p, "The walk by the river");
      expect(answered.messages).toEqual([{ role: "interviewer", text: "Model question for topic 2?" }]);
      expect(interviewCalls(t)).toHaveLength(1);

      const fallback = await submitAnswer(t.ctx, p, "Early on, when we sat down");
      expect(interviewCalls(t)).toHaveLength(1);
      const row = await interviewFor(t, p.requestId);
      const asked = transcriptOf(t, row).entries.at(-1);
      expect(asked).toMatchObject({ role: "interviewer", kind: "question", topic: 3, fixed: true });
      expect(fallback).toEqual({ messages: [{ role: "interviewer", text: asked?.text }], ended: false, endKind: null });
      // One attempt: a retry couldn't get through before the hour ends.
      expect(readState(row.state).modelFailures).toBe(1);
      expect(t.logger.entries.filter((entry) => entry.event === "interview_model_failed")).toEqual([
        expect.objectContaining({ fields: expect.objectContaining({ reason: "over_budget", attempt: 1 }) }),
      ]);
      // The hour's last call is still there, kept for extraction.
      expect(await counters()).toEqual([{ hour: HOUR, calls: INTERVIEW_MAX }]);

      // The next hour, the model is back.
      t.clock.set("2026-11-02T16:00:00.000Z");
      expect(await submitAnswer(t.ctx, p, "It stayed the same")).toEqual({
        messages: [{ role: "interviewer", text: "Model question for topic 4?" }],
        ended: false,
        endKind: null,
      });
    });
  });

  describe("extraction over the ceiling", () => {
    async function jobRow(id: string) {
      const [row] = await t.ctx.db.select().from(jobs).where(eq(jobs.id, id));
      return row!;
    }

    it("defers its job to the next hour without using up an attempt, then runs it", async () => {
      t.llm.setHandler("extraction", () => reply());
      const fx = await makeEndedInterview(t);
      const { id } = await enqueueJob(t.ctx, { kind: "extract_interview", payload: { interviewId: fx.interviewId }, maxAttempts: 1 });
      await t.ctx.db.insert(llmCallCounters).values({ hour: callHourOf(t.clock.now()), calls: MAX });

      expect(await runDueJobs(t.ctx)).toEqual({ claimed: 1, done: 0, retried: 0, failed: 0, deferred: 1 });
      expect(await jobRow(id)).toMatchObject({ status: "queued", attempts: 0, runAt: new Date("2026-11-02T16:00:00.000Z"), lockedAt: null, lastError: null });
      expect(t.llm.calls.filter((call) => call.purpose === "extraction")).toHaveLength(0);
      expect((await interviewRow(t, fx.interviewId)).extractionStatus).toBe("queued");

      // Still within the hour: not due. At the next hour it runs, on its one attempt.
      t.clock.advance(29 * MINUTE_MS);
      expect((await runDueJobs(t.ctx)).claimed).toBe(0);
      t.clock.set("2026-11-02T16:00:00.000Z");
      expect(await runDueJobs(t.ctx)).toEqual({ claimed: 1, done: 1, retried: 0, failed: 0, deferred: 0 });
      expect(await jobRow(id)).toMatchObject({ status: "done", attempts: 1 });
      expect((await interviewRow(t, fx.interviewId)).extractionStatus).toBe("done");
    });

    it("defers however many hours the ceiling holds, never failing the job", async () => {
      t.llm.setHandler("extraction", () => reply());
      const fx = await makeEndedInterview(t);
      const { id } = await enqueueJob(t.ctx, { kind: "extract_interview", payload: { interviewId: fx.interviewId }, maxAttempts: 1 });
      for (const at of ["2026-11-02T15:30:00.000Z", "2026-11-02T16:00:00.000Z", "2026-11-02T17:00:00.000Z"]) {
        t.clock.set(at);
        await t.ctx.db.insert(llmCallCounters).values({ hour: callHourOf(t.clock.now()), calls: MAX });
        expect((await runDueJobs(t.ctx)).deferred).toBe(1);
      }
      expect(await jobRow(id)).toMatchObject({ status: "queued", attempts: 0, runAt: new Date("2026-11-02T18:00:00.000Z") });
      t.clock.set("2026-11-02T18:00:00.000Z");
      expect((await runDueJobs(t.ctx)).done).toBe(1);
    });

    it("is never starved by interview traffic: with interviews taking all they may every hour, it runs in the first", async () => {
      t.llm.setHandler("extraction", () => reply());
      const fx = await makeEndedInterview(t);
      const { id } = await enqueueJob(t.ctx, { kind: "extract_interview", payload: { interviewId: fx.interviewId } });

      // Before each hour's tick, interview turns elsewhere in the app take every call they may (by
      // anyone with a link: the count can't tell). Before the fix they took the whole hour, every
      // hour, until the transcript was deleted at 14 days and the interview was skipped uncoded.
      let hours = 0;
      const start = t.clock.now().getTime();
      for (let at = start; at < start + 14 * DAY_MS && (await jobRow(id)).status !== "done"; at += HOUR_MS) {
        t.clock.set(new Date(at));
        expect(await okCount("interview_turn", MAX * 4)).toBe(INTERVIEW_MAX);
        expect((await runCronTick(t.ctx)).deferred).toBe(0);
        hours += 1;
      }

      expect(hours).toBe(1);
      expect(await jobRow(id)).toMatchObject({ status: "done", attempts: 1 });
      expect((await interviewRow(t, fx.interviewId)).extractionStatus).toBe("done");
      expect(await interviewItems(t, fx.interviewId)).toHaveLength(1);
      expect(t.llm.calls.filter((call) => call.purpose === "extraction")).toHaveLength(1);
      expect(await counters()).toEqual([{ hour: HOUR, calls: MAX }]);
    });
  });
});

/**
 * The test environment's AI testing tools (re-runs, test-case runs, model checks) take their share of
 * the same hourly count there, and get no calls at all anywhere else (final design 3.4, guardrail G6).
 */
describe("the AI testing tools' share of the ceiling", () => {
  const TOOLS_MAX = 4;
  /** Half of 4. */
  const TOOLS_SHARE = 2;

  it(`is ${TEST_TOOLS.callSharePercent}% of the hour, rounded down and at least one call, where they are allowed, and none elsewhere`, () => {
    expect(TEST_TOOLS.callSharePercent).toBe(50);
    for (const purpose of TEST_TOOL_LLM_PURPOSES) {
      expect(callLimitFor(purpose, TOOLS_MAX, { testToolsAllowed: true })).toBe(TOOLS_SHARE);
      expect(callLimitFor(purpose, 2000, { testToolsAllowed: true })).toBe(1000);
      expect(callLimitFor(purpose, 3, { testToolsAllowed: true })).toBe(1);
      expect(callLimitFor(purpose, 2000)).toBe(0);
      expect(callLimitFor(purpose, 2000, { testToolsAllowed: false })).toBe(0);
    }
    // Production's limits don't depend on the option.
    for (const testToolsAllowed of [true, false]) {
      expect(callLimitFor("interview_turn", 2000, { testToolsAllowed })).toBe(1600);
      expect(callLimitFor("extraction", 2000, { testToolsAllowed })).toBe(2000);
    }
  });

  describe("in the test environment", () => {
    let s: StagingTestContext;
    beforeAll(async () => {
      s = await createStagingTestContext({ env: { LLM_MAX_CALLS_PER_HOUR: String(TOOLS_MAX) } });
    });
    beforeEach(async () => {
      await s.reset("2026-11-02T15:30:00.000Z");
      for (const purpose of ["extraction_experiment", "model_check", "extraction"] as const) s.llm.setHandler(purpose, () => '{"ok":true}');
    });
    afterAll(async () => {
      await s.close();
    });

    it("lets re-runs and model checks take their share between them, from the same count, leaving production the rest", async () => {
      const results = [];
      for (const purpose of ["extraction_experiment", "model_check", "extraction_experiment", "model_check"] as const) {
        results.push(await s.ctx.llm.completeJson(request(purpose)));
      }
      expect(results.map((result) => result.ok)).toEqual([true, true, false, false]);
      expect(results[2]).toEqual({ ok: false, reason: "over_budget", latencyMs: 0 });
      // Extraction still gets the rest of the hour.
      expect((await s.ctx.llm.completeJson(request("extraction"))).ok).toBe(true);
      expect((await s.ctx.llm.completeJson(request("extraction"))).ok).toBe(true);
      expect((await s.ctx.llm.completeJson(request("extraction"))).ok).toBe(false);
      expect(s.llm.calls.map((call) => call.purpose)).toEqual(["extraction_experiment", "model_check", "extraction", "extraction"]);
      const [row] = await s.ctx.db.select().from(llmCallCounters);
      expect(row?.calls).toBe(TOOLS_MAX);
    });

    it("warns once when the tools' share is reached, as for production's limits", async () => {
      for (let i = 0; i < TOOLS_SHARE + 1; i += 1) await s.ctx.llm.completeJson(request("extraction_experiment"));
      const warned = s.logger.entries.filter((entry) => entry.event === "llm_call_ceiling_reached").map((entry) => entry.fields);
      // Both tool purposes share one limit, so the call that reaches it warns for each.
      expect(warned).toEqual([
        { purpose: "extraction_experiment", calls: TOOLS_SHARE, max_calls_per_hour: TOOLS_MAX },
        { purpose: "model_check", calls: TOOLS_SHARE, max_calls_per_hour: TOOLS_MAX },
      ]);
    });
  });

  describe("everywhere else", () => {
    let t: TestContext;
    beforeAll(async () => {
      t = await createTestContext({ env: { LLM_MAX_CALLS_PER_HOUR: String(TOOLS_MAX) } });
    });
    beforeEach(async () => {
      await t.reset("2026-11-02T15:30:00.000Z");
      for (const purpose of TEST_TOOL_LLM_PURPOSES) t.llm.setHandler(purpose, () => '{"ok":true}');
    });
    afterAll(async () => {
      await t.close();
    });

    it("refuses every test-tool call as over_budget, before counting it or calling the provider, even on a fresh hour", async () => {
      for (const purpose of TEST_TOOL_LLM_PURPOSES) {
        expect(await t.ctx.llm.completeJson(request(purpose))).toEqual({ ok: false, reason: "over_budget", latencyMs: 0 });
      }
      expect(t.llm.calls).toEqual([]);
      // No hour's row was opened, so production's count is untouched.
      expect(await t.ctx.db.select().from(llmCallCounters)).toEqual([]);
      expect(t.logger.entries.filter((entry) => entry.event === "llm_call_ceiling_reached")).toEqual([]);
    });

    it("leaves production's limits and warnings as they were", async () => {
      t.llm.setHandler("interview_turn", () => '{"ok":true}');
      t.llm.setHandler("extraction", () => '{"ok":true}');
      const turns = [];
      for (let i = 0; i < TOOLS_MAX; i += 1) turns.push((await t.ctx.llm.completeJson(request("interview_turn"))).ok);
      expect(turns).toEqual([true, true, true, false]);
      expect((await t.ctx.llm.completeJson(request("extraction"))).ok).toBe(true);
      expect(t.logger.entries.filter((entry) => entry.event === "llm_call_ceiling_reached").map((entry) => entry.fields)).toEqual([
        { purpose: "interview_turn", calls: 3, max_calls_per_hour: TOOLS_MAX },
        { purpose: "extraction", calls: TOOLS_MAX, max_calls_per_hour: TOOLS_MAX },
      ]);
    });
  });
});
