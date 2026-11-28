import { z } from "zod";
import { INTERVIEW_LIMITS } from "@/lib/domain";
import { isDontKnowAnswer } from "./answers";
import type { InterviewerReply, ParsedReply, PromptState } from "./prompt";
import { anyFlag, type InterviewFlags } from "./safety-screen";
import { FIRST_TOPIC, TOPICS, fixedQuestion, followUpLimit, isTopic, nextTopic, type ScriptSubject, type Topic } from "./script";

/**
 * The interview state machine (spec: AI interviewer > Implementation notes: "The server keeps the
 * state ... Its caps win over the model's end field"). Pure functions, no I/O: the service loads
 * the state, asks these functions what to do, and saves the result.
 *
 * The model only proposes the next message. Every rule below is enforced here, whatever it proposes:
 * follow-ups only on the current topic, only where the script allows them (topics 1, 2, 3 and 5,
 * up to 2 each), at most 5 in total and none after an "I don't know" to a follow-up; otherwise the
 * chat must move forward through the topics; the 12-turn and 10-minute caps; and flags always end
 * the chat through the fixed paths.
 */

// ---------------------------------------------------------------------------
// State (stored in interviews.state; never any responder text)
// ---------------------------------------------------------------------------

export const InterviewStateSchema = z.strictObject({
  v: z.literal(1),
  /** Topic of the last question asked (1-7). */
  topic: z.number().int().min(FIRST_TOPIC).max(TOPICS.length),
  /** Follow-ups asked per topic; index 0 is topic 1. */
  followUps: z.array(z.number().int().min(0)).length(TOPICS.length),
  followUpsTotal: z.number().int().min(0),
  lastWasFollowUp: z.boolean(),
  /** The responder said "I don't know" to a follow-up: no more follow-ups on this topic. */
  topicClosed: z.boolean(),
  /** Model calls that failed or returned an unusable reply, over the whole interview. */
  modelFailures: z.number().int().min(0),
});
export type InterviewState = z.infer<typeof InterviewStateSchema>;

/** The state right after the opening and topic 1's question. */
export function initialState(): InterviewState {
  return {
    v: 1,
    topic: FIRST_TOPIC,
    followUps: TOPICS.map(() => 0),
    followUpsTotal: 0,
    lastWasFollowUp: false,
    topicClosed: false,
    modelFailures: 0,
  };
}

/** Parses the stored state. A malformed state is a bug, never responder input, so it throws. */
export function readState(raw: unknown): InterviewState {
  const parsed = InterviewStateSchema.safeParse(raw);
  if (!parsed.success) throw new Error("interview state is malformed");
  return parsed.data;
}

function currentTopic(state: InterviewState): Topic {
  return isTopic(state.topic) ? state.topic : FIRST_TOPIC;
}

export function followUpsOn(state: InterviewState, topic: Topic): number {
  return state.followUps[topic - 1] ?? 0;
}

/** Whether a follow-up on the current topic is allowed right now. */
export function followUpAllowed(state: InterviewState): boolean {
  const topic = currentTopic(state);
  return (
    !state.topicClosed &&
    followUpsOn(state, topic) < followUpLimit(topic) &&
    state.followUpsTotal < INTERVIEW_LIMITS.maxProbesTotal
  );
}

/** Records a content answer: "I don't know" to a follow-up closes the topic (spec: it is accepted and the chat moves on). */
export function afterAnswer(state: InterviewState, answer: string): InterviewState {
  if (!state.lastWasFollowUp || !isDontKnowAnswer(answer)) return state;
  return { ...state, topicClosed: true };
}

/** Records the question the server is about to send. */
export function afterQuestion(state: InterviewState, question: { topic: Topic; isProbe: boolean }): InterviewState {
  if (question.isProbe) {
    const followUps = state.followUps.map((n, i) => (i === question.topic - 1 ? n + 1 : n));
    return { ...state, followUps, followUpsTotal: state.followUpsTotal + 1, lastWasFollowUp: true };
  }
  return { ...state, topic: question.topic, lastWasFollowUp: false, topicClosed: false };
}

export function withModelFailures(state: InterviewState, failures: number): InterviewState {
  return failures === 0 ? state : { ...state, modelFailures: state.modelFailures + failures };
}

/** What the model is told about the state (see prompt.ts). */
export function promptStateFor(state: InterviewState, turns: number): PromptState {
  const topic = currentTopic(state);
  return {
    topic,
    followUpsOnTopic: followUpsOn(state, topic),
    followUpLimitOnTopic: followUpLimit(topic),
    followUpsTotal: state.followUpsTotal,
    followUpAllowed: followUpAllowed(state),
    turns,
  };
}

// ---------------------------------------------------------------------------
// Caps
// ---------------------------------------------------------------------------

export type CapReason = "turn_cap" | "time_cap";

