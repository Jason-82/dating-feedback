import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asc, eq, sql } from "drizzle-orm";
import { DAY_MS } from "@/server/clock";
import { interviews, llmCallCounters, testExtractionAttempts, testInterviewSteps, testLlmCalls, themeItems } from "@/server/db/schema";
import { extractionPromptFingerprint } from "@/server/extraction/prompt";
import { decryptTranscript } from "@/server/interview/transcript";
import { startInterview, stepDecisionOf, submitAnswer, type InterviewTurnResult } from "@/server/interview/service";
import { callHourOf } from "@/server/llm/ceiling";
import type { FakeHandler } from "@/server/llm/fake";
import type { LlmJsonRequest } from "@/server/llm/types";
import { offsetClockOf } from "@/server/staging";
import { openAttemptItems, openRawReply, openStepReplies } from "@/server/staging/ai/codecs";
import type { TestRecorder } from "@/server/test-recorder";
import { INTERVIEW_STEP_DECISIONS } from "@/lib/domain";
import { createStagingTestContext, type StagingTestContext } from "../helpers/context";
import {
  answerChat,
  extractionReply,
  interviewerReply,
  interviewOf,
  makeChatLink,
  scriptedInterviewer,
  type ChatLink,
} from "./ai-support";

/**
 * The test environment's recorder (src/server/staging/ai/recorder.ts): the content-free model-call
 * log, why each interviewer line after a model call is the AI's or the script's (with the AI's replies
 * the server didn't use, lead decision D-B), and every attempt of the app's own extraction. Recording
 * never changes what happens: a recorder that fails leaves every turn and every stored theme as it was.
 */

const REJECTED_SENTINEL = "SENTINEL-REPLY-THE-SERVER-DID-NOT-USE";

function request(purpose: LlmJsonRequest["purpose"], model = "asked-model"): LlmJsonRequest {
  return { purpose, model, system: "SYSTEM-SENTINEL", messages: [{ role: "user", content: "USER-SENTINEL" }], jsonSchema: {}, maxTokens: 10, effort: "medium", timeoutMs: 1000 };
}

