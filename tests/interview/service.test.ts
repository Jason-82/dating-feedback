import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { MINUTE_MS } from "@/server/clock";
import { requests, responses, themeItems, users } from "@/server/db/schema";
import { initialState, readState } from "@/server/interview/engine";
import { endInterview, INTERVIEW_PROMPT_VERSION, startInterview, submitAnswer } from "@/server/interview/service";
import { ensureResponse } from "@/server/responses/lifecycle";
import { interviewClosing, interviewOpening } from "@/lib/copy";
import { createTestContext, type TestContext } from "../helpers/context";
import {
  extractionJobsFor,
  followUpModel,
  forwardModel,
  interviewCalls,
  interviewFor,
  makeInterviewLink,
  replyJson,
  stateOf,
  transcriptOf,
} from "./helpers";

const TOPIC_1 = "What was the best part of the date?";
const TOPIC_2 = "Was there a moment your interest changed: before you met, early on, later in the date, the goodbye, or the texting after?";
const CLOSING = interviewClosing("Sam");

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

describe("starting the interview", () => {
  it("returns the fixed opening and topic 1's question without calling the model", async () => {
    const { p } = await makeInterviewLink(t);
    const result = await startInterview(t.ctx, p);

    expect(result).toEqual({
      messages: [
        { role: "interviewer", text: interviewOpening("Sam", "single_date") },
        { role: "interviewer", text: TOPIC_1 },
      ],
      ended: false,
      endKind: null,
    });
    expect(interviewCalls(t)).toHaveLength(0);

    const row = await interviewFor(t, p.requestId);
    expect(row).toMatchObject({ promptVersion: INTERVIEW_PROMPT_VERSION, context: "single_date", turns: 0, endedAt: null });
    expect(row.startedAt).toEqual(t.clock.now());
    expect(readState(row.state)).toEqual(initialState());
    expect(transcriptOf(t, row).entries).toMatchObject([
      { role: "interviewer", kind: "opening" },
      { role: "interviewer", kind: "question", topic: 1, isProbe: false, fixed: true, text: TOPIC_1 },
    ]);
  });

  it("allows one interview per link", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    await expect(startInterview(t.ctx, p)).rejects.toMatchObject({ code: "conflict" });
    await endInterview(t.ctx, p);
    await expect(startInterview(t.ctx, p)).rejects.toMatchObject({ code: "conflict" });
  });

  it("refuses a link that is closed, expired, or whose owner is suspended", async () => {
    const stopped = await makeInterviewLink(t);
    await t.ctx.db.update(requests).set({ status: "stopped" }).where(eq(requests.id, stopped.p.requestId));
    await expect(startInterview(t.ctx, stopped.p)).rejects.toMatchObject({ code: "gone" });

    const expired = await makeInterviewLink(t);
    await t.ctx.db.update(requests).set({ expiresAt: t.clock.now() }).where(eq(requests.id, expired.p.requestId));
    await expect(startInterview(t.ctx, expired.p)).rejects.toMatchObject({ code: "gone" });

    const suspended = await makeInterviewLink(t);
    await t.ctx.db.update(users).set({ status: "suspended" }).where(eq(users.id, suspended.p.userId));
    await expect(startInterview(t.ctx, suspended.p)).rejects.toMatchObject({ code: "gone" });
  });

  it("reopens a response whose quick option was already sent, until the interview is finished", async () => {
    const { p, request } = await makeInterviewLink(t);
    const response = await ensureResponse(t.ctx, request);
    const sentAt = t.clock.now();
    await t.ctx.db
      .update(responses)
      .set({ quickSubmittedAt: sentAt, quickStage: "during", completedAt: sentAt, hasContent: true })
      .where(eq(responses.id, response.id));
    // A quick send always has at least one pick, so the response holds a theme item.
    await t.ctx.db.insert(themeItems).values({
      id: crypto.randomUUID(),
      responseId: response.id,
      source: "quick",
      code: "positive.fun",
      polarity: "positive",
      kind: "fixable",
      stage: "unspecified",
      specificity: 1,
      confidence: 1,
      createdAt: sentAt,
    });

    t.clock.advance(MINUTE_MS);
    await startInterview(t.ctx, p);
    const [during] = await t.ctx.db.select().from(responses).where(eq(responses.id, response.id));
    expect(during?.completedAt).toBeNull();

    t.clock.advance(MINUTE_MS);
    await submitAnswer(t.ctx, p, "done");
    const [after] = await t.ctx.db.select().from(responses).where(eq(responses.id, response.id));
    expect(after?.completedAt).toEqual(t.clock.now());
  });

  it("uses the 'your dates' opening and the It-ended questions for a link made for an ending", async () => {
    const { p } = await makeInterviewLink(t, { context: "ended_after_dates" });
    const start = await startInterview(t.ctx, p);
    expect(start.messages[0]?.text).toBe(interviewOpening("Sam", "ended_after_dates"));
    expect(start.messages[0]?.text).toContain("about your dates with Sam");
    expect(start.messages[1]?.text).toBe("What was the best part of your time together?");

    t.llm.setHandler("interview_turn", () => "not json");
    const next = await submitAnswer(t.ctx, p, "We had a great time at the climbing gym");
    expect(next.messages).toEqual([{ role: "interviewer", text: "Was there a point where things changed for you?" }]);
    expect(interviewCalls(t)[0]?.system).toContain("They went on a few dates, and then it ended.");
  });
});

