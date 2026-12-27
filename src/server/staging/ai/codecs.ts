import { randomUUID } from "node:crypto";
import { z } from "zod";
import { TestCaseResultAttempt, TestFoundWord, type TestCaseResultAttempt as CaseResultAttemptShape } from "@/lib/contracts";
import {
  EXTRACTION_ATTEMPT_OUTCOMES,
  ITEM_DROP_REASONS,
  KINDS,
  LLM_CONFIG_PROBLEMS,
  LLM_EFFORTS,
  POLARITIES,
  PRONOUNS,
  STAGES,
  TRANSCRIPT_ENTRY_KINDS,
  type ExtractionAttemptOutcome,
  type LlmConfigProblem,
  type LlmEffort,
  type LlmFailureReason,
  type LlmPurpose,
  type LlmUsage,
  type Pronoun,
  type Stage,
  type TranscriptEntryKind,
} from "@/lib/domain";
import type { FieldCrypto } from "../../crypto/fields";
import type { testExtractionAttempts, testLlmCalls } from "../../db/schema";
import type { TranscriptEntry } from "../../interview/transcript";
import type { DroppedItem, ExplainedItems, ExtractionAttemptEvent, ExtractionJudgement, RecordedCall } from "../../test-recorder";

/**
 * The single home of how the AI testing tools' tables hold content: every encrypted column's AAD
 * (table:column:id, the column named without _enc), the shape of what it holds, and the rows built
 * from the recorder's events. Opening never throws and never puts content in an error: a missing
 * value opens as null, and one that can't be decrypted or doesn't have its shape as UNREADABLE.
 */

/** Where each encrypted column's ciphertext is bound (with the row's id). */
export const TEST_AAD = {
  stepReplies: { table: "test_interview_steps", column: "replies" },
  attemptRawReply: { table: "test_extraction_attempts", column: "raw_reply" },
  attemptItems: { table: "test_extraction_attempts", column: "items" },
  gradeNotes: { table: "test_grades", column: "notes" },
  caseTitle: { table: "test_cases", column: "title" },
  caseTranscript: { table: "test_cases", column: "transcript" },
  caseResponder: { table: "test_cases", column: "responder" },
  caseMustNotAppear: { table: "test_cases", column: "must_not_appear" },
  caseNotes: { table: "test_cases", column: "notes" },
  caseOriginal: { table: "test_cases", column: "original" },
  resultOutput: { table: "test_case_results", column: "output" },
} as const;
type Where = (typeof TEST_AAD)[keyof typeof TEST_AAD];

/** What opening a value that can't be decrypted, or isn't in its shape, gives. */
export const UNREADABLE: Readonly<{ unreadable: true }> = Object.freeze({ unreadable: true });
export type Unreadable = typeof UNREADABLE;
/** An opened column: the value, null when there was none, or UNREADABLE. */
export type Opened<T> = T | null | Unreadable;

export function isUnreadable(value: unknown): value is Unreadable {
  return typeof value === "object" && value !== null && (value as { unreadable?: unknown }).unreadable === true;
}

/** The value, or null for none and for UNREADABLE alike. */
export function readableOrNull<T>(value: Opened<T>): T | null {
  return value === null || isUnreadable(value) ? null : value;
}

function sealString(crypto: FieldCrypto, where: Where, id: string, value: string): string {
  return crypto.encrypt(value, { ...where, id });
}

function sealJson(crypto: FieldCrypto, where: Where, id: string, value: unknown): string {
  return crypto.encryptJson(value, { ...where, id });
}

function openString(crypto: FieldCrypto, where: Where, id: string, envelope: string | null): Opened<string> {
  if (envelope === null) return null;
  try {
    return crypto.decrypt(envelope, { ...where, id });
  } catch {
    return UNREADABLE;
  }
}