describe("the model-call log", () => {
  let s: StagingTestContext;
  beforeAll(async () => {
    s = await createStagingTestContext({ env: { LLM_MAX_CALLS_PER_HOUR: "20" } });
  });
  beforeEach(async () => {
    await s.reset();
  });
  afterAll(async () => {
    await s.close();
  });

  const CALL_LOG_COLUMNS = [
    "cacheReadTokens",
    "cacheWriteTokens",
    "calledAt",
    "configProblem",
    "effort",
    "errorClass",
    "fallbackUsed",
    "httpStatus",
    "id",
    "inputTokens",
    "latencyMs",
    "model",
    "outcome",
    "outputTokens",
    "purpose",
    "servedModel",
  ];

  it("logs every call with its purpose, models, outcome and tokens, in real time, and nothing it said", async () => {
    // The test clock runs a week ahead: the log keeps real time all the same.
    offsetClockOf(s.ctx).adopt(7 * DAY_MS);
    s.llm.setHandler("model_check", () => ({
      ok: true,
      text: '{"ok":true,"said":"TEXT-SENTINEL"}',
      model: "served-model",
      latencyMs: 812.6,
      usage: { inputTokens: 40, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 30 },
      fallbackUsed: true,
    }));
    s.llm.setHandler("extraction", () => ({
      ok: false,
      reason: "config_error",
      configProblem: "billing",
      httpStatus: 402,
      latencyMs: 20,
      detail: "PaymentRequiredError:402 <SENTINEL detail with spaces>",
    }));
    await s.ctx.llm.completeJson(request("model_check"));
    await s.ctx.llm.completeJson(request("extraction"));

    const rows = await s.ctx.db.select().from(testLlmCalls).orderBy(asc(testLlmCalls.latencyMs));
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(CALL_LOG_COLUMNS);
    expect(rows[0]).toMatchObject({
      purpose: "extraction",
      model: "asked-model",
      servedModel: null,
      effort: "medium",
      outcome: "config_error",
      configProblem: "billing",
      httpStatus: 402,
      errorClass: "PaymentRequiredError:402SENTINELdetailwithspaces",
      fallbackUsed: false,
      latencyMs: 20,
      inputTokens: null,
      outputTokens: null,
      calledAt: s.clock.now(),
    });
    expect(rows[1]).toMatchObject({
      purpose: "model_check",
      servedModel: "served-model",
      outcome: "ok",
      configProblem: null,
      errorClass: null,
      fallbackUsed: true,
      latencyMs: 813,
      inputTokens: 40,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 30,
      calledAt: s.clock.now(),
    });
    const stored = JSON.stringify(rows);
    for (const sentinel of ["TEXT-SENTINEL", "SYSTEM-SENTINEL", "USER-SENTINEL", " "]) expect(stored).not.toContain(sentinel);
  });

  it("logs a call the hourly ceiling refused too, with no provider call", async () => {
    await s.ctx.db.insert(llmCallCounters).values({ hour: callHourOf(s.ctx.clock.now()), calls: 20 });
    s.llm.setHandler("interview_turn", () => "{}");
    expect(await s.ctx.llm.completeJson(request("interview_turn"))).toEqual({ ok: false, reason: "over_budget", latencyMs: 0 });
    expect(s.llm.calls).toEqual([]);
    const [row] = await s.ctx.db.select().from(testLlmCalls);
    expect(row).toMatchObject({ purpose: "interview_turn", outcome: "over_budget", latencyMs: 0, httpStatus: null, inputTokens: null });
  });

  it("returns the result as it came when the log can't be written, and says so with the error's class only", async () => {
    s.llm.setHandler("model_check", () => "{}");
    const failing = await createStagingTestContext();
    try {
      failing.llm.setHandler("model_check", () => '{"fine":true}');
      // The log's table is gone: its insert fails.
      await failing.ctx.db.execute(sql.raw("drop table test_llm_calls"));
      expect(await failing.ctx.llm.completeJson(request("model_check"))).toMatchObject({ ok: true, text: '{"fine":true}' });
      expect(failing.logger.entries.filter((entry) => entry.event === "test_call_log_failed")).toEqual([
        { level: "warn", event: "test_call_log_failed", fields: expect.objectContaining({ error_name: expect.any(String) }) },
      ]);
    } finally {
      await failing.close();
    }
  });
});