describe("after the quick option on the same device", () => {
  async function quickThenStart(stage: "during" | "unspecified" | null) {
    const link = await makeInterviewLink(t);
    const response = await ensureResponse(t.ctx, link.request);
    await t.ctx.db
      .update(responses)
      .set({ quickSubmittedAt: t.clock.now(), quickStage: stage })
      .where(eq(responses.id, response.id));
    await t.ctx.db.insert(themeItems).values(
      [
        { code: "positive.easy_to_talk_to", polarity: "positive" as const },
        { code: "conversation.work_talk", polarity: "negative" as const },
      ].map((tap) => ({
        id: randomUUID(),
        responseId: response.id,
        source: "quick",
        code: tap.code,
        polarity: tap.polarity,
        kind: "fixable",
        stage: "unspecified",
        specificity: 1,
        confidence: 1,
        createdAt: t.clock.now(),
      })),
    );
    await startInterview(t.ctx, link.p);
    return link;
  }

  it("tells the interviewer what was tapped, and skips the timing question in the script", async () => {
    const { p } = await quickThenStart("during");
    t.llm.setHandler("interview_turn", () => "not json");
    const result = await submitAnswer(t.ctx, p, "He was easy to talk to at first");

    expect(interviewCalls(t)[0]?.system).toContain(
      "They tapped as working: Easy to talk to. They tapped as not working: Talked about work a lot. Their interest changed: later in the date.",
    );
    expect(result.messages).toEqual([{ role: "interviewer", text: "What happened right then?" }]);
  });

  it("still asks the timing question when the quick option didn't name a moment", async () => {
    const { p } = await quickThenStart("unspecified");
    t.llm.setHandler("interview_turn", () => "not json");
    expect((await submitAnswer(t.ctx, p, "He was easy to talk to")).messages[0]?.text).toBe(TOPIC_2);
    expect(interviewCalls(t)[0]?.system).toContain("they weren't sure, or said it didn't.");
  });

  it("leaves the summary out when the quick option wasn't used", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    t.llm.setHandler("interview_turn", forwardModel);
    await submitAnswer(t.ctx, p, "Nice walk");
    expect(interviewCalls(t)[0]?.system).not.toContain("quick option");
  });
});

