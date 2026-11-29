import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { testInterviewSteps } from "@/server/db/schema";
import { readState } from "@/server/interview/engine";
import { startInterview, submitAnswer } from "@/server/interview/service";
import type { LlmJsonResult } from "@/server/llm/types";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { interviewOf, makeChatLink, type AiTestContext } from "../staging/ai-support";
import { transcriptOf } from "./helpers";

/**
 * Decision 5 in the interview: when the model provider refuses the app's setup (a config error), a
 * retry can't succeed and would be one more counted call, so the turn makes one call, the script asks
 * its question at once, and the failure is logged as an error naming the problem. The responder sees
 * what any failed call gives: the script's question, and nothing else in the result.
 */

const REFUSED: LlmJsonResult = {
  ok: false,
  reason: "config_error",
  configProblem: "model_not_found",
  httpStatus: 404,
  latencyMs: 30,
  detail: "NotFoundError:404",
};

async function answerOnce(t: AiTestContext) {
  const link = await makeChatLink(t);
  await startInterview(t.ctx, link.participants);
  t.llm.calls.length = 0;
  t.llm.setHandler("interview_turn", () => REFUSED);
  const result = await submitAnswer(t.ctx, link.participants, "The walk by the river");
  return { link, result, interview: await interviewOf(t, link.requestId) };
}

describe("a config error in an interview turn", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset();
  });
  afterAll(async () => {
    await t.close();
  });

  it("makes one call, with no retry, and asks the script's question at once", async () => {
    const { result, interview } = await answerOnce(t);
    expect(t.llm.calls.filter((call) => call.purpose === "interview_turn")).toHaveLength(1);
    const asked = transcriptOf(t, interview).entries.at(-1)!;
    expect(asked).toMatchObject({ role: "interviewer", kind: "question", topic: 2, fixed: true });
    expect(result).toEqual({ messages: [{ role: "interviewer", text: asked.text }], ended: false, endKind: null });
    // One failed attempt for the turn, not two.
    expect(readState(interview.state).modelFailures).toBe(1);
  });

  it("returns exactly the turn's result fields, which the responder's browser gets as they are", async () => {
    const { result } = await answerOnce(t);
    expect(Object.keys(result).sort()).toEqual(["endKind", "ended", "messages"]);
    expect(result.messages.every((message) => Object.keys(message).sort().join() === "role,text")).toBe(true);
  });

  it("logs an error naming the problem and the provider's status, with ids and codes only", async () => {
    const { interview } = await answerOnce(t);
    expect(t.logger.entries.filter((entry) => entry.event === "interview_model_failed")).toEqual([
      {
        level: "error",
        event: "interview_model_failed",
        fields: { interview_id: interview.id, attempt: 1, reason: "config_error", config_problem: "model_not_found", provider_status: 404, latency_ms: 30 },
      },
    ]);
  });

  it("still retries any other failure once, at warning level, as before", async () => {
    const link = await makeChatLink(t);
    await startInterview(t.ctx, link.participants);
    t.llm.setHandler("interview_turn", () => ({ ok: false, reason: "provider_error", latencyMs: 5, detail: "InternalServerError:500", httpStatus: 500 }));
    await submitAnswer(t.ctx, link.participants, "The walk by the river");
    const failures = t.logger.entries.filter((entry) => entry.event === "interview_model_failed");
    expect(failures.map((entry) => [entry.level, entry.fields.attempt, entry.fields.reason, entry.fields.cause])).toEqual([
      ["warn", 1, "provider_error", "InternalServerError:500"],
      ["warn", 2, "provider_error", "InternalServerError:500"],
    ]);
    expect(readState((await interviewOf(t, link.requestId)).state).modelFailures).toBe(2);
  });

  it("records no step outside the test environment, where there is no recorder", async () => {
    await answerOnce(t);
    expect(t.ctx.testRecorder).toBeUndefined();
    expect(await t.ctx.db.select().from(testInterviewSteps)).toEqual([]);
  });
});

describe("a config error in an interview turn, in the test environment", () => {
  let s: StagingTestContext;
  beforeAll(async () => {
    s = await createStagingTestContext();
  });
  beforeEach(async () => {
    await s.reset();
  });
  afterAll(async () => {
    await s.close();
  });

  it("records the line as the script's question, replacing a failed model, with the config error as its one attempt", async () => {
    const { result, interview } = await answerOnce(s);
    const steps = await s.ctx.db.select().from(testInterviewSteps).where(eq(testInterviewSteps.interviewId, interview.id));
    expect(steps).toHaveLength(1);
    const [step] = steps;
    // The opening, the first question, the answer: the script's question is the fourth line.
    expect(step).toMatchObject({ entryIndex: 3, decision: "script_question", replaced: "model_failed", repliesEnc: null });
    expect(step!.attempts).toEqual([
      { outcome: "config_error", problem: null, configProblem: "model_not_found", latencyMs: 30, servedModel: null, usage: null },
    ]);
    // The responder's result is the same as anywhere else.
    expect(Object.keys(result).sort()).toEqual(["endKind", "ended", "messages"]);
  });
});