describe("why each interviewer line is the AI's or the script's", () => {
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

  async function startedChat(): Promise<ChatLink> {
    const link = await makeChatLink(s);
    await startInterview(s.ctx, link.participants);
    return link;
  }

  async function turn(link: ChatLink, handler: FakeHandler, answer = "The walk by the river"): Promise<InterviewTurnResult> {
    s.llm.setHandler("interview_turn", handler);
    return submitAnswer(s.ctx, link.participants, answer);
  }

  async function stepsOf(link: ChatLink) {
    const interview = await interviewOf(s, link.requestId);
    const steps = await s.ctx.db.select().from(testInterviewSteps).where(eq(testInterviewSteps.interviewId, interview.id)).orderBy(asc(testInterviewSteps.entryIndex));
    const entries = decryptTranscript(s.ctx.crypto, interview.id, interview.transcriptEnc)?.entries ?? null;
    return { interview, steps, entries };
  }

  it("records the AI's question, its follow-up and its closing, each at the line it appended", async () => {
    const link = await startedChat();
    await turn(link, () => interviewerReply({ message: "What made it fun?", topic: 1, is_probe: true }));
    for (let i = 0; i < 6; i += 1) await turn(link, scriptedInterviewer);
    await turn(link, () => interviewerReply({ message: "Thanks!", topic: 7, end: true }));
    const { steps, entries } = await stepsOf(link);
    expect(steps.map((step) => [step.decision, step.replaced])).toEqual([
      ["ai_follow_up", null],
      ...Array.from({ length: 6 }, () => ["ai_question", null]),
      ["ai_closing", null],
    ]);
    for (const step of steps) {
      const line = entries![step.entryIndex]!;
      expect(line.role).toBe("interviewer");
      expect(line.kind).toBe(step.decision === "ai_closing" ? "closing" : "question");
      expect(step.attempts).toEqual([{ outcome: "ok", problem: null, configProblem: null, latencyMs: 0, servedModel: "fake:" + s.ctx.config.llm.interviewModel, usage: null }]);
      expect(step.repliesEnc).toBeNull();
    }
    expect(entries![steps[0]!.entryIndex]!.isProbe).toBe(true);
  });

  it("records the script's question for each rule that replaced a valid reply, keeping that reply encrypted (D-B)", async () => {
    const notAllowed = await startedChat();
    await turn(notAllowed, () => interviewerReply({ message: `A follow-up on another topic? ${REJECTED_SENTINEL}-1`, topic: 3, is_probe: true }));
    const notForward = await startedChat();
    const result = await turn(notForward, () => interviewerReply({ message: `Back to topic one? ${REJECTED_SENTINEL}-2`, topic: 1 }));

    const first = await stepsOf(notAllowed);
    const second = await stepsOf(notForward);
    expect(first.steps.map((step) => [step.decision, step.replaced])).toEqual([["script_question", "follow_up_not_allowed"]]);
    expect(second.steps.map((step) => [step.decision, step.replaced])).toEqual([["script_question", "topic_not_forward"]]);
    expect(first.entries![first.steps[0]!.entryIndex]).toMatchObject({ kind: "question", fixed: true });
    for (const [{ steps }, n] of [
      [first, 1],
      [second, 2],
    ] as const) {
      const step = steps[0]!;
      expect(step.repliesEnc).not.toBeNull();
      expect(step.repliesEnc).not.toContain(REJECTED_SENTINEL);
      expect(openStepReplies(s.ctx.crypto, step.id, step.repliesEnc)).toEqual([expect.stringContaining(`${REJECTED_SENTINEL}-${n}`)]);
      // Bound to its row: another step's id opens nothing.
      expect(openStepReplies(s.ctx.crypto, first.interview.id, step.repliesEnc)).toEqual({ unreadable: true });
    }
    // The responder got the script's question and nothing of the reply it replaced.
    expect(JSON.stringify(result)).not.toContain(REJECTED_SENTINEL);
    expect(Object.keys(result).sort()).toEqual(["endKind", "ended", "messages"]);
    expect(JSON.stringify(s.logger.entries)).not.toContain(REJECTED_SENTINEL);
  });

  it("records the script's question after two unusable replies, with each reply in attempt order and why it couldn't be used", async () => {
    const link = await startedChat();
    let calls = 0;
    const result = await turn(link, () => {
      calls += 1;
      return calls === 1
        ? interviewerReply({ message: `${REJECTED_SENTINEL}-long ${"word ".repeat(60)}`, topic: 2 })
        : `not json at all ${REJECTED_SENTINEL}-raw`;
    });
    const { steps, entries } = await stepsOf(link);
    expect(steps).toHaveLength(1);
    const [step] = steps;
    expect(step).toMatchObject({ decision: "script_question", replaced: "model_failed" });
    expect(entries![step!.entryIndex]).toMatchObject({ kind: "question", topic: 2, fixed: true });
    expect(step!.attempts.map((attempt) => [attempt.outcome, attempt.problem])).toEqual([
      ["invalid", "too_long"],
      ["invalid", "not_json"],
    ]);
    const replies = openStepReplies(s.ctx.crypto, step!.id, step!.repliesEnc) as string[];
    // The message of the reply that parsed; the raw text of the one that didn't.
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatch(new RegExp(`^${REJECTED_SENTINEL}-long`));
    expect(replies[1]).toBe(`not json at all ${REJECTED_SENTINEL}-raw`);
    expect(JSON.stringify(result)).not.toContain(REJECTED_SENTINEL);
    expect(JSON.stringify(s.logger.entries)).not.toContain(REJECTED_SENTINEL);
  });

  it("records the script's closing when the model fails after the last topic, and the AI's flag", async () => {
    const closing = await startedChat();
    for (let i = 0; i < 6; i += 1) await turn(closing, scriptedInterviewer);
    await turn(closing, () => "not json");
    const flagged = await startedChat();
    // An answer the keyword screen lets through, so the flag is the AI's own.
    await turn(flagged, () => interviewerReply({ message: "Thank you for telling me.", topic: 1, safety_flag: true }), "It was a strange evening");

    const closed = await stepsOf(closing);
    expect(closed.steps.at(-1)).toMatchObject({ decision: "script_closing", replaced: "model_failed" });
    expect(closed.entries![closed.steps.at(-1)!.entryIndex]!.kind).toBe("closing");
    const flag = await stepsOf(flagged);
    expect(flag.steps).toHaveLength(1);
    expect(flag.steps[0]).toMatchObject({ decision: "ai_flagged", replaced: null, repliesEnc: null });
    expect(flag.entries![flag.steps[0]!.entryIndex]!.kind).toBe("safety");
  });

  it("covers every decision the steps table allows, each from the step the engine chose", () => {
    const flags = { safety: false, selfHarm: true, minor: false };
    const decided = [
      stepDecisionOf({ kind: "question", topic: 2, isProbe: false, text: "?", fixed: false, replaced: null }),
      stepDecisionOf({ kind: "question", topic: 1, isProbe: true, text: "?", fixed: false, replaced: null }),
      stepDecisionOf({ kind: "question", topic: 2, isProbe: false, text: "?", fixed: true, replaced: "topic_not_forward" }),
      stepDecisionOf({ kind: "closing", replaced: null }),
      stepDecisionOf({ kind: "closing", replaced: "model_failed" }),
      stepDecisionOf({ kind: "flagged", flags }),
    ];
    expect(decided).toEqual(["ai_question", "ai_follow_up", "script_question", "ai_closing", "script_closing", "ai_flagged"]);
    expect([...decided].sort()).toEqual([...INTERVIEW_STEP_DECISIONS].sort());
  });

  it("records nothing for a turn the chat had moved past", async () => {
    const link = await startedChat();
    // While the model is writing, the responder taps End on another request.
    await turn(link, async () => {
      await s.ctx.db.update(interviews).set({ endedAt: s.ctx.clock.now(), endReason: "responder_done" }).where(eq(interviews.requestId, link.requestId));
      return interviewerReply({ message: "Next?", topic: 2 });
    });
    expect((await stepsOf(link)).steps).toEqual([]);
  });
});

