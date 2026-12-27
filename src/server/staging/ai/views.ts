import type { TestAttemptView, TestCallView, TestDroppedItemView, TestItemView, TestStoredItem } from "@/lib/contracts";
import {
  INTERVIEW_ATTEMPT_OUTCOMES,
  LLM_CONFIG_PROBLEMS,
  POLARITIES,
  type LlmConfigProblem,
  type LlmEffort,
  type LlmFailureReason,
  type LlmPurpose,
  type Polarity,
} from "@/lib/domain";
import { displayLine } from "@/lib/taxonomy";
import type { AppContext } from "../../context";
import type { testExtractionAttempts, testInterviewSteps, testLlmCalls, themeItems } from "../../db/schema";
import type { ThemeItemDraft } from "../../extraction/schema";
import type { Replacement } from "../../interview/engine";
import type { DroppedItem, InterviewAttemptNote, InterviewStepDecision } from "../../test-recorder";
import {
  isUnreadable,
  openStepReplies,
  plainAttemptOf,
  readableOrNull,
  usageFromColumns,
  type CaseResultAttempt,
  type CaseResultOutput,
  type Opened,
  type PlainAttempt,
} from "./codecs";
import type { ChatStep } from "./lines";
import { modelLabel } from "./models";
import { costOfUsage } from "./pricing";

/**
 * The AI testing tools' rows as the pages show them. Content is decrypted here, so a caller that
 * reads chat content writes the staff access log first (guard.ts). The current prompt fingerprint is
 * passed in: the extraction module owns the function that computes it.
 */

export type TestAttemptSource = TestAttemptView["source"];

export interface AttemptViewOptions {
  source: TestAttemptSource;
  currentFingerprint: string;
}

/** One test_extraction_attempts row: the app's own extraction ("app") or a re-run's ("experiment"). */
export function attemptView(
  ctx: Pick<AppContext, "crypto">,
  row: typeof testExtractionAttempts.$inferSelect,
  options: AttemptViewOptions,
): TestAttemptView {
  return plainAttemptView(plainAttemptOf(ctx.crypto, row), options);
}

/** An attempt with its content already opened: a decrypted row, or one a test case kept from its chat. */
export function plainAttemptView(attempt: PlainAttempt, options: AttemptViewOptions): TestAttemptView {
  const reply = replyItems(attempt.rawReply);
  return {
    id: attempt.id,
    runId: attempt.runId,
    attempt: attempt.attempt,
    source: options.source,
    at: attempt.at,
    model: attempt.model,
    modelLabel: modelLabel(attempt.model),
    servedModel: attempt.servedModel,
    effort: attempt.effort,
    promptFingerprint: attempt.promptFingerprint,
    promptIsCurrent: attempt.promptFingerprint === options.currentFingerprint,
    outcome: attempt.outcome,
    configProblem: attempt.configProblem,
    httpStatus: attempt.httpStatus,
    issues: attempt.issues,
    latencyMs: attempt.latencyMs,
    usage: attempt.usage,
    cost: costOfUsage(attempt.model, attempt.usage, { fallbackUsed: attempt.fallbackUsed }),
    fallbackUsed: attempt.fallbackUsed,
    rawReply: attempt.rawReply,
    kept: attempt.items ? attempt.items.kept.map(({ index, item }) => itemView(item, index, writtenParaphrase(reply, index))) : null,
    dropped: attempt.items ? attempt.items.dropped.map(droppedItemView) : null,
    safetyFlag: attempt.safetyFlag,
    turningPointStage: attempt.turningPointStage,
    unreadable: attempt.unreadable,
  };
}

/**
 * A test-case result's attempts: the content-free attempts column, with what its output kept. The
 * replies line up with the attempts by position; the themes, flag and turning point belong to the
 * last usable attempt.
 */