/** The hard stop: the 12th responder turn, or 10 minutes since the start, whichever comes first. */
export function capReached(turns: number, startedAt: Date, now: Date): CapReason | null {
  if (turns >= INTERVIEW_LIMITS.maxResponderTurns) return "turn_cap";
  if (now.getTime() - startedAt.getTime() >= INTERVIEW_LIMITS.maxDurationMs) return "time_cap";
  return null;
}

// ---------------------------------------------------------------------------
// Judging a model reply
// ---------------------------------------------------------------------------

export type MessageProblem = "empty" | "too_long" | "more_than_one_question" | "asks_about_going_out_again";

/**
 * Backstop for "never asks whether they'd go out again" (spec: Behavior rules). Narrow on purpose:
 * a false match only swaps the model's wording for the script's.
 */
const GOING_OUT_AGAIN = /\b(?:go out (?:with (?:him|her|them) )?again|second date|see (?:him|her|them) again|date (?:him|her|them) again)\b/i;

/** Why a model message can't be shown, or null if it can: one question, 40 words at most. */
export function messageProblem(message: string): MessageProblem | null {
  const text = message.trim();
  if (!text) return "empty";
  if (text.split(/\s+/).length > INTERVIEW_LIMITS.maxQuestionWords) return "too_long";
  if ((text.match(/[?？]/g) ?? []).length > 1) return "more_than_one_question";
  if (GOING_OUT_AGAIN.test(text)) return "asks_about_going_out_again";
  return null;
}

export type ReplyVerdict =
  | { kind: "flagged"; flags: InterviewFlags }
  | { kind: "end" }
  | { kind: "question"; reply: InterviewerReply }
  | { kind: "invalid"; reason: string };

/**
 * Turns a parsed reply into what it asks for. Flags and end=true win whatever the message says,
 * because those paths show fixed copy, never the model's text; only a message the responder would
 * actually see is checked. An "invalid" verdict means retry once, then use the script.
 */
export function judgeReply(parsed: ParsedReply): ReplyVerdict {
  if (!parsed.ok) return anyFlag(parsed.flags) ? { kind: "flagged", flags: parsed.flags } : { kind: "invalid", reason: parsed.reason };
  const { reply } = parsed;
  const flags: InterviewFlags = { safety: reply.safety_flag, selfHarm: reply.self_harm_flag, minor: reply.minor_flag };
  if (anyFlag(flags)) return { kind: "flagged", flags };
  if (reply.end) return { kind: "end" };
  const problem = messageProblem(reply.message);
  return problem ? { kind: "invalid", reason: problem } : { kind: "question", reply };
}

// ---------------------------------------------------------------------------
// Deciding the next step
// ---------------------------------------------------------------------------

/** Why the server sent the script's question instead of the model's. */
export type Replacement = "model_failed" | "follow_up_not_allowed" | "topic_not_forward";

export type NextStep =
  | { kind: "question"; topic: Topic; isProbe: boolean; text: string; fixed: boolean; replaced: Replacement | null }
  | { kind: "closing"; replaced: Replacement | null }
  | { kind: "flagged"; flags: InterviewFlags };

/** The next topic's fixed question, or the closing after topic 7. */
function scriptStep(state: InterviewState, subject: ScriptSubject, replaced: Replacement): NextStep {
  const next = nextTopic(currentTopic(state));
  if (next === null) return { kind: "closing", replaced };
  return { kind: "question", topic: next, isProbe: false, text: fixedQuestion(next, subject), fixed: true, replaced };
}

/**
 * The server's decision for the next message. `verdict` is null when the model failed twice.
 * - A follow-up is kept only on the current topic and only while followUpAllowed(); otherwise the
 *   next topic's fixed question.
 * - Any other question must move forward (skipping ahead is fine); otherwise the next topic's fixed question.
 * - Past topic 7, and when the model ends the chat: the closing.
 */
export function decideNextStep(state: InterviewState, verdict: ReplyVerdict | null, subject: ScriptSubject): NextStep {
  if (verdict === null || verdict.kind === "invalid") return scriptStep(state, subject, "model_failed");
  if (verdict.kind === "flagged") return { kind: "flagged", flags: verdict.flags };
  if (verdict.kind === "end") return { kind: "closing", replaced: null };

  const { reply } = verdict;
  const topic = currentTopic(state);
  const text = reply.message.trim();
  if (reply.is_probe) {
    return reply.topic === topic && followUpAllowed(state)
      ? { kind: "question", topic, isProbe: true, text, fixed: false, replaced: null }
      : scriptStep(state, subject, "follow_up_not_allowed");
  }
  return isTopic(reply.topic) && reply.topic > topic
    ? { kind: "question", topic: reply.topic, isProbe: false, text, fixed: false, replaced: null }
    : scriptStep(state, subject, "topic_not_forward");
}

/** Which fixed path a set of flags takes: self-harm wins the message, then safety, then minor. */
export function primaryFlag(flags: InterviewFlags): "self_harm" | "safety" | "minor" {
  if (flags.selfHarm) return "self_harm";
  if (flags.safety) return "safety";
  return "minor";
}