describe("the app's own extraction, in the test environment", () => {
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

  it("records each attempt of one run: its outcome, the reply sealed, and what it kept and dropped", async () => {
    let calls = 0;
    const good = extractionReply({ themes: [{ code: "conversation.work_talk", polarity: "negative" }, { code: "planning.late", polarity: "negative", confidence: 0.2 }] });
    const chat = await answerChat(s, { extraction: () => (++calls === 1 ? "{ not json SENTINEL-RAW" : good) });
    const rows = await s.ctx.db.select().from(testExtractionAttempts).where(eq(testExtractionAttempts.interviewId, chat.interviewId)).orderBy(asc(testExtractionAttempts.attempt));
    expect(rows).toHaveLength(2);
    const [first, second] = rows;
    expect(first!.runId).toBe(second!.runId);
    for (const row of rows) {
      expect(row).toMatchObject({
        experimentId: null,
        model: s.ctx.config.llm.extractionModel,
        effort: s.ctx.config.llm.extractionEffort,
        extractionVersion: "extraction-v1",
        promptFingerprint: extractionPromptFingerprint(),
      });
      expect(row.promptChars).toBeGreaterThan(1000);
    }
    expect(first).toMatchObject({ attempt: 1, outcome: "not_json", keptCount: null, itemsEnc: null });
    expect(first!.rawReplyEnc).not.toContain("SENTINEL-RAW");
    expect(openRawReply(s.ctx.crypto, first!.id, first!.rawReplyEnc)).toBe("{ not json SENTINEL-RAW");
    expect(second).toMatchObject({ attempt: 2, outcome: "usable", safetyFlag: false, turningPointStage: "during", keptCount: 1, droppedCount: 1 });
    expect(openRawReply(s.ctx.crypto, second!.id, second!.rawReplyEnc)).toBe(good);
    expect(openAttemptItems(s.ctx.crypto, second!.id, second!.itemsEnc)).toMatchObject({
      kept: [{ index: 0, item: { code: "conversation.work_talk" } }],
      dropped: [{ index: 1, reason: "low_confidence" }],
    });
  });
});