export function caseAttemptsView(input: {
  resultId: string;
  run: { id: string; extractionVersion: string; promptFingerprint: string };
  /** When the result finished (or started); attempts carry no time of their own. */
  at: Date;
  currentFingerprint: string;
  attempts: readonly CaseResultAttempt[];
  output: Opened<CaseResultOutput>;
}): TestAttemptView[] {
  const output = readableOrNull(input.output);
  const unreadable = isUnreadable(input.output);
  const usableAt = input.attempts.map((attempt) => attempt.outcome).lastIndexOf("usable");
  return input.attempts.map((attempt, position) => {
    const usable = position === usableAt;
    return plainAttemptView(
      {
        id: `${input.resultId}:${attempt.attempt}`,
        runId: input.run.id,
        attempt: attempt.attempt,
        at: input.at.toISOString(),
        model: attempt.model,
        servedModel: attempt.servedModel,
        effort: attempt.effort,
        extractionVersion: input.run.extractionVersion,
        promptFingerprint: input.run.promptFingerprint,
        promptChars: attempt.promptChars,
        outcome: attempt.outcome,
        configProblem: attempt.configProblem,
        httpStatus: attempt.httpStatus,
        issues: attempt.issues,
        latencyMs: attempt.latencyMs,
        fallbackUsed: attempt.fallbackUsed,
        usage: attempt.usage,
        safetyFlag: usable ? (output?.safetyFlag ?? null) : null,
        turningPointStage: usable ? (output?.turningPointStage ?? null) : null,
        rawReply: output?.rawReplies[position] ?? null,
        items: usable && output?.kept && output.dropped ? { kept: output.kept, dropped: output.dropped } : null,
        unreadable,
      },
      { source: "test_case", currentFingerprint: input.currentFingerprint },
    );
  });
}

/**
 * A kept theme. `writtenParaphrase` is the summary as the AI wrote it, before the scrub: undefined
 * when that isn't known (paraphraseChange null), null or "" when it wrote none.
 */
export function itemView(draft: ThemeItemDraft, index: number | null, writtenParaphrase?: string | null): TestItemView {
  return {
    index,
    code: draft.code,
    line: displayLine(draft.code, draft.polarity),
    polarity: draft.polarity,
    kind: draft.kind,
    stage: draft.stage,
    specificity: draft.specificity,
    confidence: draft.confidence,
    paraphrase: draft.paraphrase,
    paraphraseChange: paraphraseChange(writtenParaphrase, draft.paraphrase),
  };
}

function paraphraseChange(written: string | null | undefined, scrubbed: string | null): TestItemView["paraphraseChange"] {
  if (written === undefined) return null;
  const original = (written ?? "").trim();
  if (original === "") return scrubbed === null ? "none" : "changed";
  if (scrubbed === null) return "removed";
  return scrubbed === original ? "same" : "changed";
}

/** A dropped theme, as the model wrote it, with the rule that dropped it. */
export function droppedItemView(dropped: DroppedItem): TestDroppedItemView {
  const { item } = dropped;
  const polarity = (POLARITIES as readonly string[]).includes(item.polarity) ? (item.polarity as Polarity) : null;
  return {
    index: dropped.index,
    wrote: {
      code: item.code,
      polarity: item.polarity,
      kind: item.kind,
      stage: item.stage,
      specificity: item.specificity,
      confidence: item.confidence,
      paraphrase: item.paraphrase ?? null,
    },
    reason: dropped.reason,
    duplicateOf: dropped.duplicateOf,
    normalizedCode: dropped.normalizedCode,
    line: dropped.normalizedCode && polarity ? displayLine(dropped.normalizedCode, polarity) : null,
  };
}

/** A theme the app stored for the chat, its paraphrase decrypted (theme_items:paraphrase:<id>). */
export function storedItemView(ctx: Pick<AppContext, "crypto">, row: typeof themeItems.$inferSelect): TestStoredItem {
  let paraphrase: string | null = null;
  if (row.paraphraseEnc !== null) {
    try {
      paraphrase = ctx.crypto.decrypt(row.paraphraseEnc, { table: "theme_items", column: "paraphrase", id: row.id });
    } catch {
      paraphrase = null;
    }
  }
  const draft = {
    code: row.code,
    polarity: row.polarity,
    kind: row.kind,
    stage: row.stage,
    specificity: row.specificity,
    confidence: row.confidence,
    paraphrase,
  } as ThemeItemDraft;
  return {
    ...itemView(draft, null),
    themeItemId: row.id,
    // The 90-day purge clears the ciphertext and keeps the purge time.
    paraphraseDeleted: row.paraphraseEnc === null && row.paraphrasePurgeAfter !== null,
  };
}

