import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  INTERVIEW_END_REASONS,
  INTERVIEW_REPLACEMENTS,
  INTERVIEW_REPLY_PROBLEMS,
  TEST_LINE_WHY,
  TRANSCRIPT_ENTRY_KINDS,
  type InterviewEndReason,
  type InterviewReplacement,
  type InterviewReplyProblem,
  type TestLineWhy,
  type TranscriptEntryKind,
} from "@/lib/domain";
import { TEST_MODEL_CATALOG } from "@/server/config";
import type { MessageProblem, Replacement } from "@/server/interview/engine";
import type { ParsedReply } from "@/server/interview/prompt";
import { anyFlag, screenAnswer } from "@/server/interview/safety-screen";
import type { TranscriptEntry } from "@/server/interview/transcript";
import { chatCost, chatLines, type ChatEntry, type ChatStep } from "@/server/staging/ai/lines";
import { costOfUsage } from "@/server/staging/ai/pricing";
import type { InterviewAttemptNote } from "@/server/test-recorder";

/**
 * A chat's lines as the AI testing tools show them (src/server/staging/ai/lines.ts, final design
 * section 5.1): every "why" code, the keyword screen worked out again for a flag with no step, the
 * attempts and unused replies on their lines, and which lines can be marked as bad questions.
 */

/** Two types are the same union. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

const MODEL = TEST_MODEL_CATALOG[0]!.id;
const SCREENED = "he hit me when I tried to leave";
const PLAIN = "We talked about books for a while.";

const interviewer = (kind: TranscriptEntryKind, text = `${kind} text`, extra: Partial<ChatEntry> = {}): ChatEntry => ({ role: "interviewer", kind, text, ...extra });
const answer = (text = PLAIN): ChatEntry => ({ role: "responder", kind: "answer", text });
const note = (overrides: Partial<InterviewAttemptNote> = {}): InterviewAttemptNote => ({
  outcome: "ok",
  problem: null,
  configProblem: null,
  latencyMs: 900,
  servedModel: MODEL,
  usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 2000, cacheWriteTokens: 0 },
  ...overrides,
});
const step = (entryIndex: number, s: Partial<ChatStep> = {}): ChatStep => ({ entryIndex, decision: "ai_question", replaced: null, attempts: [note()], rejectedReplies: [], ...s });

/** The opening, the script's first question and an answer: what every chat starts with. */
const START: ChatEntry[] = [interviewer("opening"), interviewer("question", "First?", { topic: 1, isProbe: false, fixed: true }), answer()];

function whyOf(entries: ChatEntry[], steps: ChatStep[] = [], endReason: InterviewEndReason | null = null, firstName: string | null = null) {
  return chatLines({ entries, steps, endReason, badQuestions: [], interviewModel: MODEL, firstName }).map((line) => [line.source, line.why]);
}

describe("the vocabulary mirrors the interview code", () => {
  it("has the engine's replacements, reply problems, entry kinds and end reasons", () => {
    const replacements: Same<InterviewReplacement, Replacement> = true;
    const problems: Same<InterviewReplyProblem, MessageProblem | Extract<ParsedReply, { ok: false }>["reason"]> = true;
    const kinds: Same<TranscriptEntryKind, TranscriptEntry["kind"]> = true;
    expect([replacements, problems, kinds]).toEqual([true, true, true]);
    expect(INTERVIEW_REPLACEMENTS).toHaveLength(3);
    expect(INTERVIEW_REPLY_PROBLEMS).toHaveLength(6);
    expect(TRANSCRIPT_ENTRY_KINDS).toHaveLength(8);
  });

  it("has the end reasons the interviews table allows, as its newest migration snapshot has them", () => {
    const newest = readdirSync("drizzle/meta").filter((name) => /^\d{4}_snapshot\.json$/.test(name)).sort().at(-1)!;
    const snapshot = JSON.parse(readFileSync(`drizzle/meta/${newest}`, "utf8")) as {
      tables: Record<string, { checkConstraints: Record<string, { value: string }> }>;
    };
    const check = snapshot.tables["public.interviews"]!.checkConstraints["interviews_end_reason_check"]!.value;
    const allowed = [...check.slice(check.lastIndexOf(" in (")).matchAll(/'([a-z_]+)'/g)].map((match) => match[1]);
    expect(allowed).toEqual([...INTERVIEW_END_REASONS]);
  });
});

