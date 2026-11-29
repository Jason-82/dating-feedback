import type { ExtractionReplyItem, ThemeItemDraft } from "./extraction/schema";
import type { Replacement } from "./interview/engine";
import { errorFields, type Logger } from "./logger";
import type {
  EXTRACTION_ATTEMPT_OUTCOMES,
  INTERVIEW_STEP_DECISIONS,
  ITEM_DROP_REASONS,
  InterviewAttemptOutcome,
  LlmConfigProblem,
  LlmEffort,
  LlmFailureReason,
  LlmPurpose,
  LlmUsage,
  Stage,
} from "@/lib/domain";

/**
 * The seam between production code and the test environment's AI testing tools
 * (src/server/staging/ai/). Production modules may import only this file, and only its types and
 * recordQuietly: the recorder itself exists only when APP_ENV=staging (ctx.testRecorder), and is
 * loaded there by dynamic import, so no production module imports staging code statically and no other
 * environment loads it (a build still emits it as a lazy server chunk, which nothing there loads).
 *
 * Every event here is something the server already knows when it happens. Recording it never changes
 * what happens: it runs outside transactions, after the work it describes, and a fault is logged and
 * dropped (recordQuietly).
 */

export type DropReason = (typeof ITEM_DROP_REASONS)[number];
export type ExtractionAttemptOutcome = (typeof EXTRACTION_ATTEMPT_OUTCOMES)[number];
export type InterviewStepDecision = (typeof INTERVIEW_STEP_DECISIONS)[number];

/** A theme the extraction model wrote that wasn't kept: as it wrote it, and the first rule it failed. */
export interface DroppedItem {
  /** Its position in the reply's items. */
  index: number;
  item: ExtractionReplyItem;
  reason: DropReason;
  /** The code once canonicalized, when it got that far (a taxonomy code, or a cleaned other.* label). */
  normalizedCode: string | null;
  /** For a duplicate: the index of the item kept in its place. */
  duplicateOf: number | null;
}

/** What the value rules made of a reply's items: the themes kept (with their source index) and the ones dropped. */
export interface ExplainedItems {
  kept: { index: number; item: ThemeItemDraft }[];
  dropped: DroppedItem[];
}

/** A model call's result as the recorder sees it, its text included: only the test environment ever holds one. */
export interface RecordedCall {
  ok: boolean;
  failure: LlmFailureReason | null;
  configProblem: LlmConfigProblem | null;
  httpStatus: number | null;
  /** The result's detail, sanitized: an error class or stop reason, never content. */
  errorClass: string | null;
  latencyMs: number;
  servedModel: string | null;
  usage: LlmUsage | null;
  fallbackUsed: boolean;
  /** The reply text, or what came back of a cut-off reply. */
  text: string | null;
}

/** One model attempt for an interview turn. Codes and numbers only. */
export interface InterviewAttemptNote {
  outcome: InterviewAttemptOutcome;
  /** For "invalid": why the reply couldn't be shown (INTERVIEW_REPLY_PROBLEMS). */
  problem: string | null;
  configProblem: LlmConfigProblem | null;
  latencyMs: number;
  servedModel: string | null;
  usage: LlmUsage | null;
}

/** The interviewer line a turn appended after its model call, and whose words it is. */
export interface InterviewStepEvent {
  interviewId: string;
  /** Index in the transcript's entries of the line appended. */
  entryIndex: number;
  decision: InterviewStepDecision;
  replaced: Replacement | null;
  attempts: InterviewAttemptNote[];
  /**
   * The AI's replies the server didn't use for this line (lead decision D-B), in attempt order: each
   * invalid reply's text, then the valid reply the script replaced (a follow-up that wasn't allowed,
   * a topic that didn't move forward). Empty when every reply was used or none came back.
   * Test environment only, encrypted, never logged, never in InterviewTurnResult.
   */
  rejectedReplies: string[];
}

/** What the server made of one extraction reply. */
export type ExtractionJudgement =
  | { kind: "usable"; safetyFlag: boolean; turningPointStage: Stage | null; explained: ExplainedItems }
  | { kind: "rejected"; outcome: Exclude<ExtractionAttemptOutcome, "usable">; issues: string[] };

/** One attempt of an extraction: the app's own (experimentId null) or a re-run's. */
export interface ExtractionAttemptEvent {
  interviewId: string;
  experimentId: string | null;
  /** One run of the extraction loop; its attempts share it. */
  runId: string;
  attempt: number;
  model: string;
  effort: LlmEffort;
  purpose: LlmPurpose;
  extractionVersion: string;
  promptFingerprint: string;
  /** System prompt plus user message length of the request sent. */
  promptChars: number;
  call: RecordedCall;
  judgement: ExtractionJudgement;
}

/** Test environment only: ctx.testRecorder is undefined everywhere else. Call outside transactions. */
export interface TestRecorder {
  interviewStep(event: InterviewStepEvent): Promise<void>;
  extractionAttempt(event: ExtractionAttemptEvent): Promise<void>;
  /** Deletes what the tools recorded about chats whose transcript is gone, and the call log past its days. */
  purgeExpired(): Promise<void>;
}

/**
 * Does nothing without a recorder; never throws: a fault is logged (test_recorder_failed, with what
 * and the error's class) and dropped, so recording can never change an interview turn or an extraction.
 * Takes the two fields it needs rather than the whole context, so any context shape can pass.
 */
export async function recordQuietly(
  ctx: { testRecorder?: TestRecorder; logger: Logger },
  what: "interview_step" | "extraction_attempt" | "purge",
  work: (recorder: TestRecorder) => Promise<void>,
): Promise<void> {
  const recorder = ctx.testRecorder;
  if (!recorder) return;
  try {
    await work(recorder);
  } catch (error) {
    ctx.logger.warn("test_recorder_failed", { what, ...errorFields(error) });
  }
}