describe("a recorder that fails", () => {
  let normal: StagingTestContext;
  let failing: StagingTestContext;
  const boom = async () => {
    throw new RangeError("a recorder fault with SENTINEL-CONTENT in its message");
  };
  const failingRecorder: TestRecorder = { interviewStep: boom, extractionAttempt: boom, purgeExpired: boom };

  beforeAll(async () => {
    normal = await createStagingTestContext();
    failing = await createStagingTestContext({ testRecorder: failingRecorder });
  });
  beforeEach(async () => {
    await normal.reset();
    await failing.reset();
  });
  afterAll(async () => {
    await normal.close();
    await failing.close();
  });

  async function storedThemes(s: StagingTestContext, interviewId: string) {
    const rows = await s.ctx.db.select().from(themeItems).where(eq(themeItems.interviewId, interviewId)).orderBy(asc(themeItems.code));
    return rows.map((row) => ({
      code: row.code,
      polarity: row.polarity,
      kind: row.kind,
      stage: row.stage,
      specificity: row.specificity,
      confidence: row.confidence,
      paraphrase: row.paraphraseEnc ? s.ctx.crypto.decrypt(row.paraphraseEnc, { table: "theme_items", column: "paraphrase", id: row.id }) : null,
    }));
  }

  it("leaves every turn's result and every stored theme as they are with a working one, and logs the fault by class only", async () => {
    const extraction = extractionReply({ themes: [{ code: "conversation.work_talk", polarity: "negative" }, { code: "positive.fun", polarity: "positive" }] });
    const a = await answerChat(normal, { extraction });
    const b = await answerChat(failing, { extraction });
    expect(b.turns).toEqual(a.turns);
    expect(await storedThemes(failing, b.interviewId)).toEqual(await storedThemes(normal, a.interviewId));
    expect((await interviewOf(failing, b.requestId)).extractionStatus).toBe("done");

    const faults = failing.logger.entries.filter((entry) => entry.event === "test_recorder_failed");
    expect(new Set(faults.map((entry) => entry.fields.what))).toEqual(new Set(["interview_step", "extraction_attempt"]));
    for (const fault of faults) expect(fault).toEqual({ level: "warn", event: "test_recorder_failed", fields: { what: fault.fields.what, error_name: "RangeError" } });
    expect(JSON.stringify(failing.logger.entries)).not.toContain("SENTINEL-CONTENT");
    // Nothing was recorded through it.
    expect(await failing.ctx.db.select().from(testInterviewSteps)).toEqual([]);
    expect(await failing.ctx.db.select().from(testExtractionAttempts)).toEqual([]);
  });

  it("can be turned off: with none, nothing is recorded and nothing is logged", async () => {
    const none = await createStagingTestContext({ testRecorder: null });
    try {
      expect(none.ctx.testRecorder).toBeUndefined();
      await answerChat(none);
      expect(await none.ctx.db.select().from(testInterviewSteps)).toEqual([]);
      expect(await none.ctx.db.select().from(testExtractionAttempts)).toEqual([]);
      expect(none.logger.entries.filter((entry) => entry.event === "test_recorder_failed")).toEqual([]);
    } finally {
      await none.close();
    }
  });
});
