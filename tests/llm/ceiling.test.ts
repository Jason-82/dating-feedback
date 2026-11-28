import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "@/server/clock";
import type { Db } from "@/server/db/client";
import { jobs, llmCallCounters } from "@/server/db/schema";
import { readState } from "@/server/interview/engine";
import { startInterview, submitAnswer } from "@/server/interview/service";
import { enqueueJob } from "@/server/jobs/queue";
import { runCronTick, runDueJobs } from "@/server/jobs/runner";
import { callHourOf, nextCallHour, withHourlyCallCeiling } from "@/server/llm/ceiling";
import { createFakeLlm } from "@/server/llm/fake";
import type { LlmJsonRequest } from "@/server/llm/types";
import { createMemoryLogger } from "@/server/logger";
import { createTestContext, type TestContext } from "../helpers/context";
import { interviewRow, makeEndedInterview, reply } from "../extraction/helpers";
import { forwardModel, interviewCalls, interviewFor, makeInterviewLink, transcriptOf } from "../interview/helpers";

/**
 * The app-wide ceiling on model calls per clock hour (llm/ceiling.ts, around ctx.llm). Responder
 * budgets are per link and network, so without it someone with many IP addresses could multiply
 * model calls on one link. It is global: nothing about it depends on any link.
 */
const MAX = 3;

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
    t.llm.setHandler("extraction", undefined);
  });
  afterAll(async () => {
    await t.close();
  });

  async function counters() {
    return t.ctx.db.select().from(llmCallCounters).orderBy(llmCallCounters.hour);
  }

  describe("the counter", () => {
    it(`lets ${MAX} calls an hour through to the provider, then answers over_budget without calling it`, async () => {
      const results = [];
      for (let i = 0; i < MAX + 2; i += 1) results.push(await t.ctx.llm.completeJson(request()));
      expect(results.slice(0, MAX).every((result) => result.ok)).toBe(true);
      expect(results.slice(MAX)).toEqual([
        { ok: false, reason: "over_budget", latencyMs: 0 },
        { ok: false, reason: "over_budget", latencyMs: 0 },
      ]);
      expect(t.llm.calls).toHaveLength(MAX);
      // An hour and a count: nothing about any link, requester or call.
      expect(await counters()).toEqual([{ hour: new Date("2026-11-02T15:00:00.000Z"), calls: MAX }]);
    });

    it("counts every purpose against the same hour", async () => {
      await t.ctx.llm.completeJson(request("interview_turn"));
      await t.ctx.llm.completeJson(request("extraction"));
      expect(await counters()).toEqual([{ hour: new Date("2026-11-02T15:00:00.000Z"), calls: 2 }]);
    });

    it("logs one warning, with counts only, in each hour the ceiling is reached", async () => {
      for (let i = 0; i < MAX + 3; i += 1) await t.ctx.llm.completeJson(request());
      const warnings = () => t.logger.entries.filter((entry) => entry.event === "llm_call_ceiling_reached");
      expect(warnings()).toEqual([{ level: "warn", event: "llm_call_ceiling_reached", fields: { calls: MAX, max_calls_per_hour: MAX } }]);

      t.clock.set("2026-11-02T16:00:00.000Z");
      for (let i = 0; i < MAX + 3; i += 1) await t.ctx.llm.completeJson(request());
      expect(warnings()).toHaveLength(2);
    });

    it("starts each clock hour afresh, at the hour's first millisecond", async () => {
      for (let i = 0; i < MAX; i += 1) await t.ctx.llm.completeJson(request());
      t.clock.set("2026-11-02T15:59:59.999Z");
      expect(await t.ctx.llm.completeJson(request())).toMatchObject({ ok: false, reason: "over_budget" });
      t.clock.set("2026-11-02T16:00:00.000Z");
      expect(await t.ctx.llm.completeJson(request())).toMatchObject({ ok: true });
      expect(await counters()).toEqual([
        { hour: new Date("2026-11-02T15:00:00.000Z"), calls: MAX },
        { hour: new Date("2026-11-02T16:00:00.000Z"), calls: 1 },
      ]);
      expect(callHourOf(new Date("2026-11-02T16:59:59.999Z"))).toEqual(new Date("2026-11-02T16:00:00.000Z"));
      expect(nextCallHour(new Date("2026-11-02T16:00:00.000Z"))).toEqual(new Date("2026-11-02T17:00:00.000Z"));
    });

    it("never lets concurrent calls take more than the ceiling between them", async () => {
      const results = await Promise.all(Array.from({ length: MAX * 4 }, () => t.ctx.llm.completeJson(request())));
      expect(results.filter((result) => result.ok)).toHaveLength(MAX);
      expect(t.llm.calls).toHaveLength(MAX);
      expect(await counters()).toEqual([{ hour: new Date("2026-11-02T15:00:00.000Z"), calls: MAX }]);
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

  describe("an interview over the ceiling", () => {
    it("asks the script's fixed question at once, as for a failed call, without reaching the provider", async () => {
      // Near the end of an hour, so the next one starts within the chat's 10 minutes.
      t.clock.set("2026-11-02T15:57:00.000Z");
      t.llm.setHandler("interview_turn", forwardModel);
      const { p } = await makeInterviewLink(t);
      await startInterview(t.ctx, p);
      // Every call this hour but one is already taken (by anyone: the count is app-wide).
      await t.ctx.db.insert(llmCallCounters).values({ hour: callHourOf(t.clock.now()), calls: MAX - 1 });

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
  });
});