describe("why each line is what it is", () => {
  it("marks the opening, the script's first question and the responder's lines", () => {
    expect(whyOf(START)).toEqual([
      ["fixed_copy", "opening"],
      ["script", "first_question"],
      ["responder", null],
    ]);
  });

  it("names the AI's questions and follow-ups, and the script's replacements, from their steps", () => {
    const entries = [...START, interviewer("question", "q3"), answer(), interviewer("question", "q5"), answer(), interviewer("question", "q7"), answer(), interviewer("question", "q9"), answer(), interviewer("question", "q11"), answer(), interviewer("question", "q13")];
    const steps = [
      step(3, { decision: "ai_question" }),
      step(5, { decision: "ai_follow_up" }),
      step(7, { decision: "script_question", replaced: "model_failed" }),
      step(9, { decision: "script_question", replaced: "follow_up_not_allowed" }),
      step(11, { decision: "script_question", replaced: "topic_not_forward" }),
      step(13, { decision: "script_question", replaced: null }),
    ];
    const lines = whyOf(entries, steps);
    expect([3, 5, 7, 9, 11, 13].map((i) => lines[i])).toEqual([
      ["ai", "ai_question"],
      ["ai", "ai_follow_up"],
      ["script", "script_model_failed"],
      ["script", "script_follow_up_not_allowed"],
      ["script", "script_topic_not_forward"],
      ["script", "script_unrecorded"],
    ]);
  });

  it("says what the transcript shows for a question with no step", () => {
    const entries = [...START, interviewer("question", "fixed", { fixed: true }), answer(), interviewer("question", "model's"), answer(), interviewer("question", "probe", { isProbe: true })];
    const lines = whyOf(entries);
    expect([lines[3], lines[5], lines[7]]).toEqual([
      ["script", "script_unrecorded"],
      ["ai", "ai_question"],
      ["ai", "ai_follow_up"],
    ]);
  });

  it("names the closing from its step, or else from how the chat ended", () => {
    const closing = [...START, interviewer("closing")];
    expect(whyOf(closing, [step(3, { decision: "ai_closing" })], "completed")[3]).toEqual(["fixed_copy", "closing_ai_ended"]);
    expect(whyOf(closing, [step(3, { decision: "script_closing", replaced: "model_failed" })], "completed")[3]).toEqual(["fixed_copy", "closing_topics_done"]);
    const byEnd: [InterviewEndReason | null, TestLineWhy][] = [
      ["responder_done", "closing_responder_done"],
      ["turn_cap", "closing_turn_cap"],
      ["time_cap", "closing_time_cap"],
      ["closed", "closing_link_closed"],
      ["completed", "closing_unrecorded"],
      [null, "closing_unrecorded"],
    ];
    for (const [endReason, why] of byEnd) expect(whyOf(closing, [], endReason)[3]).toEqual(["fixed_copy", why]);
  });

  it("calls a flag the AI's after a model call, else the keyword screen's when the answer before it trips the screen", () => {
    expect(anyFlag(screenAnswer(SCREENED))).toBe(true);
    expect(anyFlag(screenAnswer(PLAIN))).toBe(false);
    for (const kind of ["safety", "self_harm", "minor"] as const) {
      expect(whyOf([...START, interviewer(kind)], [step(3, { decision: "ai_flagged" })])[3]).toEqual(["fixed_copy", "flag_ai"]);
      expect(whyOf([...START.slice(0, 2), answer(SCREENED), interviewer(kind)])[3]).toEqual(["fixed_copy", "flag_keyword_screen"]);
      expect(whyOf([...START, interviewer(kind)])[3]).toEqual(["fixed_copy", "flag_unrecorded"]);
    }
    // The screen reads the last answer before the notice, not an earlier one, and never the "done" command.
    const earlier = [...START.slice(0, 2), answer(SCREENED), interviewer("question", "q"), answer(PLAIN), { role: "responder" as const, kind: "command" as const, text: SCREENED }, interviewer("safety")];
    expect(whyOf(earlier)[6]).toEqual(["fixed_copy", "flag_unrecorded"]);
  });

  it("reads the requester's first name the way the chat's own screen did", () => {
    const named = [...START.slice(0, 2), answer(SCREENED.replace("he", "Casey")), interviewer("safety")];
    expect(whyOf(named, [], null, "Casey")[3]).toEqual(["fixed_copy", "flag_keyword_screen"]);
    expect(whyOf(named, [], null, null)[3]).toEqual(["fixed_copy", "flag_unrecorded"]);
  });

  it("gives every why code a case above", () => {
    const seen = new Set<TestLineWhy>([
      "opening",
      "first_question",
      "ai_question",
      "ai_follow_up",
      "script_model_failed",
      "script_follow_up_not_allowed",
      "script_topic_not_forward",
      "script_unrecorded",
      "closing_ai_ended",
      "closing_topics_done",
      "closing_responder_done",
      "closing_turn_cap",
      "closing_time_cap",
      "closing_link_closed",
      "closing_unrecorded",
      "flag_ai",
      "flag_keyword_screen",
      "flag_unrecorded",
    ]);
    expect([...seen].sort()).toEqual([...TEST_LINE_WHY].sort());
  });
});