function openJson<T>(crypto: FieldCrypto, where: Where, id: string, envelope: string | null, schema: z.ZodType<T>): Opened<T> {
  if (envelope === null) return null;
  let value: unknown;
  try {
    value = crypto.decryptJson<unknown>(envelope, { ...where, id });
  } catch {
    return UNREADABLE;
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : UNREADABLE;
}

// ---------------------------------------------------------------------------
// Shapes of what the encrypted columns hold
// ---------------------------------------------------------------------------

const int = z.number().int();

const ThemeItemDraftShape = z.object({
  code: z.string(),
  polarity: z.enum(POLARITIES),
  kind: z.enum(KINDS),
  stage: z.enum(STAGES),
  paraphrase: z.string().nullable(),
  specificity: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  confidence: z.number(),
});

/** A reply item as the model wrote it (ExtractionReplyItem in extraction/schema.ts). */
const ReplyItemShape = z.object({
  code: z.string(),
  polarity: z.string(),
  kind: z.string(),
  stage: z.string(),
  paraphrase: z.string().nullish(),
  specificity: z.number(),
  confidence: z.number(),
});

const DroppedItemShape = z.object({
  index: int,
  item: ReplyItemShape,
  reason: z.enum(ITEM_DROP_REASONS),
  normalizedCode: z.string().nullable(),
  duplicateOf: int.nullable(),
});

const ExplainedItemsShape: z.ZodType<ExplainedItems> = z.object({
  kept: z.array(z.object({ index: int, item: ThemeItemDraftShape })),
  dropped: z.array(DroppedItemShape),
});

const UsageShape = z.object({ inputTokens: int, outputTokens: int, cacheReadTokens: int, cacheWriteTokens: int });

/** A saved chat line: the transcript entry without its time. */
export interface TestCaseEntry {
  role: "interviewer" | "responder";
  kind: TranscriptEntryKind;
  text: string;
  topic?: number;
  isProbe?: boolean;
  fixed?: boolean;
}

/** test_cases.transcript_enc. */
export interface TestCaseTranscript {
  v: 1;
  entries: TestCaseEntry[];
}

const TestCaseTranscriptShape: z.ZodType<TestCaseTranscript> = z.object({
  v: z.literal(1),
  entries: z.array(
    z.object({
      role: z.enum(["interviewer", "responder"]),
      kind: z.enum(TRANSCRIPT_ENTRY_KINDS),
      text: z.string(),
      topic: int.optional(),
      isProbe: z.boolean().optional(),
      fixed: z.boolean().optional(),
    }),
  ),
});

/** A chat's entries as a test case keeps them: what was said and by what, never when. */
export function caseTranscriptOf(entries: readonly TranscriptEntry[]): TestCaseTranscript {
  return {
    v: 1,
    entries: entries.map((entry) => ({
      role: entry.role,
      kind: entry.kind,
      text: entry.text,
      ...(entry.topic === undefined ? {} : { topic: entry.topic }),
      ...(entry.isProbe === undefined ? {} : { isProbe: entry.isProbe }),
      ...(entry.fixed === undefined ? {} : { fixed: entry.fixed }),
    })),
  };
}

/** A case's lines as extraction takes them. It never reads a line's time and a case keeps none, so `at` stands in for every one. */
export function transcriptEntriesOf(entries: readonly TestCaseEntry[], at: Date): TranscriptEntry[] {
  return entries.map((entry) => ({ ...entry, at: at.toISOString() }));
}

/** test_cases.responder_enc: what the extraction input needs about the people (the scrubber removes the first name). */
export interface TestCaseResponder {
  requesterFirstName: string | null;
  pronoun: Pronoun | null;
  /** The date's day (YYYY-MM-DD), when the date was still on file. */
  dateOfDate: string | null;
}

const TestCaseResponderShape: z.ZodType<TestCaseResponder> = z.object({
  requesterFirstName: z.string().nullable(),
  pronoun: z.enum(PRONOUNS).nullable(),
  dateOfDate: z.string().nullable(),
});

/**
 * One extraction attempt with its content opened: a test_extraction_attempts row decrypted, or one of
 * the attempts a test case kept from its chat (test_cases.original_enc). Times as ISO strings.
 */
export interface PlainAttempt {
  id: string;
  runId: string;
  attempt: number;
  at: string;
  model: string;
  servedModel: string | null;
  effort: LlmEffort;
  extractionVersion: string;
  promptFingerprint: string;
  promptChars: number;
  outcome: ExtractionAttemptOutcome;
  configProblem: LlmConfigProblem | null;
  httpStatus: number | null;
  issues: string[];
  latencyMs: number;
  fallbackUsed: boolean;
  usage: LlmUsage | null;
  safetyFlag: boolean | null;
  turningPointStage: Stage | null;
  rawReply: string | null;
  items: ExplainedItems | null;
  /** Its content couldn't be decrypted: rawReply and items are null. */
  unreadable: boolean;
}

const PlainAttemptShape: z.ZodType<PlainAttempt> = z.object({
  id: z.string(),
  runId: z.string(),
  attempt: int,
  at: z.string(),
  model: z.string(),
  servedModel: z.string().nullable(),
  effort: z.enum(LLM_EFFORTS),
  extractionVersion: z.string(),
  promptFingerprint: z.string(),
  promptChars: int,
  outcome: z.enum(EXTRACTION_ATTEMPT_OUTCOMES),
  configProblem: z.enum(LLM_CONFIG_PROBLEMS).nullable(),
  httpStatus: int.nullable(),
  issues: z.array(z.string()),
  latencyMs: int,
  fallbackUsed: z.boolean(),
  usage: UsageShape.nullable(),
  safetyFlag: z.boolean().nullable(),
  turningPointStage: z.enum(STAGES).nullable(),
  rawReply: z.string().nullable(),
  items: ExplainedItemsShape.nullable(),
  unreadable: z.boolean(),
});

/** test_cases.original_enc: the chat's own extraction attempts when it was saved (decision 3). */
export interface TestCaseOriginal {
  v: 1;
  attempts: PlainAttempt[];
}

const TestCaseOriginalShape: z.ZodType<TestCaseOriginal> = z.object({ v: z.literal(1), attempts: z.array(PlainAttemptShape) });

/**
 * test_case_results.output_enc: each attempt's reply in attempt order (null for a failed call), and
 * from the usable one, the kept and dropped themes, the flag and the turning point; with them, the
 * words a written case's summaries mustn't hold that were found in it.
 */
export interface CaseResultOutput {
  rawReplies: (string | null)[];
  kept: ExplainedItems["kept"] | null;
  dropped: DroppedItem[] | null;
  safetyFlag: boolean | null;
  turningPointStage: Stage | null;
  /** Left out when nothing was checked, as in every result from before written chats existed. */
  foundWords?: TestFoundWord[];
}

const CaseResultOutputShape: z.ZodType<CaseResultOutput> = z.object({
  rawReplies: z.array(z.string().nullable()),
  kept: z.array(z.object({ index: int, item: ThemeItemDraftShape })).nullable(),
  dropped: z.array(DroppedItemShape).nullable(),
  safetyFlag: z.boolean().nullable(),
  turningPointStage: z.enum(STAGES).nullable(),
  foundWords: z.array(TestFoundWord).optional(),
});

// ---------------------------------------------------------------------------
// Seal and open, per encrypted column
// ---------------------------------------------------------------------------

/** test_interview_steps.replies_enc (lead decision D-B). No replies: null, so no ciphertext. */
export function sealStepReplies(crypto: FieldCrypto, stepId: string, replies: readonly string[]): string | null {
  return replies.length === 0 ? null : sealJson(crypto, TEST_AAD.stepReplies, stepId, replies);
}
export function openStepReplies(crypto: FieldCrypto, stepId: string, envelope: string | null): Opened<string[]> {
  return openJson(crypto, TEST_AAD.stepReplies, stepId, envelope, z.array(z.string()));
}

export function sealRawReply(crypto: FieldCrypto, attemptId: string, text: string): string {
  return sealString(crypto, TEST_AAD.attemptRawReply, attemptId, text);
}
export function openRawReply(crypto: FieldCrypto, attemptId: string, envelope: string | null): Opened<string> {
  return openString(crypto, TEST_AAD.attemptRawReply, attemptId, envelope);
}

export function sealAttemptItems(crypto: FieldCrypto, attemptId: string, items: ExplainedItems): string {
  return sealJson(crypto, TEST_AAD.attemptItems, attemptId, items);
}
export function openAttemptItems(crypto: FieldCrypto, attemptId: string, envelope: string | null): Opened<ExplainedItems> {
  return openJson(crypto, TEST_AAD.attemptItems, attemptId, envelope, ExplainedItemsShape);
}

export function sealGradeNotes(crypto: FieldCrypto, gradeId: string, notes: string): string {
  return sealString(crypto, TEST_AAD.gradeNotes, gradeId, notes);
}
export function openGradeNotes(crypto: FieldCrypto, gradeId: string, envelope: string | null): Opened<string> {
  return openString(crypto, TEST_AAD.gradeNotes, gradeId, envelope);
}

export function sealCaseTitle(crypto: FieldCrypto, caseId: string, title: string): string {
  return sealString(crypto, TEST_AAD.caseTitle, caseId, title);
}
export function openCaseTitle(crypto: FieldCrypto, caseId: string, envelope: string | null): Opened<string> {
  return openString(crypto, TEST_AAD.caseTitle, caseId, envelope);
}

export function sealCaseTranscript(crypto: FieldCrypto, caseId: string, transcript: TestCaseTranscript): string {
  return sealJson(crypto, TEST_AAD.caseTranscript, caseId, transcript);
}
export function openCaseTranscript(crypto: FieldCrypto, caseId: string, envelope: string | null): Opened<TestCaseTranscript> {
  return openJson(crypto, TEST_AAD.caseTranscript, caseId, envelope, TestCaseTranscriptShape);
}

export function sealCaseResponder(crypto: FieldCrypto, caseId: string, responder: TestCaseResponder): string {
  return sealJson(crypto, TEST_AAD.caseResponder, caseId, responder);
}
export function openCaseResponder(crypto: FieldCrypto, caseId: string, envelope: string | null): Opened<TestCaseResponder> {
  return openJson(crypto, TEST_AAD.caseResponder, caseId, envelope, TestCaseResponderShape);
}

/** test_cases.must_not_appear_enc: a written chat's words and phrases. */
export function sealCaseMustNotAppear(crypto: FieldCrypto, caseId: string, phrases: readonly string[]): string {
  return sealJson(crypto, TEST_AAD.caseMustNotAppear, caseId, phrases);
}
export function openCaseMustNotAppear(crypto: FieldCrypto, caseId: string, envelope: string | null): Opened<string[]> {
  return openJson(crypto, TEST_AAD.caseMustNotAppear, caseId, envelope, z.array(z.string()));
}

export function sealCaseNotes(crypto: FieldCrypto, caseId: string, notes: string): string {
  return sealString(crypto, TEST_AAD.caseNotes, caseId, notes);
}
export function openCaseNotes(crypto: FieldCrypto, caseId: string, envelope: string | null): Opened<string> {
  return openString(crypto, TEST_AAD.caseNotes, caseId, envelope);
}

export function sealCaseOriginal(crypto: FieldCrypto, caseId: string, original: TestCaseOriginal): string {
  return sealJson(crypto, TEST_AAD.caseOriginal, caseId, original);
}
export function openCaseOriginal(crypto: FieldCrypto, caseId: string, envelope: string | null): Opened<TestCaseOriginal> {
  return openJson(crypto, TEST_AAD.caseOriginal, caseId, envelope, TestCaseOriginalShape);
}

export function sealResultOutput(crypto: FieldCrypto, resultId: string, output: CaseResultOutput): string {
  return sealJson(crypto, TEST_AAD.resultOutput, resultId, output);
}
export function openResultOutput(crypto: FieldCrypto, resultId: string, envelope: string | null): Opened<CaseResultOutput> {
  return openJson(crypto, TEST_AAD.resultOutput, resultId, envelope, CaseResultOutputShape);
}

// ---------------------------------------------------------------------------
// Rows and elements built from what the recorder and the run engine see
// ---------------------------------------------------------------------------

/** The token columns for a call's usage, all null without one. */
export function usageColumns(usage: LlmUsage | null) {
  return {
    inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
    cacheReadTokens: usage?.cacheReadTokens ?? null,
    cacheWriteTokens: usage?.cacheWriteTokens ?? null,
  };
}

/** A call's usage back from its token columns; null unless input and output were recorded. */
export function usageFromColumns(row: {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
}): LlmUsage | null {
  if (row.inputTokens === null || row.outputTokens === null) return null;
  return {
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens ?? 0,
    cacheWriteTokens: row.cacheWriteTokens ?? 0,
  };
}

/** An error class or stop reason as the call log keeps it: [A-Za-z0-9_.:-], at most 80 characters (as failJob does). */
export function sanitizeErrorClass(detail: string | null | undefined): string | null {
  if (!detail) return null;
  return detail.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 80) || null;
}

