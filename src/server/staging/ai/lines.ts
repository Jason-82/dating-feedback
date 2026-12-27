import type { TestChatLine, TestCost, TestRejectedReply, TestTurnAttemptView } from "@/lib/contracts";
import {
  INTERVIEW_REPLY_PROBLEMS,
  type InterviewEndReason,
  type InterviewStepDecision,
  type RejectedReplyReason,
  type TestLineWhy,
  type TranscriptEntryKind,
} from "@/lib/domain";
import type { Replacement } from "../../interview/engine";
import { anyFlag, screenAnswer } from "../../interview/safety-screen";
import type { InterviewAttemptNote } from "../../test-recorder";
import { modelLabel } from "./models";
import { costOfUsage, sumCosts } from "./pricing";

/**
 * A chat as the AI testing tools show it: each line, whether it is the AI's words, the script's or
 * fixed text, and why. Lines after a model call carry the step the recorder kept for them (its
 * attempts and the replies the server didn't use); a chat read before the tools existed, or a saved
 * test case, has no steps, and its lines say what the transcript itself shows. The questions of a
 * chat written for the test set are its writer's: neither the AI nor the script asked them.
 */

/** A transcript entry as either a chat or a saved test case holds it (no time needed). */
export interface ChatEntry {
  role: "interviewer" | "responder";
  kind: TranscriptEntryKind;
  text: string;
  topic?: number;
  isProbe?: boolean;
  fixed?: boolean;
}

/** One test_interview_steps row, its replies opened. */
export interface ChatStep {
  entryIndex: number;
  decision: InterviewStepDecision;
  replaced: Replacement | null;
  attempts: readonly InterviewAttemptNote[];
  /** In attempt order: each invalid reply's text, then the valid reply the script replaced. */
  rejectedReplies: readonly string[];
}

export interface ChatLinesInput {
  entries: readonly ChatEntry[];
  /** Whether the chat was written for the test set. */
  written?: boolean;
  steps: readonly ChatStep[];
  endReason: InterviewEndReason | null;
  /** Entry indexes the grade marks as bad questions. */
  badQuestions: readonly number[];
  /** The configured interview model, which prices an attempt that didn't say which model served it. */
  interviewModel: string;
  /** The requester's, which the keyword screen reads as "he". Null when it isn't known. */
  firstName: string | null;
}

export function chatLines(input: ChatLinesInput): TestChatLine[] {
  const stepAt = new Map(input.steps.map((step) => [step.entryIndex, step]));
  const firstQuestion = input.entries.findIndex((entry) => entry.role === "interviewer" && entry.kind === "question");
  const bad = new Set(input.badQuestions);
  return input.entries.map((entry, index) => {
    // Steps describe interviewer lines only; one pointing anywhere else is ignored.
    const step = entry.role === "interviewer" ? stepAt.get(index) : undefined;
    const { source, why } =
      entry.role === "responder"
        ? { source: "responder" as const, why: null }
        : input.written
          ? { source: "written" as const, why: null }
          : interviewerLine(entry, index, { step, firstQuestion, endReason: input.endReason, entries: input.entries, firstName: input.firstName });
    const canFlagBadQuestion = entry.role === "interviewer" && entry.kind === "question";
    return {
      index,
      role: entry.role,
      kind: entry.kind,
      text: entry.text,
      topic: entry.topic ?? null,
      isProbe: entry.isProbe === true,
      source,
      why,
      attempts: step ? step.attempts.map((attempt) => turnAttemptView(attempt, input.interviewModel)) : [],
      rejected: step ? rejectedReplies(step) : [],
      canFlagBadQuestion,
      markedBad: canFlagBadQuestion && bad.has(index),
    };
  });
}

/** What the AI questions in a chat cost: every attempt on every line. */
export function chatCost(lines: readonly TestChatLine[]): TestCost {
  return sumCosts(lines.flatMap((line) => line.attempts.map((attempt) => attempt.cost)));
}

type LineSource = TestChatLine["source"];

