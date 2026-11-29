import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { AppContext } from "../context";
import { addDays } from "../clock";
import type { Db } from "../db/client";
import { interviews, requests, responses, themeItems, users } from "../db/schema";
import { decryptTranscript, responderAnswers, visibleMessages, type Transcript } from "../interview/transcript";
import { nextCallHour } from "../llm/ceiling";
import type { LlmJsonRequest, LlmJsonResult } from "../llm/types";
import { errorFields } from "../logger";
import { createSafetyReport } from "../moderation/safety";
import { evaluatePacePattern } from "../moderation/rules";
import { excludeResponse, refreshResponse } from "../responses/lifecycle";
import { RETENTION, type ResponderContext, type Stage } from "@/lib/domain";
import { buildExtractionRequest } from "./prompt";
import {
  cleanExtractionItems,
  parseExtractionReply,
  readTurningPointStage,
  type ReplyProblem,
  type ThemeItemDraft,
} from "./schema";

/**
 * The extraction worker (spec: Themes, pooling and reports > Extraction): a finished interview's
 * transcript in, coded theme items out.
 *
 * - The model call happens outside any transaction (on embedded PGlite a transaction holds the only
 *   connection). Every write happens in one short transaction that first locks the interview and
 *   checks it again, so a run that overlaps another run, or a safety flag that arrives meanwhile,
 *   never writes over what is there: items, the interview's status and the response's completion
 *   change together or not at all.
 * - A reply that can't be used is retried once with a note saying why; a second failure throws, and
 *   the job runner retries with backoff and calls markExtractionFailed after the last attempt. Each
 *   attempt is one model call (the client makes no retries of its own), so its time is bounded.
 * - When the app-wide hourly ceiling on model calls is reached (llm/ceiling.ts), the run throws
 *   ExtractionDeferredError instead: the job waits for the next hour without using up an attempt.
 * - A safety flag from the model stores nothing: the interview is flagged, the response leaves
 *   every report, and moderation gets a safety report with its own copy of the chat.
 *
 * Privacy: transcripts, model output and paraphrases never reach a log line or an error message;
 * logs carry ids, counts and fixed reason codes only.
 */
export const EXTRACTION_VERSION = "extraction-v1";

/** "Retry once": the first call and one retry. */
export const EXTRACTION_ATTEMPTS = 2;

export type ExtractionErrorCode = "invalid_reply" | "interview_open" | "transcript_unreadable";

/** A retryable failure. The message is fixed text: never model output or transcript content. */
export class ExtractionError extends Error {
  readonly code: ExtractionErrorCode;

  constructor(code: ExtractionErrorCode, message: string) {
    super(message);
    this.name = "ExtractionError";
    this.code = code;
  }
}

/**
 * The hourly ceiling on model calls is reached. Not a failure: the job runner queues the job again
 * for `retryAt`, the start of the next hour, and gives back the attempt.
 */
export class ExtractionDeferredError extends Error {
  readonly retryAt: Date;

  constructor(retryAt: Date) {
    super("The hourly model-call ceiling has been reached.");
    this.name = "ExtractionDeferredError";
    this.retryAt = retryAt;
  }
}

type InterviewRow = typeof interviews.$inferSelect;
type FinishedStatus = "done" | "skipped";

/** Why an interview gets no items. Logged as a fixed code. */
type SkipReason =
  | "safety_flagged"
  | "self_harm"
  | "minor"
  | "excluded"
  | "shadow"
  | "transcript_gone"
  | "no_answers"
  | "missing";

/** The interview with what extraction needs to know about its response and link. */
interface ExtractionSubject {
  interview: InterviewRow;
  isShadow: boolean;
  excludedReason: string | null;
  /** The requester who owns the link: a safety report concerns them. */
  ownerId: string;
  /** Their first name, which the scrubber removes from paraphrases and labels. Never sent anywhere. */
  ownerFirstName: string | null;
}