/** The attempt's outcome: a failed call is llm_<reason>, else what the server judged the reply to be. */
export function attemptOutcomeOf(call: Pick<RecordedCall, "ok" | "failure">, judgement: ExtractionJudgement): ExtractionAttemptOutcome {
  if (!call.ok) return llmOutcome(call.failure ?? "provider_error");
  return judgement.kind === "usable" ? "usable" : judgement.outcome;
}

function llmOutcome(reason: LlmFailureReason): ExtractionAttemptOutcome {
  return `llm_${reason}`;
}

/** A test_extraction_attempts row for one recorded attempt, its reply and themes sealed under the row's id. */
export function attemptRowFromEvent(
  crypto: FieldCrypto,
  event: ExtractionAttemptEvent,
  row: { id: string; createdAt: Date },
): typeof testExtractionAttempts.$inferInsert {
  const { call, judgement } = event;
  const usable = call.ok && judgement.kind === "usable" ? judgement : null;
  const issues = judgement.kind === "rejected" && judgement.issues.length > 0 ? judgement.issues : null;
  return {
    id: row.id,
    interviewId: event.interviewId,
    experimentId: event.experimentId,
    runId: event.runId,
    attempt: event.attempt,
    model: event.model,
    servedModel: call.servedModel,
    effort: event.effort,
    extractionVersion: event.extractionVersion,
    promptFingerprint: event.promptFingerprint,
    promptChars: event.promptChars,
    outcome: attemptOutcomeOf(call, judgement),
    configProblem: call.configProblem,
    httpStatus: call.httpStatus,
    issues,
    safetyFlag: usable ? usable.safetyFlag : null,
    turningPointStage: usable ? usable.turningPointStage : null,
    keptCount: usable ? usable.explained.kept.length : null,
    droppedCount: usable ? usable.explained.dropped.length : null,
    latencyMs: Math.max(0, Math.round(call.latencyMs)),
    fallbackUsed: call.fallbackUsed,
    ...usageColumns(call.usage),
    rawReplyEnc: call.text === null ? null : sealRawReply(crypto, row.id, call.text),
    itemsEnc: usable ? sealAttemptItems(crypto, row.id, usable.explained) : null,
    createdAt: row.createdAt,
  };
}