describe("answers and the model", () => {
  it("sends each answer to the model with the server's state, and shows the model's next question", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    t.llm.setHandler("interview_turn", forwardModel);

    const result = await submitAnswer(t.ctx, p, "The pasta place he picked was great");
    expect(result).toEqual({ messages: [{ role: "interviewer", text: "Model question for topic 2?" }], ended: false, endKind: null });

    const [call] = interviewCalls(t);
    expect(call).toMatchObject({ purpose: "interview_turn", maxTokens: 2000, model: t.ctx.config.llm.interviewModel });
    expect(call?.system).toContain("who went out with Sam (he). Their first date was on Oct 30.");
    expect(stateOf(call!)).toEqual({
      topic: 1,
      followUpsOnTopic: 0,
      followUpLimitOnTopic: 2,
      followUpsTotal: 0,
      followUpAllowed: true,
      turns: 1,
    });
    expect(call?.messages[0]?.content).toContain("<responder>The pasta place he picked was great</responder>");

    const row = await interviewFor(t, p.requestId);
    expect(row.turns).toBe(1);
    expect(readState(row.state)).toMatchObject({ topic: 2, lastWasFollowUp: false });
    expect(transcriptOf(t, row).entries.at(-1)).toMatchObject({ kind: "question", topic: 2, isProbe: false, fixed: false });
  });

  it.each(["done", "Done.", "STOP", "I'm done!", "that's all"])("%j ends the chat as responder_done without counting a turn", async (command) => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    const result = await submitAnswer(t.ctx, p, command);

    expect(result).toEqual({ messages: [{ role: "interviewer", text: CLOSING }], ended: true, endKind: "closing" });
    expect(interviewCalls(t)).toHaveLength(0);
    const row = await interviewFor(t, p.requestId);
    expect(row).toMatchObject({ endReason: "responder_done", turns: 0, extractionStatus: "skipped" });
    expect(transcriptOf(t, row).entries.slice(-2)).toMatchObject([
      { role: "responder", kind: "command" },
      { role: "interviewer", kind: "closing" },
    ]);
    expect(await extractionJobsFor(t, row.id)).toHaveLength(0);
  });

  it("ends on the End button and then refuses further answers", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    t.llm.setHandler("interview_turn", forwardModel);
    await submitAnswer(t.ctx, p, "He was funny about the menu");

    expect(await endInterview(t.ctx, p)).toEqual({ messages: [{ role: "interviewer", text: CLOSING }], ended: true, endKind: "closing" });
    const row = await interviewFor(t, p.requestId);
    expect(row).toMatchObject({ endReason: "responder_done", turns: 1, extractionStatus: "queued" });
    expect(row.endedAt).toEqual(t.clock.now());

    await expect(submitAnswer(t.ctx, p, "one more thing")).rejects.toMatchObject({ code: "conflict" });
    await expect(endInterview(t.ctx, p)).rejects.toMatchObject({ code: "conflict" });
  });

  it("ends when the model says the chat is over", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    t.llm.setHandler("interview_turn", () => replyJson({ end: true, message: "Thanks!" }));
    const result = await submitAnswer(t.ctx, p, "Honestly I'd rather keep it short");
    expect(result).toEqual({ messages: [{ role: "interviewer", text: CLOSING }], ended: true, endKind: "closing" });
    expect(await interviewFor(t, p.requestId)).toMatchObject({ endReason: "completed", extractionStatus: "queued" });
  });

  it.each([
    ["invalid JSON", () => "{not json"],
    ["a refusal", () => ({ ok: false as const, reason: "refusal" as const, latencyMs: 5 })],
    ["a timeout", () => ({ ok: false as const, reason: "timeout" as const, latencyMs: 15_000 })],
    ["a provider error", () => ({ ok: false as const, reason: "provider_error" as const, latencyMs: 5 })],
    [
      "a thrown error",
      () => {
        throw new Error("boom");
      },
    ],
  ])("falls back to the script after %s and one retry", async (_name, handler) => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    t.llm.setHandler("interview_turn", handler);

    const result = await submitAnswer(t.ctx, p, "The walk by the river");
    expect(result.messages).toEqual([{ role: "interviewer", text: TOPIC_2 }]);
    expect(interviewCalls(t)).toHaveLength(2);
    const row = await interviewFor(t, p.requestId);
    expect(readState(row.state)).toMatchObject({ topic: 2, modelFailures: 2 });
    expect(transcriptOf(t, row).entries.at(-1)).toMatchObject({ kind: "question", topic: 2, fixed: true });
  });

  it("uses the retry's reply when only the first attempt failed", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    let calls = 0;
    t.llm.setHandler("interview_turn", () => (calls++ === 0 ? "nope" : replyJson({ topic: 2, message: "When did things shift for you?" })));
    const result = await submitAnswer(t.ctx, p, "The walk by the river");
    expect(result.messages).toEqual([{ role: "interviewer", text: "When did things shift for you?" }]);
    expect(readState((await interviewFor(t, p.requestId)).state).modelFailures).toBe(1);
  });

  it.each([
    ["over 40 words", `${"so ".repeat(40)}what happened?`],
    ["two questions", "What happened? And what did you do?"],
    ["empty", "   "],
  ])("replaces a message that is %s with the script's question after one retry", async (_name, message) => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    t.llm.setHandler("interview_turn", () => replyJson({ topic: 2, message }));
    const result = await submitAnswer(t.ctx, p, "The walk by the river");
    expect(result.messages).toEqual([{ role: "interviewer", text: TOPIC_2 }]);
    expect(interviewCalls(t)).toHaveLength(2);
  });

  it("replaces a follow-up on another topic, and a question that goes backwards, with the next topic's question", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    t.llm.setHandler("interview_turn", () => replyJson({ topic: 3, is_probe: true, message: "What did that look like?" }));
    expect((await submitAnswer(t.ctx, p, "The walk")).messages[0]?.text).toBe(TOPIC_2);

    t.llm.setHandler("interview_turn", () => replyJson({ topic: 3, message: "Model topic 3?" }));
    expect((await submitAnswer(t.ctx, p, "Later in the date")).messages[0]?.text).toBe("Model topic 3?");

    t.llm.setHandler("interview_turn", () => replyJson({ topic: 2, message: "Back to topic 2?" }));
    expect((await submitAnswer(t.ctx, p, "He checked his phone a lot")).messages[0]?.text).toBe(
      "Is that more about fit, who Sam is, or something he could do differently?",
    );
    expect(t.logger.entries.filter((e) => e.event === "interview_reply_replaced").map((e) => e.fields.rule)).toEqual([
      "follow_up_not_allowed",
      "topic_not_forward",
    ]);
  });
});

