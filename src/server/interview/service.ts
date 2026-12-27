import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, lt, type SQL } from "drizzle-orm";
import type { AppContext } from "../context";
import { addDays } from "../clock";
import { interviews, requests, responses, themeItems, users } from "../db/schema";
import { AppError, badRequest, conflict, gone, notFound } from "../errors";
import { enqueueJob } from "../jobs/queue";
import type { LlmJsonRequest, LlmJsonResult } from "../llm/types";
import { createSafetyReport, type SafetySource } from "../moderation/safety";
import { raiseMinorSignal } from "../moderation/rules";
import { ensureResponse, excludeResponse, refreshResponse, type ResponseRow } from "../responses/lifecycle";
import { recordQuietly, type InterviewAttemptNote, type InterviewStepDecision } from "../test-recorder";
import type { ChatMessage } from "@/lib/contracts";
import { INTERVIEW_SAFETY_MESSAGE, INTERVIEW_SELF_HARM_MESSAGE, UNDER_18_MESSAGE, interviewClosing, interviewOpening } from "@/lib/copy";
import { INTERVIEW_LIMITS, RETENTION, STAGES, type Pronoun, type ResponderContext, type Stage } from "@/lib/domain";
import { displayLine } from "@/lib/taxonomy";
import { isEndCommand } from "./answers";
import {
  afterAnswer,
  afterQuestion,
  capReached,
  decideNextStep,
  initialState,
  judgeReply,
  primaryFlag,
  promptStateFor,
  readState,
  withModelFailures,
  type InterviewState,
  type NextStep,
  type Replacement,
  type ReplyVerdict,
} from "./engine";
import { buildInterviewTurnRequest, buildSystemPrompt, buildUserMessage, namesAMoment, parseInterviewerReply, type QuickTaps } from "./prompt";
import { anyFlag, screenAnswer, type InterviewFlags } from "./safety-screen";
import { FIRST_TOPIC, fixedQuestion, type ScriptSubject } from "./script";
import { decryptTranscript, encryptTranscript, visibleMessages, type TranscriptEntry } from "./transcript";

/**
 * The AI interviewer (spec: AI interviewer; Responder: interview). The server owns the interview:
 * the model only writes the next message, and every topic, follow-up, cap and ending is decided
 * here (engine.ts) and stored in interviews.state.
 *
 * One answer is two short transactions with the model call between them, so no database
 * connection (and on embedded PGlite, no database at all) is held while the model writes:
 * 1. Lock the interview, append the answer, then in order: an end command ends the chat; the
 *    keyword safety screen; a closed link; the 12-turn and 10-minute caps. Otherwise save the
 *    answer, so it survives a slow or failed model call.
 * 2. Ask the model (retry once, then the script's question). Over the app-wide hourly ceiling on
 *    model calls (llm/ceiling.ts) the call fails as over_budget and the script's question comes
 *    straight away, as for any failed call. So it does when the provider refuses the app's setup
 *    (config_error: no retry could succeed), which is logged as an error so someone fixes it.
 * 3. Lock again and apply the server's decision. If the chat changed in the meantime (End, the
 *    sweep, a second answer), a model flag still applies and anything else is dropped.
 *
 * In the test environment, after step 3 commits, its recorder is told whose words the new line is
 * and why (ctx.testRecorder, through recordQuietly), the same way for every device. Nothing about it
 * reaches the turn's result, which the responder's browser gets as it is.
 *
 * Privacy: transcripts are field-encrypted on every write and never logged; interviews.state holds
 * counters only; logs carry ids, counts and reason codes. A chat on a response that can never be
 * pooled (a second device's shadow response, or one excluded by a safety report) runs exactly the
 * same for the device, but is never extracted and its transcript is deleted when it ends.
 */
export const INTERVIEW_PROMPT_VERSION = "interviewer-v1";

/** Everything the interview needs about the link, resolved by the responder service. */
export interface InterviewParticipants {
  requestId: string;
  /** The requester (owner of the link). */
  userId: string;
  firstName: string;
  pronoun: Pronoun;
  /** The date of the (first) date, YYYY-MM-DD. */
  dateOfDate: string;
  context: ResponderContext;
  /**
   * The response this device writes to (claimResponseForSession in responses/lifecycle.ts): the
   * link's pooled response for the first device to send anything, a shadow response for any other.
   * Omitted, the interview belongs to the link's pooled response.
   */
  responseId?: string;
}

export interface InterviewTurnResult {
  /** New interviewer messages to show, in order. */
  messages: ChatMessage[];
  ended: boolean;
  endKind: "closing" | "safety" | "self_harm" | "minor" | null;
}