/** A test_extraction_attempts row with its content opened. */
export function plainAttemptOf(crypto: FieldCrypto, row: typeof testExtractionAttempts.$inferSelect): PlainAttempt {
  const rawReply = openRawReply(crypto, row.id, row.rawReplyEnc);
  const items = openAttemptItems(crypto, row.id, row.itemsEnc);
  return {
    id: row.id,
    runId: row.runId,
    attempt: row.attempt,
    at: row.createdAt.toISOString(),
    model: row.model,
    servedModel: row.servedModel,
    effort: row.effort as LlmEffort,
    extractionVersion: row.extractionVersion,
    promptFingerprint: row.promptFingerprint,
    promptChars: row.promptChars,
    outcome: row.outcome as ExtractionAttemptOutcome,
    configProblem: row.configProblem as LlmConfigProblem | null,
    httpStatus: row.httpStatus,
    issues: Array.isArray(row.issues) ? row.issues.filter((issue): issue is string => typeof issue === "string") : [],
    latencyMs: row.latencyMs,
    fallbackUsed: row.fallbackUsed,
    usage: usageFromColumns(row),
    safetyFlag: row.safetyFlag,
    turningPointStage: row.turningPointStage as Stage | null,
    rawReply: readableOrNull(rawReply),
    items: readableOrNull(items),
    unreadable: isUnreadable(rawReply) || isUnreadable(items),
  };
}