/** One model call from the content-free log. */
export function callView(row: typeof testLlmCalls.$inferSelect): TestCallView {
  const usage = usageFromColumns(row);
  return {
    id: row.id,
    at: row.calledAt.toISOString(),
    purpose: row.purpose as LlmPurpose,
    model: row.model,
    modelLabel: modelLabel(row.model),
    servedModel: row.servedModel,
    effort: row.effort as LlmEffort,
    outcome: row.outcome as "ok" | LlmFailureReason,
    configProblem: row.configProblem as LlmConfigProblem | null,
    errorClass: row.errorClass,
    httpStatus: row.httpStatus,
    fallbackUsed: row.fallbackUsed,
    latencyMs: row.latencyMs,
    usage,
    cost: costOfUsage(row.model, usage, { fallbackUsed: row.fallbackUsed }),
  };
}

/** A test_interview_steps row for chatLines, its unused replies decrypted (none if they can't be). */
export function chatStepOf(ctx: Pick<AppContext, "crypto">, row: typeof testInterviewSteps.$inferSelect): ChatStep {
  return {
    entryIndex: row.entryIndex,
    decision: row.decision as InterviewStepDecision,
    replaced: row.replaced as Replacement | null,
    attempts: attemptNotesOf(row.attempts),
    rejectedReplies: readableOrNull(openStepReplies(ctx.crypto, row.id, row.repliesEnc)) ?? [],
  };
}

/** The attempts column read back; an element not in its shape is left out. */
function attemptNotesOf(value: unknown): InterviewAttemptNote[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isAttemptNote);
}

function isAttemptNote(value: unknown): value is InterviewAttemptNote {
  if (typeof value !== "object" || value === null) return false;
  const note = value as Record<string, unknown>;
  return (
    (INTERVIEW_ATTEMPT_OUTCOMES as readonly unknown[]).includes(note.outcome) &&
    (note.problem === null || typeof note.problem === "string") &&
    (note.configProblem === null || (LLM_CONFIG_PROBLEMS as readonly unknown[]).includes(note.configProblem)) &&
    typeof note.latencyMs === "number" &&
    (note.servedModel === null || typeof note.servedModel === "string") &&
    (note.usage === null || isUsage(note.usage))
  );
}

function isUsage(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const usage = value as Record<string, unknown>;
  return ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"].every((key) => typeof usage[key] === "number");
}

/** Every summary in a reply as the AI wrote it, before the scrub, those of dropped themes included. */
export function writtenSummaries(rawReply: string | null): string[] {
  const items = replyItems(rawReply);
  return (items ?? []).flatMap((_, index) => writtenParaphrase(items, index) ?? []);
}

/** The items of a raw reply, when it parses as JSON with an items array; otherwise null. */
function replyItems(rawReply: string | null): unknown[] | null {
  if (rawReply === null) return null;
  try {
    const value: unknown = JSON.parse(rawReply);
    const items = typeof value === "object" && value !== null ? (value as { items?: unknown }).items : undefined;
    return Array.isArray(items) ? items : null;
  } catch {
    return null;
  }
}

/** The paraphrase the AI wrote for the item at `index`: undefined when unknown, null when it wrote none. */
function writtenParaphrase(items: unknown[] | null, index: number): string | null | undefined {
  if (items === null) return undefined;
  const item = items[index];
  if (typeof item !== "object" || item === null) return undefined;
  const paraphrase = (item as { paraphrase?: unknown }).paraphrase;
  return typeof paraphrase === "string" ? paraphrase : null;
}