type InterviewRow = typeof interviews.$inferSelect;
/** A locked interview row and what its response means for the end handling. */
interface LockedInterview {
  row: InterviewRow;
  /** A second device's response on the link. */
  isShadow: boolean;
  /** A shadow, or a response already kept out of reports: nothing from this chat can be pooled. */
  neverPooled: boolean;
}
type NormalEnd = "completed" | "responder_done" | "turn_cap" | "time_cap" | "abandoned" | "closed";
type FlagKind = "self_harm" | "safety" | "minor";
/** The interview as the current step leaves it. `turns` counts the content answers in `entries`. */
interface Draft {
  entries: TranscriptEntry[];
  state: InterviewState;
  turns: number;
}

/** "Retry once": the first call and one retry, then the script. */
const MODEL_ATTEMPTS = 2;

const FLAG_MESSAGES: Record<FlagKind, string> = {
  self_harm: INTERVIEW_SELF_HARM_MESSAGE,
  safety: INTERVIEW_SAFETY_MESSAGE,
  // Spec: Safety handling > under 18 shows the Edge cases under-18 message.
  minor: UNDER_18_MESSAGE,
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Starts the interview (once per response): the fixed opening and topic 1's question, with no model call. */
export async function startInterview(ctx: AppContext, p: InterviewParticipants): Promise<InterviewTurnResult> {
  const interviewId = randomUUID();
  const result = await inTransaction(ctx, async (tx) => {
    const now = tx.clock.now();
    if (!(await linkIsOpen(tx, p.requestId, now))) throw gone("This link has closed.");
    const response = await responseForStart(tx, p);
    // A minor's session has ended. Any other excluded response still gets the usual chat, so the device
    // can't tell that a safety report was filed; it is never extracted (see neverPooled).
    if (response.excludedReason === "minor") throw conflict("This chat has ended.");
    if (await hasInterview(tx, response.id)) throw conflict("The chat can only be done once.");

    const entries: TranscriptEntry[] = [
      interviewerEntry("opening", interviewOpening(p.firstName, p.context), now),
      interviewerEntry("question", fixedQuestion(FIRST_TOPIC, subjectOf(p, p.context)), now, {
        topic: FIRST_TOPIC,
        isProbe: false,
        fixed: true,
      }),
    ];
    const inserted = await tx.db
      .insert(interviews)
      .values({
        id: interviewId,
        responseId: response.id,
        requestId: p.requestId,
        promptVersion: INTERVIEW_PROMPT_VERSION,
        context: p.context,
        startedAt: now,
        state: initialState(),
        transcriptEnc: seal(tx, interviewId, entries),
      })
      .onConflictDoNothing()
      .returning({ id: interviews.id });
    if (inserted.length === 0) throw conflict("The chat can only be done once.");
    // A finished quick option made the response complete; while the chat runs it isn't.
    if (response.quickSubmittedAt !== null) await refreshResponse(tx, response.id);
    return { messages: chat(entries), ended: false, endKind: null } satisfies InterviewTurnResult;
  });
  ctx.logger.info("interview_started", { interview_id: interviewId, request_id: p.requestId });
  return result;
}

/**
 * One responder answer in; the next question (or an ending) out. If the link is no longer live
 * (Stop, expiry, the requester deleted the date or was suspended), the interview ends with the
 * closing message and what was said so far still goes to extraction.
 */
export async function submitAnswer(ctx: AppContext, p: InterviewParticipants, text: string): Promise<InterviewTurnResult> {
  const answer = readAnswer(text);
  const taken = await inTransaction(ctx, (tx) => takeAnswer(tx, p, answer));
  if (taken.kind === "finished") return taken.result;
  const outcome = await askInterviewer(ctx, p, taken);
  const applied = await inTransaction(ctx, (tx) => applyReply(tx, p, taken, outcome));
  // After the commit and outside any transaction, for every device alike; it never changes the result.
  const step = applied.step;
  if (step) {
    await recordQuietly(ctx, "interview_step", (recorder) =>
      recorder.interviewStep({
        interviewId: taken.interviewId,
        ...step,
        attempts: outcome.attempts,
        rejectedReplies: rejectedRepliesOf(outcome, step.replaced),
      }),
    );
  }
  return applied.result;
}

/** The responder tapped End. */
export async function endInterview(ctx: AppContext, p: InterviewParticipants): Promise<InterviewTurnResult> {
  return inTransaction(ctx, async (tx) => {
    const locked = await lockParticipantInterview(tx, p);
    if (!locked) throw conflict("There's no chat to end.");
    if (locked.row.endedAt !== null) throw conflict("This chat has already ended.");
    const { row } = locked;
    const ending = { entries: readEntries(tx, row), state: readState(row.state), turns: row.turns };
    return endNormally(tx, locked, ending, "responder_done", interviewClosing(p.firstName), tx.clock.now());
  });
}

/** Job: ends interviews the responder abandoned past the 10-minute cap. Returns how many it ended. */
export async function sweepStaleInterviews(ctx: AppContext): Promise<number> {
  const startedBefore = new Date(ctx.clock.now().getTime() - INTERVIEW_LIMITS.maxDurationMs);
  const ended = await endOpenInterviews(ctx, lt(interviews.startedAt, startedBefore), "abandoned");
  if (ended > 0) ctx.logger.info("interviews_swept", { count: ended });
  return ended;
}

/**
 * Ends every open chat on a link that was just closed (Stop or "This wasn't me", from any device).
 * Each ends as if End was tapped and goes to extraction, or is deleted if it is a second device's
 * (spec: Edge cases > Stop). Call it after closing the link. Returns how many it ended.
 */
export async function closeInterviewsForLink(ctx: AppContext, requestId: string): Promise<number> {
  return endOpenInterviews(ctx, eq(interviews.requestId, requestId), "closed");
}

// ---------------------------------------------------------------------------
// One answer: take it, ask the model, apply the reply
// ---------------------------------------------------------------------------

type TakenAnswer =
  | { kind: "finished"; result: InterviewTurnResult }
  | { kind: "ask_model"; interviewId: string; context: ResponderContext; quick: QuickTaps | null; draft: Draft };

/** What the model call came back with. */
interface ModelOutcome {
  /** Null when the model failed twice: the script takes over. */
  verdict: ReplyVerdict | null;
  failures: number;
  /** How each attempt went, in codes and numbers, for the test environment's recorder. */
  attempts: InterviewAttemptNote[];
  /** Each invalid reply's text, in attempt order (lead decision D-B): for the recorder only, never logged or returned. */
  invalidReplies: string[];
}

/** The interviewer line a turn appended, as the recorder describes it. */
interface AppliedStep {
  entryIndex: number;
  decision: InterviewStepDecision;
  replaced: Replacement | null;
}

/** Step 1: append the answer, then the fixed checks in the order the spec gives them. */
async function takeAnswer(tx: AppContext, p: InterviewParticipants, answer: string): Promise<TakenAnswer> {
  const now = tx.clock.now();
  const locked = await lockParticipantInterview(tx, p);
  if (!locked) throw conflict("There's no chat to answer.");
  if (locked.row.endedAt !== null) throw conflict("This chat has ended.");
  const { row } = locked;
  const command = isEndCommand(answer);
  const entries = [...readEntries(tx, row), responderEntry(command ? "command" : "answer", answer, now)];
  const state = readState(row.state);
  const closing = interviewClosing(p.firstName);
  const finished = (result: InterviewTurnResult): TakenAnswer => ({ kind: "finished", result });

  // "done" ends the chat at any point and isn't a turn.
  if (command) return finished(await endNormally(tx, locked, { entries, state, turns: row.turns }, "responder_done", closing, now));

  const draft: Draft = { entries, state: afterAnswer(state, answer), turns: row.turns + 1 };
  const screen = screenAnswer(answer, p.firstName);
  if (anyFlag(screen)) return finished(await endFlagged(tx, p, locked, draft, screen, "keyword_screen", now));
  if (!(await linkIsOpen(tx, row.requestId, now))) return finished(await endNormally(tx, locked, draft, "closed", closing, now));
  const cap = capReached(draft.turns, row.startedAt, now);
  if (cap) return finished(await endNormally(tx, locked, draft, cap, closing, now));

  await tx.db
    .update(interviews)
    .set({ turns: draft.turns, state: draft.state, transcriptEnc: seal(tx, row.id, draft.entries) })
    .where(eq(interviews.id, row.id));
  return { kind: "ask_model", interviewId: row.id, context: contextOf(row), quick: await loadQuickTaps(tx, row.responseId), draft };
}

/**
 * Step 2, outside any transaction: the model call, retried once on any failure or unusable reply,
 * except over the hourly ceiling, which holds until the hour ends, and when the provider refuses the
 * app's setup: a retry couldn't get through, and would be one more counted call.
 */
async function askInterviewer(
  ctx: AppContext,
  p: InterviewParticipants,
  taken: Extract<TakenAnswer, { kind: "ask_model" }>,
): Promise<ModelOutcome> {
  const subject = subjectOf(p, taken.context, taken.quick);
  const request = buildInterviewTurnRequest(ctx.config, {
    system: buildSystemPrompt({ ...subject, dateOfDate: p.dateOfDate, quick: taken.quick }),
    user: buildUserMessage(promptStateFor(taken.draft.state, taken.draft.turns), taken.draft.entries),
  });
  let failures = 0;
  const attempts: InterviewAttemptNote[] = [];
  const invalidReplies: string[] = [];
  for (let attempt = 1; attempt <= MODEL_ATTEMPTS; attempt += 1) {
    const result = await callModel(ctx, request);
    if (result.ok) {
      const parsed = parseInterviewerReply(result.text);
      const verdict = judgeReply(parsed);
      const note = { configProblem: null, latencyMs: result.latencyMs, servedModel: result.model, usage: result.usage ?? null };
      if (verdict.kind !== "invalid") {
        attempts.push({ outcome: "ok", problem: null, ...note });
        return { verdict, failures, attempts, invalidReplies };
      }
      attempts.push({ outcome: "invalid", problem: verdict.reason, ...note });
      invalidReplies.push(parsed.ok ? parsed.reply.message : result.text);
      ctx.logger.warn("interview_reply_invalid", { interview_id: taken.interviewId, attempt, reason: verdict.reason });
    } else {
      attempts.push({
        outcome: result.reason,
        problem: null,
        configProblem: result.configProblem ?? null,
        latencyMs: result.latencyMs,
        servedModel: result.servedModel ?? null,
        usage: result.usage ?? null,
      });
      logModelFailure(ctx, taken.interviewId, attempt, result);
    }
    failures += 1;
    if (!result.ok && (result.reason === "over_budget" || result.reason === "config_error")) break;
  }
  return { verdict: null, failures, attempts, invalidReplies };
}

/** A refused setup (decision 5) needs someone to fix it, so it is an error, naming the problem; any other failure is a warning. */
function logModelFailure(ctx: AppContext, interviewId: string, attempt: number, result: Extract<LlmJsonResult, { ok: false }>): void {
  if (result.reason === "config_error") {
    ctx.logger.error("interview_model_failed", {
      interview_id: interviewId,
      attempt,
      reason: result.reason,
      config_problem: result.configProblem,
      provider_status: result.httpStatus,
      latency_ms: result.latencyMs,
    });
    return;
  }
  ctx.logger.warn("interview_model_failed", {
    interview_id: interviewId,
    attempt,
    reason: result.reason,
    cause: result.detail,
    latency_ms: result.latencyMs,
  });
}

/**
 * The AI's replies the server didn't use for the line (lead decision D-B), in the order
 * src/server/staging/ai/lines.ts reads them: each invalid reply, then the valid question the
 * script's took the place of, when a rule replaced it.
 */
function rejectedRepliesOf(outcome: ModelOutcome, replaced: Replacement | null): string[] {
  const { verdict } = outcome;
  const replacedByRule = replaced === "follow_up_not_allowed" || replaced === "topic_not_forward";
  return replacedByRule && verdict?.kind === "question" ? [...outcome.invalidReplies, verdict.reply.message] : [...outcome.invalidReplies];
}

/** Whose words the line a step appended is: the AI's, the script's, or a fixed flag notice. */
export function stepDecisionOf(step: NextStep): InterviewStepDecision {
  switch (step.kind) {
    case "flagged":
      return "ai_flagged";
    case "closing":
      return step.replaced ? "script_closing" : "ai_closing";
    case "question":
      return step.fixed ? "script_question" : step.isProbe ? "ai_follow_up" : "ai_question";
  }
}

/** The client contract says completeJson never throws; a turn still mustn't fail if one does. */
async function callModel(ctx: AppContext, request: LlmJsonRequest): Promise<LlmJsonResult> {
  try {
    return await ctx.llm.completeJson(request);
  } catch (error) {
    return { ok: false, reason: "provider_error", latencyMs: 0, detail: error instanceof Error ? error.name : "unknown" };
  }
}

/**
 * Step 3: the server's decision on the model's reply, applied to the interview as it is now. Also
 * says which line it appended, and why, for the test environment's recorder; none for a turn the
 * chat had moved past.
 */
async function applyReply(
  tx: AppContext,
  p: InterviewParticipants,
  taken: Extract<TakenAnswer, { kind: "ask_model" }>,
  outcome: ModelOutcome,
): Promise<{ result: InterviewTurnResult; step: AppliedStep | null }> {
  const now = tx.clock.now();
  const locked = await lockInterviewById(tx, taken.interviewId);
  if (!locked) throw conflict("This chat has ended.");
  const { row } = locked;
  const flags = outcome.verdict?.kind === "flagged" ? outcome.verdict.flags : null;
  if (row.endedAt !== null || row.turns !== taken.draft.turns) {
    return { result: await supersededTurn(tx, p, locked, flags, taken.draft.entries, now), step: null };
  }

  const state = withModelFailures(readState(row.state), outcome.failures);
  const draft: Draft = { entries: readEntries(tx, row), state, turns: row.turns };
  const next = decideNextStep(state, outcome.verdict, subjectOf(p, contextOf(row), taken.quick));
  // Each path below appends its one line (question, closing or flag notice) to these entries.
  const step: AppliedStep = { entryIndex: draft.entries.length, decision: stepDecisionOf(next), replaced: next.kind === "flagged" ? null : next.replaced };
  if (next.kind === "flagged") return { result: await endFlagged(tx, p, locked, draft, next.flags, "interviewer_flag", now), step };
  if (next.replaced && next.replaced !== "model_failed") {
    tx.logger.info("interview_reply_replaced", { interview_id: row.id, rule: next.replaced });
  }
  if (next.kind === "closing") return { result: await endNormally(tx, locked, draft, "completed", interviewClosing(p.firstName), now), step };

  const question = interviewerEntry("question", next.text, now, { topic: next.topic, isProbe: next.isProbe, fixed: next.fixed });
  const entries = [...draft.entries, question];
  await tx.db
    .update(interviews)
    .set({ state: afterQuestion(state, next), transcriptEnc: seal(tx, row.id, entries) })
    .where(eq(interviews.id, row.id));
  return { result: { messages: chat([question]), ended: false, endKind: null }, step };
}

/**
 * The chat changed while the model was writing: End was tapped, the sweep or a closed link ended
 * it, or a second answer came in. The answer itself was already saved and screened. A flag from
 * the model still applies, because safety can't depend on timing; any other reply is dropped.
 */
async function supersededTurn(
  tx: AppContext,
  p: InterviewParticipants,
  locked: LockedInterview,
  flags: InterviewFlags | null,
  answeredEntries: TranscriptEntry[],
  now: Date,
): Promise<InterviewTurnResult> {
  const { row } = locked;
  if (flags && row.endedAt === null) {
    const draft = { entries: readEntries(tx, row), state: readState(row.state), turns: row.turns };
    return endFlagged(tx, p, locked, draft, flags, "interviewer_flag", now);
  }
  if (flags) return flagEndedInterview(tx, p, locked, flags, answeredEntries, now);
  if (row.endedAt !== null) return { messages: [], ended: true, endKind: endKindOf(row) };
  throw conflict("Another answer was sent at the same time.");
}

// ---------------------------------------------------------------------------
// Endings
// ---------------------------------------------------------------------------

interface Ending {
  turns: number;
  /** Omitted: the stored state and transcript are left as they are (the sweep and closed links). */
  state?: InterviewState;
  entries?: TranscriptEntry[];
}

/**
 * Every non-flag ending: completed, responder_done, turn_cap, time_cap, abandoned and closed.
 * A chat with at least one content answer goes to extraction; one without is finished at once.
 */
async function endNormally(
  tx: AppContext,
  locked: LockedInterview,
  ending: Ending,
  reason: NormalEnd,
  closingText: string | null,
  now: Date,
): Promise<InterviewTurnResult> {
  const { row, neverPooled } = locked;
  const closing = closingText === null ? null : interviewerEntry("closing", closingText, now);
  const entries = ending.entries && closing ? [...ending.entries, closing] : ending.entries;
  const extract = ending.turns > 0 && !neverPooled;
  await tx.db
    .update(interviews)
    .set({
      endedAt: now,
      endReason: reason,
      turns: ending.turns,
      ...(ending.state ? { state: ending.state } : {}),
      ...transcriptAtEnd(tx, row.id, entries, neverPooled, now),
      extractionStatus: extract ? "queued" : "skipped",
    })
    .where(eq(interviews.id, row.id));
  if (extract) {
    await enqueueJob(tx, { kind: "extract_interview", payload: { interviewId: row.id }, dedupeKey: `extract:${row.id}` });
  } else {
    await refreshResponse(tx, row.responseId);
  }
  tx.logger.info("interview_ended", { interview_id: row.id, end_reason: reason, turns: ending.turns, never_pooled: neverPooled });
  return { messages: closing ? chat([closing]) : [], ended: true, endKind: "closing" };
}

/**
 * A flag from the model or the keyword screen: the fixed message (self-harm wins, then safety, then
 * minor), never generated text. Nothing from the response reaches a report, and nothing is extracted.
 */
async function endFlagged(
  tx: AppContext,
  p: InterviewParticipants,
  locked: LockedInterview,
  draft: Draft,
  flags: InterviewFlags,
  source: SafetySource,
  now: Date,
): Promise<InterviewTurnResult> {
  const { row, neverPooled } = locked;
  const kind = primaryFlag(flags);
  const notice = interviewerEntry(kind, FLAG_MESSAGES[kind], now);
  const entries = [...draft.entries, notice];
  await tx.db
    .update(interviews)
    .set({
      endedAt: now,
      endReason: kind,
      turns: draft.turns,
      state: draft.state,
      safetyFlag: flags.safety,
      selfHarmFlag: flags.selfHarm,
      minorFlag: flags.minor,
      extractionStatus: "skipped",
      // A minor's chat is deleted at once; the row stays as a content-free record that the chat ended.
      ...transcriptAtEnd(tx, row.id, entries, flags.minor || neverPooled, now),
    })
    .where(eq(interviews.id, row.id));
  await applyFlagConsequences(tx, p, locked, flags, source, entries);
  logFlags(tx, row.id, flags, source);
  return { messages: chat([notice]), ended: true, endKind: kind };
}

/** A model flag that arrived after the chat had already ended: recorded without changing how it ended. */
async function flagEndedInterview(
  tx: AppContext,
  p: InterviewParticipants,
  locked: LockedInterview,
  flags: InterviewFlags,
  answeredEntries: TranscriptEntry[],
  now: Date,
): Promise<InterviewTurnResult> {
  const { row } = locked;
  const kind = primaryFlag(flags);
  const notice = interviewerEntry(kind, FLAG_MESSAGES[kind], now);
  const stored = row.transcriptEnc === null ? null : [...readEntries(tx, row), notice];
  const keepTranscript = stored !== null && !flags.minor;
  await tx.db
    .update(interviews)
    .set({
      safetyFlag: row.safetyFlag || flags.safety,
      selfHarmFlag: row.selfHarmFlag || flags.selfHarm,
      minorFlag: row.minorFlag || flags.minor,
      // An extraction still waiting in the queue must not run. What one already stored can't reach a
      // report (the exclusion below keeps the response out); the daily run deletes it, as the chat has ended.
      extractionStatus: row.extractionStatus === "queued" || row.extractionStatus === "pending" ? "skipped" : row.extractionStatus,
      ...(keepTranscript ? { transcriptEnc: seal(tx, row.id, stored) } : {}),
      ...(flags.minor ? { transcriptEnc: null, transcriptDeletedAt: row.transcriptDeletedAt ?? now, transcriptPurgeAfter: null } : {}),
    })
    .where(eq(interviews.id, row.id));
  // The stored transcript may already be gone (a second device's chat); the flagged answer is still in memory.
  await applyFlagConsequences(tx, p, locked, flags, "interviewer_flag", stored ?? [...answeredEntries, notice]);
  logFlags(tx, row.id, flags, "interviewer_flag");
  return { messages: chat([notice]), ended: true, endKind: kind };
}

/**
 * Safety goes to moderation with its own encrypted copy of the chat, which outlives the transcript.
 * Every flag keeps the response out of reports, quick taps included (excludeResponse; a minor's
 * answers are deleted at once). A safety flag on a second device's chat also keeps the link's pooled
 * response out, as any safety report does (spec: Edge cases > Safety report). That response keeps
 * its theme items, so the first device's chat still knows what it tapped and shows nothing of the
 * flag (CLAUDE.md invariants 3 and 7).
 */
async function applyFlagConsequences(
  tx: AppContext,
  p: InterviewParticipants,
  locked: LockedInterview,
  flags: InterviewFlags,
  source: SafetySource,
  entries: TranscriptEntry[],
): Promise<void> {
  const { row, isShadow } = locked;
  if (flags.safety) {
    await createSafetyReport(tx, {
      requestId: row.requestId,
      userId: (await linkOwnerId(tx, row.requestId)) ?? p.userId,
      source,
      category: "unspecified",
      transcript: chat(entries),
    });
  }
  // In this order, so the strongest reason is the one left on the response.
  if (flags.selfHarm) await excludeResponse(tx, row.responseId, "self_harm");
  if (flags.safety) await excludeResponse(tx, row.responseId, "safety");
  if (flags.minor) {
    await excludeResponse(tx, row.responseId, "minor");
    // Every link goes to someone the requester went out with: an under-18 signal sends them to review.
    await raiseMinorSignal(tx, (await linkOwnerId(tx, row.requestId)) ?? p.userId);
  }
  if (flags.safety && isShadow) {
    const pooled = await pooledResponseId(tx, row.requestId);
    if (pooled) await excludeResponse(tx, pooled, "safety");
  }
}

function logFlags(tx: AppContext, interviewId: string, flags: InterviewFlags, source: SafetySource): void {
  tx.logger.info("interview_flagged", {
    interview_id: interviewId,
    safety: flags.safety,
    self_harm: flags.selfHarm,
    minor: flags.minor,
    source,
  });
}

/**
 * The transcript columns at the end. Normally the transcript stays for extraction and is purged
 * RETENTION.transcriptDays after the interview. `deleteNow` (a minor, or a chat that can never be
 * pooled: spec, shadow responses are deleted when they end) deletes it at once.
 */
function transcriptAtEnd(tx: AppContext, interviewId: string, entries: TranscriptEntry[] | undefined, deleteNow: boolean, now: Date) {
  if (deleteNow) return { transcriptEnc: null, transcriptDeletedAt: now, transcriptPurgeAfter: null };
  return {
    ...(entries ? { transcriptEnc: seal(tx, interviewId, entries) } : {}),
    transcriptPurgeAfter: addDays(now, RETENTION.transcriptDays),
  };
}

/** Ends each open interview matching `where`, one transaction each, skipping any that ended meanwhile. */
async function endOpenInterviews(ctx: AppContext, where: SQL | undefined, reason: "abandoned" | "closed"): Promise<number> {
  const open = await ctx.db
    .select({ id: interviews.id })
    .from(interviews)
    .where(and(isNull(interviews.endedAt), where));
  let ended = 0;
  for (const { id } of open) {
    const didEnd = await inTransaction(ctx, async (tx) => {
      const locked = await lockInterviewById(tx, id);
      if (!locked || locked.row.endedAt !== null) return false;
      await endNormally(tx, locked, { turns: locked.row.turns }, reason, null, tx.clock.now());
      return true;
    });
    if (didEnd) ended += 1;
  }
  return ended;
}

function endKindOf(row: InterviewRow): InterviewTurnResult["endKind"] {
  return row.endReason === "safety" || row.endReason === "self_harm" || row.endReason === "minor" ? row.endReason : "closing";
}

// ---------------------------------------------------------------------------
// Data access
// ---------------------------------------------------------------------------

/**
 * Runs `work` in one transaction, passing a context whose db is the transaction. Everything inside
 * must use that context: on embedded PGlite a query on the outer handle would wait for the
 * transaction to finish. Never call the model inside one.
 */
function inTransaction<T>(ctx: AppContext, work: (tx: AppContext) => Promise<T>): Promise<T> {
  return ctx.db.transaction((db) => work({ ...ctx, db }));
}

/** Locks the interview of the caller's response: `p.responseId` when given, else the link's pooled response. */
async function lockParticipantInterview(tx: AppContext, p: InterviewParticipants): Promise<LockedInterview | null> {
  const response = p.responseId ? eq(interviews.responseId, p.responseId) : eq(responses.isShadow, false);
  return lockInterviewWhere(tx, and(eq(interviews.requestId, p.requestId), response));
}

async function lockInterviewById(tx: AppContext, interviewId: string): Promise<LockedInterview | null> {
  return lockInterviewWhere(tx, eq(interviews.id, interviewId));
}

async function lockInterviewWhere(tx: AppContext, where: SQL | undefined): Promise<LockedInterview | null> {
  const [found] = await tx.db
    .select({ row: interviews, isShadow: responses.isShadow, excludedReason: responses.excludedReason })
    .from(interviews)
    .innerJoin(responses, eq(responses.id, interviews.responseId))
    .where(where)
    .for("update", { of: interviews });
  if (!found) return null;
  return { row: found.row, isShadow: found.isShadow, neverPooled: found.isShadow || found.excludedReason !== null };
}

/**
 * What this device tapped in the quick option, for the interviewer (spec: {quick_summary}).
 * Read on every turn from the response itself, so it always matches what is stored. The taps stay
 * stored while this chat can read them, whatever other devices did or reported (excludeResponse,
 * retention/maintenance.ts), so what the interviewer knows depends only on what this device did.
 */
async function loadQuickTaps(tx: AppContext, responseId: string): Promise<QuickTaps | null> {
  const [response] = await tx.db
    .select({ submittedAt: responses.quickSubmittedAt, stage: responses.quickStage })
    .from(responses)
    .where(eq(responses.id, responseId));
  if (!response?.submittedAt) return null;
  const taps = await tx.db
    .select({ code: themeItems.code, polarity: themeItems.polarity })
    .from(themeItems)
    .where(and(eq(themeItems.responseId, responseId), eq(themeItems.source, "quick")))
    .orderBy(asc(themeItems.createdAt), asc(themeItems.code));
  const linesFor = (polarity: "positive" | "negative") =>
    taps.flatMap((tap) => (tap.polarity === polarity ? (displayLine(tap.code, polarity) ?? []) : []));
  const stage = (STAGES as readonly string[]).includes(response.stage ?? "") ? (response.stage as Stage) : null;
  const quick: QuickTaps = { worked: linesFor("positive"), didntWork: linesFor("negative"), stage };
  return quick.worked.length > 0 || quick.didntWork.length > 0 || stage !== null ? quick : null;
}

/** The response a new interview belongs to. */
async function responseForStart(tx: AppContext, p: InterviewParticipants): Promise<ResponseRow> {
  if (!p.responseId) return ensureResponse(tx, { id: p.requestId, userId: p.userId });
  const [response] = await tx.db
    .select()
    .from(responses)
    .where(and(eq(responses.id, p.responseId), eq(responses.requestId, p.requestId)));
  if (!response) throw notFound("This link isn't available.");
  return response;
}

async function hasInterview(tx: AppContext, responseId: string): Promise<boolean> {
  const [row] = await tx.db.select({ id: interviews.id }).from(interviews).where(eq(interviews.responseId, responseId));
  return row !== undefined;
}

/** Whether the link still takes answers: live, not past expiry, and its owner neither suspended nor banned. */
async function linkIsOpen(tx: AppContext, requestId: string, now: Date): Promise<boolean> {
  const [link] = await tx.db
    .select({ status: requests.status, expiresAt: requests.expiresAt, ownerStatus: users.status })
    .from(requests)
    .innerJoin(users, eq(users.id, requests.userId))
    .where(eq(requests.id, requestId));
  return link !== undefined && link.status === "live" && link.expiresAt.getTime() > now.getTime() && link.ownerStatus === "active";
}

async function linkOwnerId(tx: AppContext, requestId: string): Promise<string | null> {
  const [link] = await tx.db.select({ userId: requests.userId }).from(requests).where(eq(requests.id, requestId));
  return link?.userId ?? null;
}

async function pooledResponseId(tx: AppContext, requestId: string): Promise<string | null> {
  const [row] = await tx.db
    .select({ id: responses.id })
    .from(responses)
    .where(and(eq(responses.requestId, requestId), eq(responses.isShadow, false)));
  return row?.id ?? null;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** The route validates answers already; this keeps the service safe for any caller. */
function readAnswer(text: string): string {
  const answer = text.trim();
  if (!answer) throw badRequest("Type an answer first.");
  if (answer.length > INTERVIEW_LIMITS.maxAnswerChars) throw new AppError("payload_too_large", "That answer is too long.");
  return answer;
}

function subjectOf(p: InterviewParticipants, context: ResponderContext, quick: QuickTaps | null = null): ScriptSubject {
  return { firstName: p.firstName, pronoun: p.pronoun, context, turningPointKnown: namesAMoment(quick?.stage) };
}

/** The context the interview started with (fixed with the link). */
function contextOf(row: InterviewRow): ResponderContext {
  return row.context === "ended_after_dates" ? "ended_after_dates" : "single_date";
}

function readEntries(ctx: AppContext, row: InterviewRow): TranscriptEntry[] {
  const transcript = decryptTranscript(ctx.crypto, row.id, row.transcriptEnc);
  if (!transcript) throw new Error("interview transcript is missing");
  return transcript.entries;
}

function seal(ctx: AppContext, interviewId: string, entries: TranscriptEntry[]): string {
  return encryptTranscript(ctx.crypto, interviewId, { v: 1, entries });
}

function chat(entries: TranscriptEntry[]): ChatMessage[] {
  return visibleMessages({ v: 1, entries });
}

function interviewerEntry(
  kind: TranscriptEntry["kind"],
  text: string,
  now: Date,
  question?: { topic: number; isProbe: boolean; fixed: boolean },
): TranscriptEntry {
  return { role: "interviewer", kind, text, ...(question ?? {}), at: now.toISOString() };
}

function responderEntry(kind: "answer" | "command", text: string, now: Date): TranscriptEntry {
  return { role: "responder", kind, text, at: now.toISOString() };
}