/** A test_llm_calls row: what one call was for and how it went. Never its text, nor any id of a person or chat. */
export function callLogRow(
  request: { purpose: LlmPurpose; model: string; effort: LlmEffort },
  call: RecordedCall,
  calledAt: Date,
): typeof testLlmCalls.$inferInsert {
  return {
    id: randomUUID(),
    calledAt,
    purpose: request.purpose,
    model: request.model,
    servedModel: call.servedModel,
    effort: request.effort,
    outcome: call.ok ? "ok" : (call.failure ?? "provider_error"),
    configProblem: call.configProblem,
    errorClass: sanitizeErrorClass(call.errorClass),
    httpStatus: call.httpStatus,
    fallbackUsed: call.fallbackUsed,
    latencyMs: Math.max(0, Math.round(call.latencyMs)),
    ...usageColumns(call.usage),
  };
}

/** What a test-case result keeps of each attempt, in the clear: no text. */
export type CaseResultAttempt = CaseResultAttemptShape;

/** One attempt of a test case, for test_case_results.attempts. */
export function caseResultAttempt(record: {
  attempt: number;
  model: string;
  effort: LlmEffort;
  promptChars: number;
  call: RecordedCall;
  judgement: ExtractionJudgement;
}): CaseResultAttempt {
  const { call, judgement } = record;
  return {
    attempt: record.attempt,
    model: record.model,
    servedModel: call.servedModel,
    effort: record.effort,
    outcome: attemptOutcomeOf(call, judgement),
    configProblem: call.configProblem,
    httpStatus: call.httpStatus,
    issues: judgement.kind === "rejected" ? [...judgement.issues] : [],
    latencyMs: Math.max(0, Math.round(call.latencyMs)),
    promptChars: record.promptChars,
    usage: call.usage,
    fallbackUsed: call.fallbackUsed,
  };
}

/** A result's attempts column read back; anything not in its shape is left out. */
export function caseResultAttemptsOf(value: unknown): CaseResultAttempt[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((element) => {
    const parsed = TestCaseResultAttempt.safeParse(element);
    return parsed.success ? [parsed.data] : [];
  });
}

/** What a test-case result seals: each reply, and what the last usable attempt made of its reply. */
export function caseResultOutputOf(records: readonly { call: RecordedCall; judgement: ExtractionJudgement }[]): CaseResultOutput {
  const usable = [...records].reverse().find((record) => record.call.ok && record.judgement.kind === "usable");
  const judged = usable?.judgement.kind === "usable" ? usable.judgement : null;
  return {
    rawReplies: records.map((record) => record.call.text),
    kept: judged ? judged.explained.kept : null,
    dropped: judged ? judged.explained.dropped : null,
    safetyFlag: judged ? judged.safetyFlag : null,
    turningPointStage: judged ? judged.turningPointStage : null,
  };
}
