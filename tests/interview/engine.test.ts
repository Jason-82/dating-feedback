import { describe, expect, it } from "vitest";
import {
  afterAnswer,
  afterQuestion,
  capReached,
  decideNextStep,
  followUpAllowed,
  initialState,
  judgeReply,
  messageProblem,
  primaryFlag,
  readState,
  type InterviewState,
} from "@/server/interview/engine";
import { parseInterviewerReply } from "@/server/interview/prompt";
import type { ScriptSubject, Topic } from "@/server/interview/script";
import { replyJson } from "./helpers";

const subject: ScriptSubject = { firstName: "Sam", pronoun: "he", context: "single_date" };
const verdict = (fields: Parameters<typeof replyJson>[0]) => judgeReply(parseInterviewerReply(replyJson(fields)));

function onTopic(topic: Topic, overrides: Partial<InterviewState> = {}): InterviewState {
  return { ...initialState(), topic, ...overrides };
}

describe("follow-up rules", () => {
  it("allows up to 2 follow-ups on topics 1, 2, 3 and 5 and none on 4, 6 and 7", () => {
    for (const topic of [1, 2, 3, 5] as Topic[]) {
      let state = onTopic(topic);
      expect(followUpAllowed(state)).toBe(true);
      state = afterQuestion(state, { topic, isProbe: true });
      expect(followUpAllowed(state)).toBe(true);
      state = afterQuestion(state, { topic, isProbe: true });
      expect(followUpAllowed(state)).toBe(false);
    }
    for (const topic of [4, 6, 7] as Topic[]) expect(followUpAllowed(onTopic(topic))).toBe(false);
  });

  it("stops all follow-ups after 5 in total", () => {
    const state = onTopic(5, { followUps: [2, 2, 1, 0, 0, 0, 0], followUpsTotal: 5 });
    expect(followUpAllowed(state)).toBe(false);
    const step = decideNextStep(state, verdict({ topic: 5, is_probe: true }), subject);
    expect(step).toMatchObject({ kind: "question", topic: 6, isProbe: false, fixed: true, replaced: "follow_up_not_allowed" });
  });

  it("closes the topic after \"I don't know\" to a follow-up, but not to a main question", () => {
    const asked = onTopic(1);
    expect(afterAnswer(asked, "idk").topicClosed).toBe(false);

    const probed = afterQuestion(asked, { topic: 1, isProbe: true });
    const closed = afterAnswer(probed, "I don't know");
    expect(closed.topicClosed).toBe(true);
    expect(followUpAllowed(closed)).toBe(false);
    expect(decideNextStep(closed, verdict({ topic: 1, is_probe: true }), subject)).toMatchObject({ kind: "question", topic: 2, fixed: true });

    // Moving to the next topic reopens follow-ups there.
    expect(followUpAllowed(afterQuestion(closed, { topic: 2, isProbe: false }))).toBe(true);
  });

  it("keeps an allowed follow-up on the current topic and counts it", () => {
    const state = onTopic(2);
    const step = decideNextStep(state, verdict({ topic: 2, is_probe: true, message: "What happened right then?" }), subject);
    expect(step).toEqual({ kind: "question", topic: 2, isProbe: true, text: "What happened right then?", fixed: false, replaced: null });
    if (step.kind !== "question") throw new Error("expected a question");
    const next = afterQuestion(state, step);
    expect(next.followUps).toEqual([0, 1, 0, 0, 0, 0, 0]);
    expect(next.followUpsTotal).toBe(1);
    expect(next.lastWasFollowUp).toBe(true);
  });

  it("replaces a follow-up on any other topic with the next topic's question", () => {
    expect(decideNextStep(onTopic(1), verdict({ topic: 3, is_probe: true }), subject)).toMatchObject({
      kind: "question",
      topic: 2,
      fixed: true,
      replaced: "follow_up_not_allowed",
    });
  });
});