interface ModelResult {
  safetyFlag: boolean;
  turningPointStage: Stage | null;
  items: ThemeItemDraft[];
  dropped: number;
  attempts: number;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Job handler for `extract_interview`. Idempotent: an interview whose extraction is done or skipped
 * returns that status untouched. Returns "done" or "skipped"; throws ExtractionError on a retryable
 * failure (the job runner retries with backoff, then calls markExtractionFailed), and
 * ExtractionDeferredError when the hourly model-call ceiling is reached.
 */
export async function runExtraction(ctx: AppContext, interviewId: string): Promise<FinishedStatus> {
  const subject = await loadSubject(ctx.db, interviewId, { lock: false });
  if (!subject) {
    logSkipped(ctx, interviewId, "missing");
    return "skipped";
  }
  const finished = finishedStatusOf(subject.interview);
  if (finished) return finished;
  // The job is queued when the interview ends; one that runs earlier waits for the job runner's retry.
  if (subject.interview.endedAt === null) throw new ExtractionError("interview_open", "Extraction ran before the interview ended.");

  const early = reasonToSkip(subject);
  if (early) return finishSkipped(ctx, interviewId, early);

  const transcript = readTranscript(ctx, subject.interview);
  if (responderAnswers(transcript).length === 0) return finishSkipped(ctx, interviewId, "no_answers");

  const result = await extractThemes(ctx, subject, transcript);
  if (result.safetyFlag) return finishSafetyFlagged(ctx, interviewId, transcript);
  return finishDone(ctx, interviewId, result);
}

/**
 * Called by the job runner when extraction has failed for the last time. The interview adds no
 * items; the response can still count through its quick part. Never undoes a finished extraction.
 */
export async function markExtractionFailed(ctx: AppContext, interviewId: string): Promise<void> {
  const marked = await inTransaction(ctx, async (tx) => {
    const subject = await loadSubject(tx.db, interviewId, { lock: true });
    if (!subject || finishedStatusOf(subject.interview)) return false;
    await tx.db
      .update(interviews)
      .set({ extractionStatus: "failed", ...transcriptPurgeSchedule(subject.interview) })
      .where(eq(interviews.id, interviewId));
    await refreshResponse(tx, subject.interview.responseId);
    return true;
  });
  if (marked) ctx.logger.warn("extraction_failed", { interview_id: interviewId });
}

// ---------------------------------------------------------------------------
// Deciding what to do
// ---------------------------------------------------------------------------

function finishedStatusOf(interview: InterviewRow): FinishedStatus | null {
  return interview.extractionStatus === "done" || interview.extractionStatus === "skipped" ? interview.extractionStatus : null;
}

/** Anything that keeps an interview from being coded, in the order it is checked. */
function reasonToSkip(subject: ExtractionSubject): SkipReason | null {
  return reasonToStoreNothing(subject) ?? reasonNothingToCode(subject.interview);
}

/**
 * Conditions under which nothing from the interview may be stored, re-checked inside the write
 * transaction because they can change while the model is working (a late interviewer flag).
 * - Safety, self-harm and minor flags: nothing from the response may reach a report.
 * - An excluded response (a safety report through the link, say) can never be pooled.
 * - A second device's shadow response is never pooled; the interview service doesn't queue it either.
 */
function reasonToStoreNothing(subject: ExtractionSubject): SkipReason | null {
  const { interview } = subject;
  if (interview.safetyFlag) return "safety_flagged";
  if (interview.selfHarmFlag) return "self_harm";
  if (interview.minorFlag) return "minor";
  if (subject.excludedReason !== null) return "excluded";
  if (subject.isShadow) return "shadow";
  return null;
}

function reasonNothingToCode(interview: InterviewRow): SkipReason | null {
  if (interview.transcriptEnc === null || interview.transcriptDeletedAt !== null) return "transcript_gone";
  if (interview.turns === 0) return "no_answers";
  return null;
}

function contextOf(interview: InterviewRow): ResponderContext {
  return interview.context === "ended_after_dates" ? "ended_after_dates" : "single_date";
}

/** Decrypts the transcript. A transcript that can't be read is a retryable failure (a key ring change, say). */
function readTranscript(ctx: AppContext, interview: InterviewRow): Transcript {
  let transcript: Transcript | null;
  try {
    transcript = decryptTranscript(ctx.crypto, interview.id, interview.transcriptEnc);
  } catch {
    transcript = null;
  }
  if (!transcript || !Array.isArray(transcript.entries)) {
    throw new ExtractionError("transcript_unreadable", "The interview transcript could not be read.");
  }
  return transcript;
}

// ---------------------------------------------------------------------------
// The model
// ---------------------------------------------------------------------------

type LlmFailureReason = Extract<LlmJsonResult, { ok: false }>["reason"];
/** Why a model result couldn't be used, as logged: a failed call or an unusable reply. */
type RejectionProblem = `llm_${LlmFailureReason}` | ReplyProblem;

type Verdict =
  | { ok: true; result: Omit<ModelResult, "attempts"> }
  | { ok: false; problem: RejectionProblem; note: string };

/**
 * Asks the model, retrying once with a note on why the first reply couldn't be used. Over the
 * hourly ceiling it defers instead: no call can get through before the next hour.
 */
async function extractThemes(ctx: AppContext, subject: ExtractionSubject, transcript: Transcript): Promise<ModelResult> {
  const context = contextOf(subject.interview);
  let retryNote: string | null = null;
  for (let attempt = 1; attempt <= EXTRACTION_ATTEMPTS; attempt += 1) {
    const request = buildExtractionRequest(ctx.config, { context, entries: transcript.entries, retryNote });
    const result = await callModel(ctx, subject.interview.id, request);
    if (!result.ok && result.reason === "over_budget") throw new ExtractionDeferredError(nextCallHour(ctx.clock.now()));
    const verdict = judgeResult(result, subject, context);
    if (verdict.ok) return { ...verdict.result, attempts: attempt };
    ctx.logger.warn("extraction_reply_rejected", { interview_id: subject.interview.id, attempt, problem: verdict.problem });
    retryNote = verdict.note;
  }
  throw new ExtractionError("invalid_reply", `No usable model reply after ${EXTRACTION_ATTEMPTS} attempts.`);
}

/** The client reports failures as results; one that throws anyway counts as a provider error. */
async function callModel(ctx: AppContext, interviewId: string, request: LlmJsonRequest): Promise<LlmJsonResult> {
  try {
    return await ctx.llm.completeJson(request);
  } catch (error) {
    ctx.logger.warn("extraction_llm_threw", { interview_id: interviewId, ...errorFields(error) });
    return { ok: false, reason: "provider_error", latencyMs: 0 };
  }
}

const FAILURE_NOTES: Record<LlmFailureReason, string> = {
  refusal: "the request was declined",
  timeout: "the request timed out",
  max_tokens: "it was cut off before the end, so keep paraphrases short",
  provider_error: "the request failed",
  empty: "it was empty",
  // Never used for a note: an over-budget call defers the job before a retry (extractThemes).
  over_budget: "the request was not sent",
};

function retryNote(reason: string): string {
  return `Your previous reply could not be used: ${reason}. Reply again with only JSON that matches the schema.`;
}

/** Turns one model result into theme items, or a problem code and a retry note (fixed wording, schema paths). */
function judgeResult(result: LlmJsonResult, subject: ExtractionSubject, context: ResponderContext): Verdict {
  if (!result.ok) return { ok: false, problem: `llm_${result.reason}`, note: retryNote(FAILURE_NOTES[result.reason]) };
  const parsed = parseExtractionReply(result.text);
  if (!parsed.ok) {
    const why = parsed.problem === "not_json" ? "it was not valid JSON" : `it did not match the schema (${parsed.issues.join("; ")})`;
    return { ok: false, problem: parsed.problem, note: retryNote(why) };
  }
  const { reply } = parsed;
  // A flagged reply's items are never looked at: nothing from a safety case is stored.
  const cleaned = reply.safety_flag
    ? { items: [], dropped: reply.items.length }
    : cleanExtractionItems(reply.items, { requesterFirstName: subject.ownerFirstName });
  return {
    ok: true,
    result: {
      safetyFlag: reply.safety_flag,
      turningPointStage: readTurningPointStage(reply.turning_point_stage, context),
      items: cleaned.items,
      dropped: cleaned.dropped,
    },
  };
}

// ---------------------------------------------------------------------------
// Writing the outcome (one transaction each)
// ---------------------------------------------------------------------------

type StoreOutcome =
  | { kind: "stored"; responseId: string }
  /** Another run finished first, or the interview service took a flag path: left as it is. */
  | { kind: "already"; status: FinishedStatus }
  | { kind: "skipped"; reason: SkipReason };

/** Stores the items and finishes the interview and its response, unless something changed meanwhile. */
async function finishDone(ctx: AppContext, interviewId: string, result: ModelResult): Promise<FinishedStatus> {
  const outcome = await inTransaction(ctx, async (tx): Promise<StoreOutcome> => {
    const subject = await loadSubject(tx.db, interviewId, { lock: true });
    if (!subject) return { kind: "skipped", reason: "missing" };
    const finished = finishedStatusOf(subject.interview);
    if (finished) return { kind: "already", status: finished };
    const changed = reasonToStoreNothing(subject);
    if (changed) {
      await markSkipped(tx, subject);
      return { kind: "skipped", reason: changed };
    }
    await storeItems(tx, subject.interview, result);
    return { kind: "stored", responseId: subject.interview.responseId };
  });

  switch (outcome.kind) {
    case "already":
      return outcome.status;
    case "skipped":
      logSkipped(ctx, interviewId, outcome.reason);
      return "skipped";
    case "stored":
      ctx.logger.info("extraction_done", {
        interview_id: interviewId,
        response_id: outcome.responseId,
        items: result.items.length,
        dropped: result.dropped,
        attempts: result.attempts,
      });
      return "done";
  }
}

/** Inside a transaction holding the interview's lock: the items, the finished interview, the response. */
async function storeItems(tx: AppContext, interview: InterviewRow, result: ModelResult): Promise<void> {
  const now = tx.clock.now();
  const rows = result.items.map((item) => themeItemRow(tx, interview, item, now));
  if (rows.length > 0) await tx.db.insert(themeItems).values(rows);
  await tx.db
    .update(interviews)
    .set({
      extractionStatus: "done",
      extractedAt: now,
      extractionVersion: EXTRACTION_VERSION,
      turningPointStage: result.turningPointStage,
      ...transcriptPurgeSchedule(interview),
    })
    .where(eq(interviews.id, interview.id));
  await refreshResponse(tx, interview.responseId);
  // Pace pattern (spec: Safety handling): a requester with "Moved too fast physically" from 2+ responders goes to review.
  const [owner] = await tx.db.select({ userId: responses.userId }).from(responses).where(eq(responses.id, interview.responseId));
  if (owner) await evaluatePacePattern(tx, owner.userId);
}

/**
 * The model set safety_flag: store no items (and remove any an overlapping run stored), flag the
 * interview, keep the response out of every report (quick taps included) and send moderation a
 * report with a snapshot of the chat as the responder saw it. Skipped when the interview service
 * already took a flag path for this chat, so a case is never reported twice and a minor's deleted
 * chat is never copied.
 */
async function finishSafetyFlagged(ctx: AppContext, interviewId: string, transcript: Transcript): Promise<FinishedStatus> {
  const reported = await inTransaction(ctx, async (tx) => {
    const subject = await loadSubject(tx.db, interviewId, { lock: true });
    if (!subject || reasonToStoreNothing(subject)) return false;
    const { interview } = subject;
    const now = tx.clock.now();
    await tx.db
      .update(interviews)
      .set({
        safetyFlag: true,
        extractionStatus: "skipped",
        extractedAt: now,
        extractionVersion: EXTRACTION_VERSION,
        // An overlapping run may have finished first: nothing it derived may stay.
        turningPointStage: null,
        ...transcriptPurgeSchedule(interview),
      })
      .where(eq(interviews.id, interviewId));
    // The exclusion keeps the response's quick taps (the daily run deletes them now that the chat has
    // ended), so the items derived from this chat are removed here.
    await tx.db.delete(themeItems).where(eq(themeItems.interviewId, interviewId));
    await excludeResponse(tx, interview.responseId, "safety");
    await createSafetyReport(tx, {
      requestId: interview.requestId,
      userId: subject.ownerId,
      source: "extraction_flag",
      category: "unspecified",
      transcript: visibleMessages(transcript),
    });
    await refreshResponse(tx, interview.responseId);
    return true;
  });
  if (reported) ctx.logger.info("extraction_safety_flag", { interview_id: interviewId });
  else logSkipped(ctx, interviewId, "safety_flagged");
  return "skipped";
}

/** Skips the interview (no model call, no items) and lets the response finish without it. */
async function finishSkipped(ctx: AppContext, interviewId: string, reason: SkipReason): Promise<FinishedStatus> {
  const outcome = await inTransaction(ctx, async (tx): Promise<{ status: FinishedStatus; marked: boolean }> => {
    const subject = await loadSubject(tx.db, interviewId, { lock: true });
    if (!subject) return { status: "skipped", marked: false };
    const finished = finishedStatusOf(subject.interview);
    if (finished) return { status: finished, marked: false };
    await markSkipped(tx, subject);
    return { status: "skipped", marked: true };
  });
  if (outcome.marked) logSkipped(ctx, interviewId, reason);
  return outcome.status;
}

/** Inside a transaction holding the interview's lock. */
async function markSkipped(tx: AppContext, subject: ExtractionSubject): Promise<void> {
  await tx.db
    .update(interviews)
    .set({ extractionStatus: "skipped", ...transcriptPurgeSchedule(subject.interview) })
    .where(eq(interviews.id, subject.interview.id));
  await refreshResponse(tx, subject.interview.responseId);
}

function themeItemRow(ctx: AppContext, interview: InterviewRow, item: ThemeItemDraft, now: Date): typeof themeItems.$inferInsert {
  const id = randomUUID();
  const paraphrase = item.paraphrase;
  return {
    id,
    responseId: interview.responseId,
    interviewId: interview.id,
    source: "interview",
    code: item.code,
    polarity: item.polarity,
    kind: item.kind,
    stage: item.stage,
    paraphraseEnc: paraphrase === null ? null : ctx.crypto.encrypt(paraphrase, { table: "theme_items", column: "paraphrase", id }),
    paraphrasePurgeAfter: paraphrase === null ? null : addDays(now, RETENTION.paraphraseDays),
    specificity: item.specificity,
    confidence: item.confidence,
    createdAt: now,
  };
}

/**
 * The spec has the extraction worker schedule transcript deletion. The interview service sets the
 * date when the chat ends; this only fills it in if it is somehow missing, so a transcript is never
 * kept past RETENTION.transcriptDays after the interview.
 */
function transcriptPurgeSchedule(interview: InterviewRow): { transcriptPurgeAfter?: Date } {
  if (interview.transcriptEnc === null || interview.transcriptPurgeAfter !== null) return {};
  return { transcriptPurgeAfter: addDays(interview.endedAt ?? interview.startedAt, RETENTION.transcriptDays) };
}

// ---------------------------------------------------------------------------
// Data access
// ---------------------------------------------------------------------------

/**
 * Runs `work` in one transaction with a context whose db is the transaction. Everything inside must
 * use that context: on embedded PGlite a query on the outer handle would wait for the transaction.
 */
function inTransaction<T>(ctx: AppContext, work: (tx: AppContext) => Promise<T>): Promise<T> {
  return ctx.db.transaction((db) => work({ ...ctx, db }));
}

/** The interview, its response's pooling state and the link owner; `lock` takes the interview's row lock. */
async function loadSubject(db: Db, interviewId: string, options: { lock: boolean }): Promise<ExtractionSubject | null> {
  const query = db
    .select({
      interview: interviews,
      isShadow: responses.isShadow,
      excludedReason: responses.excludedReason,
      ownerId: requests.userId,
      ownerFirstName: users.firstName,
    })
    .from(interviews)
    .innerJoin(responses, eq(responses.id, interviews.responseId))
    .innerJoin(requests, eq(requests.id, interviews.requestId))
    .innerJoin(users, eq(users.id, requests.userId))
    .where(eq(interviews.id, interviewId));
  const [row] = options.lock ? await query.for("update", { of: interviews }) : await query;
  return row ?? null;
}

function logSkipped(ctx: AppContext, interviewId: string, reason: SkipReason): void {
  ctx.logger.info("extraction_skipped", { interview_id: interviewId, reason });
}