function interviewerLine(
  entry: ChatEntry,
  index: number,
  context: { step: ChatStep | undefined; firstQuestion: number; endReason: InterviewEndReason | null; entries: readonly ChatEntry[]; firstName: string | null },
): { source: LineSource; why: TestLineWhy | null } {
  switch (entry.kind) {
    case "opening":
      return { source: "fixed_copy", why: "opening" };
    case "question":
      return questionLine(entry, index, context.step, context.firstQuestion);
    case "closing":
      return { source: "fixed_copy", why: closingWhy(context.step, context.endReason) };
    case "safety":
    case "self_harm":
    case "minor":
      return { source: "fixed_copy", why: flagWhy(context.step, context.entries, index, context.firstName) };
    default:
      return { source: "fixed_copy", why: null };
  }
}

function questionLine(entry: ChatEntry, index: number, step: ChatStep | undefined, firstQuestion: number): { source: LineSource; why: TestLineWhy } {
  if (step?.decision === "ai_question") return { source: "ai", why: "ai_question" };
  if (step?.decision === "ai_follow_up") return { source: "ai", why: "ai_follow_up" };
  if (step?.decision === "script_question") return { source: "script", why: step.replaced ? (`script_${step.replaced}` satisfies TestLineWhy) : "script_unrecorded" };
  // No step (a chat read before the tools existed, or a saved test case): what the transcript shows.
  if (index === firstQuestion) return { source: "script", why: "first_question" };
  if (entry.fixed) return { source: "script", why: "script_unrecorded" };
  return { source: "ai", why: entry.isProbe ? "ai_follow_up" : "ai_question" };
}

function closingWhy(step: ChatStep | undefined, endReason: InterviewEndReason | null): TestLineWhy {
  if (step?.decision === "ai_closing") return "closing_ai_ended";
  if (step?.decision === "script_closing") return "closing_topics_done";
  switch (endReason) {
    case "responder_done":
      return "closing_responder_done";
    case "turn_cap":
      return "closing_turn_cap";
    case "time_cap":
      return "closing_time_cap";
    case "closed":
      return "closing_link_closed";
    default:
      return "closing_unrecorded";
  }
}

/**
 * A flag notice after a model call is the AI's flag. Without one, the keyword screen is what ends a
 * chat before the model is asked, so the last answer before the notice is screened again: the screen
 * is deterministic, so it says whether it was the screen.
 */
function flagWhy(step: ChatStep | undefined, entries: readonly ChatEntry[], index: number, firstName: string | null): TestLineWhy {
  if (step) return "flag_ai";
  const answer = lastAnswerBefore(entries, index);
  return answer !== null && anyFlag(screenAnswer(answer, firstName ?? undefined)) ? "flag_keyword_screen" : "flag_unrecorded";
}

function lastAnswerBefore(entries: readonly ChatEntry[], index: number): string | null {
  for (let i = index - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (entry.role === "responder" && entry.kind === "answer") return entry.text;
  }
  return null;
}

/** One model attempt for the turn, priced at the model that served it (else the configured one). */
function turnAttemptView(attempt: InterviewAttemptNote, interviewModel: string): TestTurnAttemptView {
  return {
    outcome: attempt.outcome,
    problem: attempt.problem,
    configProblem: attempt.configProblem,
    latencyMs: attempt.latencyMs,
    servedModel: attempt.servedModel,
    modelLabel: attempt.servedModel ? modelLabel(attempt.servedModel) : null,
    usage: attempt.usage,
    cost: costOfUsage(attempt.servedModel ?? interviewModel, attempt.usage, { fallbackUsed: false }),
  };
}

/**
 * The replies the server didn't use, each with why: an invalid reply takes its attempt's problem, in
 * attempt order; a reply left after those is the valid one the script replaced, which takes the rule.
 */
function rejectedReplies(step: ChatStep): TestRejectedReply[] {
  const replies = [...step.rejectedReplies];
  const rejected: TestRejectedReply[] = [];
  for (const attempt of step.attempts) {
    if (attempt.outcome !== "invalid" || replies.length === 0) continue;
    rejected.push({ text: replies.shift()!, reason: replyProblem(attempt.problem) });
  }
  const rule: RejectedReplyReason = step.replaced === "follow_up_not_allowed" || step.replaced === "topic_not_forward" ? step.replaced : "not_used";
  for (const text of replies) rejected.push({ text, reason: rule });
  return rejected;
}

function replyProblem(problem: string | null): RejectedReplyReason {
  return (INTERVIEW_REPLY_PROBLEMS as readonly string[]).includes(problem ?? "") ? (problem as RejectedReplyReason) : "not_used";
}