describe("moving through the topics", () => {
  it("accepts a forward question, including skipping ahead", () => {
    expect(decideNextStep(onTopic(2), verdict({ topic: 3, message: "What did that moment look like?" }), subject)).toMatchObject({
      kind: "question",
      topic: 3,
      fixed: false,
    });
    expect(decideNextStep(onTopic(2), verdict({ topic: 5 }), subject)).toMatchObject({ kind: "question", topic: 5, fixed: false });
  });

  it("replaces a question that goes back or stays put", () => {
    expect(decideNextStep(onTopic(3), verdict({ topic: 2 }), subject)).toMatchObject({ topic: 4, fixed: true, replaced: "topic_not_forward" });
    expect(decideNextStep(onTopic(3), verdict({ topic: 3 }), subject)).toMatchObject({ topic: 4, fixed: true, replaced: "topic_not_forward" });
  });

  it("closes after topic 7, and when the model ends the chat", () => {
    expect(decideNextStep(onTopic(7), verdict({ topic: 7, is_probe: true }), subject)).toMatchObject({ kind: "closing" });
    expect(decideNextStep(onTopic(7), verdict({ topic: 7 }), subject)).toMatchObject({ kind: "closing" });
    expect(decideNextStep(onTopic(2), verdict({ end: true }), subject)).toEqual({ kind: "closing", replaced: null });
  });

  it("uses the next topic's script question when the model failed", () => {
    expect(decideNextStep(onTopic(1), null, subject)).toEqual({
      kind: "question",
      topic: 2,
      isProbe: false,
      text: "Was there a moment your interest changed: before you met, early on, later in the date, the goodbye, or the texting after?",
      fixed: true,
      replaced: "model_failed",
    });
  });
});

describe("judging a reply", () => {
  it("rejects messages that are empty, over 40 words, ask two questions or ask about going out again", () => {
    expect(messageProblem("   ")).toBe("empty");
    expect(messageProblem(`${"word ".repeat(40)}end?`)).toBe("too_long");
    expect(messageProblem(`${"word ".repeat(39)}end?`)).toBeNull();
    expect(messageProblem("What happened? And then what?")).toBe("more_than_one_question");
    expect(messageProblem("Would you go out with him again?")).toBe("asks_about_going_out_again");
    expect(messageProblem("What was the best part of the date?")).toBeNull();
    expect(verdict({ message: "" })).toMatchObject({ kind: "invalid", reason: "empty" });
  });

  it("lets flags and end win over an unusable message, since those paths show fixed text", () => {
    expect(verdict({ message: "", safety_flag: true })).toEqual({ kind: "flagged", flags: { safety: true, selfHarm: false, minor: false } });
    expect(verdict({ message: "", end: true })).toEqual({ kind: "end" });
    expect(judgeReply({ ok: false, reason: "wrong_shape", flags: { safety: false, selfHarm: true, minor: false } })).toMatchObject({ kind: "flagged" });
    expect(judgeReply({ ok: false, reason: "not_json", flags: { safety: false, selfHarm: false, minor: false } })).toMatchObject({ kind: "invalid" });
  });

  it("gives self-harm the message, then safety, then minor", () => {
    expect(primaryFlag({ safety: true, selfHarm: true, minor: true })).toBe("self_harm");
    expect(primaryFlag({ safety: true, selfHarm: false, minor: true })).toBe("safety");
    expect(primaryFlag({ safety: false, selfHarm: false, minor: true })).toBe("minor");
  });
});

describe("caps and state", () => {
  const start = new Date("2026-11-02T15:00:00.000Z");

  it("stops at the 12th turn or 10 minutes, whichever comes first", () => {
    expect(capReached(11, start, new Date(start.getTime() + 60_000))).toBeNull();
    expect(capReached(12, start, new Date(start.getTime() + 60_000))).toBe("turn_cap");
    expect(capReached(3, start, new Date(start.getTime() + 10 * 60_000 - 1))).toBeNull();
    expect(capReached(3, start, new Date(start.getTime() + 10 * 60_000))).toBe("time_cap");
  });

  it("reads back only a well-formed state", () => {
    expect(readState(JSON.parse(JSON.stringify(initialState())))).toEqual(initialState());
    expect(() => readState({ ...initialState(), note: "some text" })).toThrow();
    expect(() => readState({ ...initialState(), topic: 8 })).toThrow();
  });
});