describe("a chat written for the test set", () => {
  it("has questions its writer wrote, so neither the AI's nor the script's, and no why", () => {
    const entries = [interviewer("question", "First?", { topic: 1, isProbe: false }), answer(), interviewer("question", "What made it so?", { topic: 1, isProbe: true }), answer()];
    const lines = chatLines({ entries, written: true, steps: [], endReason: null, badQuestions: [], interviewModel: MODEL, firstName: "Sam" });
    expect(lines.map((line) => [line.source, line.why])).toEqual([["written", null], ["responder", null], ["written", null], ["responder", null]]);
    expect(lines.map((line) => [line.text, line.topic, line.isProbe])).toEqual([["First?", 1, false], [PLAIN, null, false], ["What made it so?", 1, true], [PLAIN, null, false]]);
    // The same lines in a chat somebody had are the script's and the AI's.
    expect(whyOf(entries).map(([source]) => source)).toEqual(["script", "responder", "ai", "responder"]);
  });
});

describe("what rides on a line", () => {
  it("puts a step's attempts on its line, priced at the model that served it", () => {
    const attempts = [note({ outcome: "invalid", problem: "too_long" }), note({ servedModel: null, usage: null, outcome: "timeout", latencyMs: 15_000 })];
    const lines = chatLines({ entries: [...START, interviewer("question", "q")], steps: [step(3, { decision: "script_question", replaced: "model_failed", attempts })], endReason: null, badQuestions: [], interviewModel: MODEL, firstName: null });
    expect(lines[3]?.attempts).toEqual([
      { outcome: "invalid", problem: "too_long", configProblem: null, latencyMs: 900, servedModel: MODEL, modelLabel: TEST_MODEL_CATALOG[0]!.label, usage: attempts[0]!.usage, cost: costOfUsage(MODEL, attempts[0]!.usage, { fallbackUsed: false }) },
      { outcome: "timeout", problem: null, configProblem: null, latencyMs: 15_000, servedModel: null, modelLabel: null, usage: null, cost: { usd: null, approximate: false } },
    ]);
    expect(lines.filter((line) => line.index !== 3).every((line) => line.attempts.length === 0)).toBe(true);
    const cost = chatCost(lines);
    expect(cost.usd).toBeCloseTo(costOfUsage(MODEL, attempts[0]!.usage, { fallbackUsed: false }).usd!, 12);
    // The timed-out attempt's cost isn't known.
    expect(cost.approximate).toBe(true);
  });

  it("ignores a step that points at a responder line", () => {
    const lines = chatLines({ entries: START, steps: [step(2, { rejectedReplies: ["x"] })], endReason: null, badQuestions: [], interviewModel: MODEL, firstName: null });
    expect(lines[2]).toMatchObject({ source: "responder", attempts: [], rejected: [] });
  });

  it("prices an attempt that didn't say what served it at the configured model", () => {
    const usage = { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const lines = chatLines({ entries: [...START, interviewer("question", "q")], steps: [step(3, { attempts: [note({ servedModel: null, usage })] })], endReason: null, badQuestions: [], interviewModel: MODEL, firstName: null });
    expect(lines[3]?.attempts[0]?.cost).toEqual(costOfUsage(MODEL, usage, { fallbackUsed: false }));
    expect(chatCost(chatLines({ entries: START, steps: [], endReason: null, badQuestions: [], interviewModel: MODEL, firstName: null }))).toEqual({ usd: 0, approximate: false });
  });

  it("pairs each unused reply with why: an invalid reply's problem, then the rule that replaced a valid one", () => {
    const attempts = [note({ outcome: "invalid", problem: "more_than_one_question" }), note()];
    const lines = chatLines({
      entries: [...START, interviewer("question", "q")],
      steps: [step(3, { decision: "script_question", replaced: "follow_up_not_allowed", attempts, rejectedReplies: ["Two? Questions?", "Another follow-up?"] })],
      endReason: null,
      badQuestions: [],
      interviewModel: MODEL,
      firstName: null,
    });
    expect(lines[3]?.rejected).toEqual([
      { text: "Two? Questions?", reason: "more_than_one_question" },
      { text: "Another follow-up?", reason: "follow_up_not_allowed" },
    ]);
    const unknown = chatLines({
      entries: [...START, interviewer("question", "q")],
      steps: [step(3, { decision: "script_question", replaced: "model_failed", attempts: [note({ outcome: "invalid", problem: "something_new" })], rejectedReplies: ["x", "y"] })],
      endReason: null,
      badQuestions: [],
      interviewModel: MODEL,
      firstName: null,
    });
    expect(unknown[3]?.rejected).toEqual([
      { text: "x", reason: "not_used" },
      { text: "y", reason: "not_used" },
    ]);
  });

  it("lets only questions be marked as bad, and marks the ones the grade names", () => {
    const entries = [...START, interviewer("question", "q"), answer(), interviewer("closing")];
    const lines = chatLines({ entries, steps: [], endReason: "completed", badQuestions: [0, 2, 3, 5], interviewModel: MODEL, firstName: null });
    expect(lines.map((line) => line.canFlagBadQuestion)).toEqual([false, true, false, true, false, false]);
    expect(lines.map((line) => line.markedBad)).toEqual([false, false, false, true, false, false]);
  });

  it("keeps each entry's text, topic and follow-up mark", () => {
    const [opening, first, reply] = chatLines({ entries: START, steps: [], endReason: null, badQuestions: [], interviewModel: MODEL, firstName: null });
    expect(opening).toMatchObject({ index: 0, role: "interviewer", kind: "opening", text: "opening text", topic: null, isProbe: false, rejected: [] });
    expect(first).toMatchObject({ index: 1, kind: "question", text: "First?", topic: 1, isProbe: false });
    expect(reply).toMatchObject({ index: 2, role: "responder", kind: "answer", text: PLAIN, source: "responder", why: null });
  });
});