describe("limits", () => {
  it("allows 2 follow-ups per topic and 5 in total, none on topics 4, 6 and 7, and stops at the 12th turn", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    t.llm.setHandler("interview_turn", followUpModel);

    const asked: string[] = [];
    let last = { ended: false, endKind: null as string | null, messages: [] as { text: string }[] };
    for (let turn = 1; turn <= 12; turn += 1) {
      last = await submitAnswer(t.ctx, p, `Answer number ${turn}`);
      if (!last.ended) asked.push(last.messages[0]!.text);
    }
    expect(asked).toEqual([
      "Model follow-up on topic 1?",
      "Model follow-up on topic 1?",
      TOPIC_2, // a third follow-up on topic 1 is refused
      "Model follow-up on topic 2?",
      "Model follow-up on topic 2?",
      "What did that look like?", // refused again: topic 3's script question
      "Model follow-up on topic 3?", // the 5th follow-up in total
      "Is that more about fit, who Sam is, or something he could do differently?", // the 6th is refused
      "Anything about how Sam came across: conversation, energy, confidence, style?", // none on topic 4
      "If Sam could change one thing on future dates, what would matter most?", // topic 5 would allow one, but 5 are used
      "Anything he should keep doing?", // none on topic 6
    ]);
    expect(last).toEqual({ messages: [{ role: "interviewer", text: CLOSING }], ended: true, endKind: "closing" });
    expect(interviewCalls(t)).toHaveLength(11);

    const row = await interviewFor(t, p.requestId);
    expect(row).toMatchObject({ endReason: "turn_cap", turns: 12, extractionStatus: "queued" });
    expect(readState(row.state)).toMatchObject({ followUps: [2, 2, 1, 0, 0, 0, 0], followUpsTotal: 5 });
    await expect(submitAnswer(t.ctx, p, "A 13th answer")).rejects.toMatchObject({ code: "conflict" });
  });

  it("refuses follow-ups on topic 7 and closes after it", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    t.llm.setHandler("interview_turn", (request) => {
      const { topic } = stateOf(request);
      return topic < 7 ? replyJson({ topic: 7, message: "Skipping to the end: anything to keep?" }) : followUpModel(request, 0);
    });
    expect((await submitAnswer(t.ctx, p, "The music")).messages[0]?.text).toBe("Skipping to the end: anything to keep?");
    const result = await submitAnswer(t.ctx, p, "His jokes");
    expect(result).toMatchObject({ ended: true, endKind: "closing" });
    expect(await interviewFor(t, p.requestId)).toMatchObject({ endReason: "completed" });
  });

  it("moves on after \"I don't know\" to a follow-up", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    t.llm.setHandler("interview_turn", followUpModel);

    expect((await submitAnswer(t.ctx, p, "it was fine")).messages[0]?.text).toBe("Model follow-up on topic 1?");
    expect((await submitAnswer(t.ctx, p, "Honestly, I don't know")).messages[0]?.text).toBe(TOPIC_2);
    expect(stateOf(interviewCalls(t)[1]!)).toMatchObject({ topic: 1, followUpsOnTopic: 1, followUpAllowed: false });
  });

  it("stops 10 minutes after the start without asking the model again", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    t.llm.setHandler("interview_turn", forwardModel);
    await submitAnswer(t.ctx, p, "The view from the rooftop");
    expect(interviewCalls(t)).toHaveLength(1);

    t.clock.advance(10 * MINUTE_MS);
    const result = await submitAnswer(t.ctx, p, "Probably the goodbye");
    expect(result).toEqual({ messages: [{ role: "interviewer", text: CLOSING }], ended: true, endKind: "closing" });
    expect(interviewCalls(t)).toHaveLength(1);
    const row = await interviewFor(t, p.requestId);
    expect(row).toMatchObject({ endReason: "time_cap", turns: 2 });
    expect(transcriptOf(t, row).entries.filter((e) => e.kind === "answer")).toHaveLength(2);
  });

  it("refuses an empty or over-long answer", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    await expect(submitAnswer(t.ctx, p, "   ")).rejects.toMatchObject({ code: "bad_request" });
    await expect(submitAnswer(t.ctx, p, "x".repeat(1001))).rejects.toMatchObject({ code: "payload_too_large" });
    expect((await interviewFor(t, p.requestId)).turns).toBe(0);
  });

  it("refuses answers when there is no interview", async () => {
    const { p } = await makeInterviewLink(t);
    await expect(submitAnswer(t.ctx, p, "hello")).rejects.toMatchObject({ code: "conflict" });
    await expect(endInterview(t.ctx, p)).rejects.toMatchObject({ code: "conflict" });
  });
});
