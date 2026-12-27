import { and, asc, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import {
  TestCaseExpected,
  TestCaseQuickTaps,
  TestExportQuery,
  TestRunEstimate,
  type TestAttemptView,
  type TestCallView,
  type TestChatLine,
  type TestExperimentView,
  type TestExportPart,
  type TestGradeView,
  type TestRunResultView,
  type TestRunSummary,
  type TestScore,
  type TestStoredItem,
} from "@/lib/contracts";
import {
  INTERVIEW_END_REASONS,
  RETENTION,
  STAGES,
  TEST_TOOLS,
  type InterviewEndReason,
  type LinkStatus,
  type LlmEffort,
  type Polarity,
  type Pronoun,
  type ResponderContext,
  type Stage,
  type TestCaseOrigin,
  type TestRunScope,
  type TestRunStatus,
  type TestSkipReason,
  type TestWaitingReason,
} from "@/lib/domain";
import { displayLine, TAXONOMY_V1, TAXONOMY_VERSION, type TaxonomyGroup } from "@/lib/taxonomy";
import { addDays, realNow } from "../../clock";
import { TEST_MODEL_CATALOG, type ModelPrice } from "../../config";
import type { AppContext } from "../../context";
import { shownLinkStatus } from "../../dates/summary";
import type { Db } from "../../db/client";
import {
  dates,
  interviews,
  requests,
  responses,
  testCaseResults,
  testCaseRuns,
  testCases,
  testExperiments,
  testExtractionAttempts,
  testGrades,
  testInterviewSteps,
  testLlmCalls,
  themeItems,
  users,
} from "../../db/schema";
import { notFound } from "../../errors";
import { EXTRACTION_VERSION } from "../../extraction/extract";
import { EXTRACTION_SYSTEM_PROMPT, extractionPromptFingerprint } from "../../extraction/prompt";
import { INTERVIEWER_SYSTEM_PROMPT_TEMPLATE } from "../../interview/prompt";
import { INTERVIEW_PROMPT_VERSION } from "../../interview/service";
import { decryptTranscript, type TranscriptEntry } from "../../interview/transcript";
import { LIST_ACCESS_OBJECT_ID, parseBody, type StaffActor } from "../../moderation/access-log";
import { lastUsable, runsNewestFirst, skipReasonOf } from "./answers";
import { isUnreadable, openCaseMustNotAppear, openCaseNotes, openCaseOriginal, openCaseResponder, openCaseTranscript, readableOrNull } from "./codecs";
import { experimentStatusOf } from "./experiments";
import { gradesTheExtraction, gradeViewOf } from "./grades";
import { assertTestToolsCaller, logTestToolsRead } from "./guard";
import { chatLines } from "./lines";
import { modelLabel } from "./models";
import { sumCosts } from "./pricing";
import { expectedFromGrade, extractedFromKept, scoreExtraction, summarizeScores, type Extracted } from "./scoring";
import { changesOf, NEWEST_CASES_FIRST, resultView, summarizedResultOf, titleOf, type ResultChange, type ResultWithRun } from "./test-cases";
import { attemptView, callView, chatStepOf, plainAttemptView, storedItemView } from "./views";

/**
 * "Download test data (JSON)" (final design 5.9 and 11, decision 10): every answer to a test link with
 * its chat, what the AI sent back, the themes it kept and dropped, the founder's grades and notes and
 * the re-runs; and every test case with its runs. Meant to be handed to Claude to suggest prompt and
 * model changes. Staff only, the test environment only.
 *
 * - Each download writes one staff access-log row (LIST_ACCESS_OBJECT_ID: a read of many) before
 *   anything is decrypted.
 * - Never in a file: emails, date labels, link tokens or addresses, any token, session or resume
 *   hash, rate-limit or grouping keys, staff members, safety-report details. A requester is a
 *   pseudonym that means something only inside the one file (requester.key), with their first name,
 *   which the scrubber works from.
 * - What the tools recorded about a chat (its interviewer steps, extraction attempts, re-runs and
 *   notes) is read only while its transcript exists, as on the pages.
 * - Files come in parts, so each stays well under the host's 4.5 MB response limit: at most
 *   TEST_TOOLS.exportAnswersPerPart answers or exportCasesPerPart cases, and fewer when they carry many
 *   re-runs or results, packed by a size estimated from stored lengths and counts alone (listing the
 *   parts reads no chat). The model-call log and the runs go in each kind's first part. A part that is
 *   still too heavy once built goes without what the AI sent back for its re-runs and results, and
 *   says so (outputsLeftOut).
 */

export const TEST_EXPORT_FORMAT = "date-feedback-test-data";
export const TEST_EXPORT_VERSION = 1;
/** The newest model calls the first answers part holds, so a busy fortnight can't make it too big to download. */
export const EXPORTED_MODEL_CALLS = 1000;

const KIND_LABELS: Record<TestExportQuery["kind"], string> = { answers: "Answers", cases: "Test cases" };
const PER_PART: Record<TestExportQuery["kind"], number> = { answers: TEST_TOOLS.exportAnswersPerPart, cases: TEST_TOOLS.exportCasesPerPart };

/** How many re-runs per answer, and results per case, come with what the AI sent back. */
interface OutputLimits {
  experiments: number;
  results: number;
}
const WITH_OUTPUTS: OutputLimits = { experiments: TEST_TOOLS.exportExperimentsWithOutput, results: TEST_TOOLS.exportResultsWithOutput };
const SCORES_ONLY: OutputLimits = { experiments: 0, results: 0 };

// ---------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------

export interface TestExportFile {
  format: typeof TEST_EXPORT_FORMAT;
  version: typeof TEST_EXPORT_VERSION;
  kind: TestExportQuery["kind"];
  page: number;
  pages: number;
  /** Real time. */
  exportedAt: string;
  /** The test environment's own clock, which may run ahead of real time. */
  testTime: string;
  readme: Record<string, string>;
  versions: { interviewPrompt: string; extraction: string; extractionPromptFingerprint: string; taxonomy: number };
  configured: { interview: { model: string; effort: LlmEffort }; extraction: { model: string; effort: LlmEffort } };
  prompts: { extractionSystem: string; interviewerTemplate: string };
  taxonomy: { code: string; group: TaxonomyGroup; negativeLine: string | null; positiveLine: string | null }[];
  models: { id: string; label: string; price: ModelPrice; longPromptPrice: (ModelPrice & { aboveInputTokens: number }) | null }[];
  answers?: ExportedAnswer[];
  modelCalls?: TestCallView[];
  modelCallsInLog?: number;
  testCases?: ExportedCase[];
  testCaseRuns?: ExportedRun[];
  /** Set when the part was too heavy with what the AI sent back for its re-runs and results, so every one comes with its scores only. */
  outputsLeftOut?: true;
}

export interface ExportedAnswer {
  responseId: string;
  createdAt: string;
  requester: { key: string; firstName: string | null };
  link: { context: ResponderContext; dateOfDate: string | null; status: LinkStatus };
  secondDevice: boolean;
  excludedReason: "safety" | "self_harm" | "minor" | null;
  completedAt: string | null;
  inReport: boolean;
  quick: { submittedAt: string; worked: QuickTap[]; didntWork: QuickTap[]; stage: Stage | null } | null;
  chat: {
    promptVersion: string;
    endReason: InterviewEndReason | null;
    turns: number;
    startedAt: string;
    endedAt: string | null;
    flags: { safety: boolean; selfHarm: boolean; minor: boolean };
    transcriptDeleted: boolean;
    /** The transcript is there but couldn't be decrypted. */
    transcriptUnreadable: boolean;
    lines: TestChatLine[];
  } | null;
  extraction: {
    status: "pending" | "queued" | "done" | "failed" | "skipped";
    skipReason: TestSkipReason | null;
    version: string | null;
    extractedAt: string | null;
    turningPointStage: Stage | null;
    safetyFlag: boolean;
    stored: TestStoredItem[];
    attempts: TestAttemptView[];
  } | null;
  grade: TestGradeView | null;
  /** Newest first: the latest few with their attempts, the older ones with their scores only. */
  experiments: ExportedExperiment[];
}

export type ExportedExperiment = (TestExperimentView & { withOutput: true }) | (Omit<TestExperimentView, "attempts"> & { withOutput: false });

interface QuickTap {
  code: string;
  line: string | null;
}

export interface ExportedCase {
  id: string;
  origin: TestCaseOrigin;
  /** The file a written chat was loaded from. */
  sourceFile: string | null;
  title: string;
  context: ResponderContext;
  createdAt: string;
  updatedAt: string;
  lines: TestChatLine[];
  quickTaps: { worked: QuickTap[]; didntWork: QuickTap[]; stage: Stage | null } | null;
  responder: { requesterFirstName: string | null; pronoun: Pronoun | null; dateOfDate: string | null };
  expected: TestCaseExpected;
  /** A written chat's names, places and quoted phrases. */
  mustNotAppear: string[];
  notes: string | null;
  original: { attempts: TestAttemptView[]; score: TestScore | null } | null;
  sourceVersions: { extraction: string | null; extractionPromptFingerprint: string | null; interviewPrompt: string | null };
  /** Newest first: the latest few with what the AI sent back, the older ones with their scores only. */
  results: ExportedResult[];
}

export type ExportedResult =
  | (TestRunResultView & { withOutput: true })
  | (Omit<TestRunResultView, "attempts" | "caseTitle" | "foundWords"> & { withOutput: false });

export interface ExportedRun {
  id: string;
  model: string;
  modelLabel: string;
  effort: LlmEffort;
  scope: TestRunScope;
  status: TestRunStatus;
  waiting: TestWaitingReason | null;
  extractionVersion: string;
  promptFingerprint: string;
  promptIsCurrent: boolean;
  estimate: TestRunEstimate | null;
  cases: number;
  createdAt: string;
  finishedAt: string | null;
  summary: TestRunSummary;
}

// ---------------------------------------------------------------------------
// Parts
// ---------------------------------------------------------------------------

/**
 * The files to download: answers then test cases, newest first, in parts packed by estimated size.
 * Lengths and counts only, so nothing is decrypted and no access-log row is written.
 */
export async function exportParts(ctx: AppContext, staff: StaffActor): Promise<TestExportPart[]> {
  assertTestToolsCaller(ctx, staff);
  const kinds = ["answers", "cases"] as const;
  const partitions = await Promise.all(kinds.map((kind) => partitionOf(ctx, kind)));
  return kinds.flatMap((kind, index) => {
    const { total, parts } = partitions[index]!;
    return parts.map((range, part) => {
      const page = part + 1;
      return { kind, page, label: partLabel(kind, range, total), href: `/api/staff/test/export?kind=${kind}&page=${page}` };
    });
  });
}

/**
 * One part as a file, and the name to save it under. The access-log row comes first; a part that
 * doesn't exist (past the last page) is not found and reads nothing.
 */
export async function buildExportPart(ctx: AppContext, staff: StaffActor, query: TestExportQuery): Promise<{ filename: string; file: TestExportFile }> {
  assertTestToolsCaller(ctx, staff);
  const { kind, page } = parseBody(TestExportQuery, query);
  const { parts } = await partitionOf(ctx, kind);
  const range = parts[page - 1];
  if (!range) throw notFound();
  // Spec (Security): every staff read of chat content goes in the access log, before any of it is decrypted.
  await logTestToolsRead(ctx, staff, "export", LIST_ACCESS_OBJECT_ID);

  const exportedAt = realNow(ctx.clock);
  const header = fileHeader(ctx, { kind, page, pages: parts.length, exportedAt });
  const rows = { offset: range.start, limit: range.end - range.start };
  let file = await partFile(ctx, header, rows, WITH_OUTPUTS);
  // The estimate is generous, but what a model sends back can be long: never hand the host a file it would refuse.
  if (jsonBytes(file) > TEST_TOOLS.exportPartMaxBytes) file = { ...(await partFile(ctx, header, rows, SCORES_ONLY)), outputsLeftOut: true };
  // The logger drops any field whose name says "answer", so the count goes by "responses".
  ctx.logger.info("test_data_exported", {
    kind,
    page,
    responses: file.answers?.length ?? 0,
    cases: file.testCases?.length ?? 0,
    outputs_left_out: file.outputsLeftOut === true,
  });
  return { filename: `test-data-${kind}-${exportedAt.toISOString().slice(0, 10)}-${page}.json`, file };
}

async function partFile(ctx: AppContext, header: TestExportFile, rows: { offset: number; limit: number }, limits: OutputLimits): Promise<TestExportFile> {
  if (header.kind === "answers") {
    return { ...header, answers: await exportedAnswers(ctx, rows, limits), ...(header.page === 1 ? await modelCallLog(ctx) : {}) };
  }
  return { ...header, testCases: await exportedCases(ctx, rows, limits), ...(header.page === 1 ? { testCaseRuns: await exportedRuns(ctx) } : {}) };
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** "Answers 1–50", "Test cases 51–74", "Answers (none yet)". */
function partLabel(kind: TestExportQuery["kind"], range: PartRange, total: number): string {
  if (total === 0) return `${KIND_LABELS[kind]} (none yet)`;
  return `${KIND_LABELS[kind]} ${range.start + 1}–${range.end}`;
}

// ---------------------------------------------------------------------------
// Packing the parts by size, from lengths and counts alone
// ---------------------------------------------------------------------------

export interface PartRange {
  /** The first item's place in the kind's newest-first order, from 0. */
  start: number;
  /** One past the last. */
  end: number;
}

/**
 * Splits items, in order, into parts of at most `maxItems` items and `budgetBytes` (the first part
 * less `firstPartReserve`, what its extras weigh); an item heavier than a whole part gets one to
 * itself. Always at least one part, empty when there are no items: the first part carries the
 * model-call log, or the runs, even then.
 */
export function packParts(sizes: readonly number[], options: { maxItems: number; budgetBytes: number; firstPartReserve: number }): PartRange[] {
  const parts: PartRange[] = [];
  let start = 0;
  let used = options.firstPartReserve;
  sizes.forEach((size, index) => {
    const held = index - start;
    if (held > 0 && (held >= options.maxItems || used + size > options.budgetBytes)) {
      parts.push({ start, end: index });
      start = index;
      used = 0;
    }
    used += size;
  });
  parts.push({ start, end: sizes.length });
  return parts;
}

async function partitionOf(ctx: Pick<AppContext, "db" | "clock">, kind: TestExportQuery["kind"]): Promise<{ total: number; parts: PartRange[] }> {
  const { sizes, firstPartReserve } = await estimatedExportSizes(ctx, kind);
  return { total: sizes.length, parts: packParts(sizes, { maxItems: PER_PART[kind], budgetBytes: TEST_TOOLS.exportPartBudgetBytes, firstPartReserve }) };
}

/**
 * Each answer's or case's estimated bytes in the file, in its newest-first order, and what the first
 * part's extras weigh (the header, and the model-call log or the runs). Lengths and counts only.
 */
export function estimatedExportSizes(ctx: Pick<AppContext, "db" | "clock">, kind: TestExportQuery["kind"]): Promise<{ sizes: number[]; firstPartReserve: number }> {
  return kind === "answers" ? estimatedAnswerSizes(ctx) : estimatedCaseSizes(ctx.db);
}

/**
 * What an answer or a case weighs in the file, in bytes: each fixed part a little over what the views'
 * own fields measure, plus its content counted from the stored ciphertext. That is base64, a third
 * longer than the text it holds, and CONTENT_FACTOR on top covers the escaping JSON adds to quotes,
 * backslashes and line breaks. tests/staging/export.test.ts checks the estimate stays above the real
 * size; a part that still comes out too heavy goes without its outputs (buildExportPart).
 */
export const EXPORT_SIZE = {
  /** The file's header: the readme, the prompts, the taxonomy and the models. */
  header: 30_000,
  answer: 1_000,
  quickTap: 150,
  /** An answer's chat and extraction, around their content. */
  chat: 1_200,
  grade: 1_000,
  storedItem: 400,
  /** Per chat line (about two a responder turn, and a few more), and per model attempt behind one. */
  line: 350,
  step: 250,
  attempt: 1_000,
  /** Per kept or dropped theme of an attempt: the taxonomy line and the view's own fields. */
  attemptItem: 120,
  experiment: 800,
  /** A score's numbers, and each theme it lists on either side. */
  score: 600,
  scoreItem: 130,
  testCase: 2_000,
  /** A saved chat's lines, which aren't counted: about the most a chat has. */
  caseLines: 30 * 250,
  result: 1_200,
  resultScoresOnly: 600,
  run: 2_500,
  modelCall: 600,
} as const;
const CONTENT_FACTOR = 1.05;
/** Fields kept as jsonb come back with labels and costs added. */
const JSONB_FACTOR = 2;

/** Each answer's estimated bytes, in the file's newest-first order, and what the first part's header and model-call log weigh. */
async function estimatedAnswerSizes(ctx: Pick<AppContext, "db" | "clock">): Promise<{ sizes: number[]; firstPartReserve: number }> {
  const { db } = ctx;
  const rows = await db
    .select({
      responseId: responses.id,
      interviewId: interviews.id,
      turns: interviews.turns,
      transcriptBytes: sql<number | null>`octet_length(${interviews.transcriptEnc})`,
      gradeId: testGrades.id,
      gradeBytes: sql<number>`coalesce(octet_length(${testGrades.marks}::text) + octet_length(${testGrades.missed}::text) + octet_length(${testGrades.badQuestions}::text), 0)::int`,
      notesBytes: sql<number>`coalesce(octet_length(${testGrades.notesEnc}), 0)::int`,
    })
    .from(responses)
    .innerJoin(requests, eq(requests.id, responses.requestId))
    .innerJoin(users, eq(users.id, requests.userId))
    .leftJoin(interviews, eq(interviews.responseId, responses.id))
    .leftJoin(testGrades, eq(testGrades.interviewId, interviews.id))
    .orderBy(desc(responses.createdAt), desc(responses.id));

  const taps = byKey(
    await db
      .select({ key: themeItems.responseId, n: sql<number>`count(*)::int` })
      .from(themeItems)
      .where(eq(themeItems.source, "quick"))
      .groupBy(themeItems.responseId),
  );
  const stored = byKey(
    await db
      .select({ key: themeItems.interviewId, n: sql<number>`count(*)::int`, content: sql<number>`coalesce(sum(octet_length(${themeItems.paraphraseEnc})), 0)::int` })
      .from(themeItems)
      .where(eq(themeItems.source, "interview"))
      .groupBy(themeItems.interviewId),
  );
  const steps = byKey(
    await db
      .select({
        key: testInterviewSteps.interviewId,
        n: sql<number>`count(*)::int`,
        notes: sql<number>`coalesce(sum(octet_length(${testInterviewSteps.attempts}::text)), 0)::int`,
        content: sql<number>`coalesce(sum(octet_length(${testInterviewSteps.repliesEnc})), 0)::int`,
      })
      .from(testInterviewSteps)
      .groupBy(testInterviewSteps.interviewId),
  );
  const attemptSums = {
    n: sql<number>`count(${testExtractionAttempts.id})::int`,
    content: sql<number>`coalesce(sum(coalesce(octet_length(${testExtractionAttempts.rawReplyEnc}), 0) + coalesce(octet_length(${testExtractionAttempts.itemsEnc}), 0)), 0)::int`,
    notes: sql<number>`coalesce(sum(octet_length(${testExtractionAttempts.issues}::text)), 0)::int`,
    items: sql<number>`coalesce(sum(coalesce(${testExtractionAttempts.keptCount}, 0) + coalesce(${testExtractionAttempts.droppedCount}, 0)), 0)::int`,
    kept: sql<number>`coalesce(max(${testExtractionAttempts.keptCount}), 0)::int`,
  };
  const production = byKey(
    await db
      .select({ key: testExtractionAttempts.interviewId, ...attemptSums })
      .from(testExtractionAttempts)
      .where(isNull(testExtractionAttempts.experimentId))
      .groupBy(testExtractionAttempts.interviewId),
  );
  // Each re-run with its attempts, the newest of each chat first, as the file lists them.
  const experiments = await db
    .select({ interviewId: testExperiments.interviewId, ...attemptSums })
    .from(testExperiments)
    .leftJoin(testExtractionAttempts, eq(testExtractionAttempts.experimentId, testExperiments.id))
    .groupBy(testExperiments.id)
    .orderBy(asc(testExperiments.interviewId), desc(testExperiments.createdAt), desc(testExperiments.id));
  const experimentsOf = groupBy(experiments, (experiment) => experiment.interviewId);

  const sizes = rows.map((row) => {
    const quick = EXPORT_SIZE.answer + (taps.get(row.responseId)?.n ?? 0) * EXPORT_SIZE.quickTap;
    if (row.interviewId === null) return quick;
    const items = stored.get(row.interviewId) ?? { n: 0, content: 0 };
    const grade = row.gradeId === null ? 0 : EXPORT_SIZE.grade + JSONB_FACTOR * row.gradeBytes;
    const kept = EXPORT_SIZE.chat + items.n * EXPORT_SIZE.storedItem + CONTENT_FACTOR * items.content + grade;
    // What was recorded about the chat goes with its transcript.
    if (row.transcriptBytes === null) return quick + kept;
    const chatSteps = steps.get(row.interviewId) ?? { n: 0, notes: 0, content: 0 };
    const lines =
      CONTENT_FACTOR * Number(row.transcriptBytes) +
      (2 * (row.turns ?? 0) + 4) * EXPORT_SIZE.line +
      chatSteps.n * EXPORT_SIZE.step +
      JSONB_FACTOR * chatSteps.notes +
      CONTENT_FACTOR * chatSteps.content;
    const reruns = (experimentsOf.get(row.interviewId) ?? []).map((experiment, index) => {
      // Two scores, against the stored themes and against the grading, each listing both sides' themes.
      const scores = 2 * (EXPORT_SIZE.score + (items.n + experiment.kept) * EXPORT_SIZE.scoreItem) + JSONB_FACTOR * row.gradeBytes;
      return EXPORT_SIZE.experiment + scores + (index < TEST_TOOLS.exportExperimentsWithOutput ? attemptsBytes(experiment) : 0);
    });
    return quick + kept + lines + CONTENT_FACTOR * row.notesBytes + attemptsBytes(production.get(row.interviewId)) + sum(reruns);
  });
  const [calls] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(testLlmCalls)
    .where(gt(testLlmCalls.calledAt, addDays(realNow(ctx.clock), -TEST_TOOLS.callLogDays)));
  const firstPartReserve = EXPORT_SIZE.header + Math.min(Number(calls?.n ?? 0), EXPORTED_MODEL_CALLS) * EXPORT_SIZE.modelCall;
  return { sizes: sizes.map(Math.ceil), firstPartReserve };
}

/** Each case's estimated bytes, in the file's newest-first order, and what the first part's header and runs weigh. */
async function estimatedCaseSizes(db: Db): Promise<{ sizes: number[]; firstPartReserve: number }> {
  const rows = await db
    .select({
      id: testCases.id,
      content: sql<number>`(octet_length(${testCases.titleEnc}) + octet_length(${testCases.transcriptEnc}) + octet_length(${testCases.responderEnc})
        + coalesce(octet_length(${testCases.mustNotAppearEnc}), 0) + coalesce(octet_length(${testCases.notesEnc}), 0))::int`,
      original: sql<number>`coalesce(octet_length(${testCases.originalEnc}), 0)::int`,
      jsonb: sql<number>`(coalesce(octet_length(${testCases.quickTaps}::text), 0) + octet_length(${testCases.expected}::text))::int`,
    })
    .from(testCases)
    .orderBy(...NEWEST_CASES_FIRST);
  // Each case's results, newest run first, as the file lists them.
  const results = await db
    .select({
      caseId: testCaseResults.caseId,
      content: sql<number>`coalesce(octet_length(${testCaseResults.outputEnc}), 0)::int`,
      attempts: sql<number>`octet_length(${testCaseResults.attempts}::text)::int`,
      score: sql<number>`coalesce(octet_length(${testCaseResults.score}::text), 0)::int`,
    })
    .from(testCaseResults)
    .innerJoin(testCaseRuns, eq(testCaseRuns.id, testCaseResults.runId))
    .orderBy(asc(testCaseResults.caseId), desc(testCaseRuns.createdAt), desc(testCaseRuns.id));
  const resultsOf = groupBy(results, (result) => result.caseId);
  const sizes = rows.map((row) => {
    // The case's own run comes back as attempts with what the AI sent back, like a result's.
    const own = EXPORT_SIZE.testCase + EXPORT_SIZE.caseLines + CONTENT_FACTOR * row.content + 2 * CONTENT_FACTOR * row.original + 3 * row.jsonb;
    const runs = (resultsOf.get(row.id) ?? []).map((result, index) =>
      index < TEST_TOOLS.exportResultsWithOutput
        ? EXPORT_SIZE.result + CONTENT_FACTOR * result.content + 3 * result.attempts + JSONB_FACTOR * result.score
        : EXPORT_SIZE.resultScoresOnly + JSONB_FACTOR * result.score,
    );
    return Math.ceil(own + sum(runs));
  });
  const [runs] = await db.select({ n: sql<number>`count(*)::int` }).from(testCaseRuns);
  return { sizes, firstPartReserve: EXPORT_SIZE.header + Number(runs?.n ?? 0) * EXPORT_SIZE.run };
}

/** Attempts as the file shows them: each attempt's own fields, its reply and themes, and the themes' extra fields. */
function attemptsBytes(sums: { n: number; content: number; notes: number; items: number } | undefined): number {
  if (!sums) return 0;
  return sums.n * EXPORT_SIZE.attempt + CONTENT_FACTOR * sums.content + JSONB_FACTOR * sums.notes + sums.items * EXPORT_SIZE.attemptItem;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function groupBy<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(keyOf(row));
    if (group) group.push(row);
    else groups.set(keyOf(row), [row]);
  }
  return groups;
}

function byKey<T extends { key: string | null }>(rows: readonly T[]): Map<string, T> {
  return new Map(rows.flatMap((row) => (row.key === null ? [] : [[row.key, row] as const])));
}

function fileHeader(
  ctx: Pick<AppContext, "clock" | "config">,
  part: { kind: TestExportQuery["kind"]; page: number; pages: number; exportedAt: Date },
): TestExportFile {
  const { llm } = ctx.config;
  return {
    format: TEST_EXPORT_FORMAT,
    version: TEST_EXPORT_VERSION,
    kind: part.kind,
    page: part.page,
    pages: part.pages,
    exportedAt: part.exportedAt.toISOString(),
    testTime: ctx.clock.now().toISOString(),
    readme: { ...README_COMMON, ...(part.kind === "answers" ? README_ANSWERS : README_CASES) },
    versions: {
      interviewPrompt: INTERVIEW_PROMPT_VERSION,
      extraction: EXTRACTION_VERSION,
      extractionPromptFingerprint: extractionPromptFingerprint(),
      taxonomy: TAXONOMY_VERSION,
    },
    configured: {
      interview: { model: llm.interviewModel, effort: llm.interviewEffort },
      extraction: { model: llm.extractionModel, effort: llm.extractionEffort },
    },
    prompts: { extractionSystem: EXTRACTION_SYSTEM_PROMPT, interviewerTemplate: INTERVIEWER_SYSTEM_PROMPT_TEMPLATE },
    taxonomy: TAXONOMY_V1.map(({ code, group, negativeLine, positiveLine }) => ({ code, group, negativeLine, positiveLine })),
    models: TEST_MODEL_CATALOG.map((spec) => ({ id: spec.id, label: spec.label, price: spec.price, longPromptPrice: spec.longPromptPrice ?? null })),
  };
}

const README_COMMON: Record<string, string> = {
  file:
    "Test data from the date feedback app's test environment, for a person or an AI to read. It is meant to hold only answers " +
    "testers wrote while playing pretend people, and chats made up for the test set: share it only if that is true of every one. Times are UTC. exportedAt, the model " +
    "calls, and the test cases with their runs are on real time; testTime and the answers (their chats, attempts, grades and " +
    "re-runs) are on the test environment's clock, which can run ahead of real time.",
  versions:
    "What was in use when the file was made: the interviewer prompt's version, the extraction code's version, a short " +
    "fingerprint of the extraction prompt (system prompt with the taxonomy, schema and token room) and the taxonomy's version. " +
    "Attempts and runs carry the fingerprint they ran on, so results from different prompts aren't mixed up.",
  configured: "The models and efforts the app's own chats (interview) and theme extraction are set to use.",
  prompts:
    "The extraction model's system prompt, and the interviewer's system prompt template ({first_name}, {pronoun}, {date}, {context} " +
    "and {quick_summary} are filled in for each chat).",
  taxonomy: "Every theme code, with the fixed line a report shows for each side; a null line means the code isn't used on that side.",
  models: "The models the testing tools compare, with list prices in US dollars per million tokens. Every cost in this file is an estimate from token counts and these prices.",
  parts:
    "The download comes in parts so each file stays small enough to download: page of pages. A part holds fewer answers or test " +
    "cases when they carry many re-runs or results. outputsLeftOut, when present, means this part was still too big, so its " +
    "re-runs and results come with their scores only, without what the AI sent back.",
};

const README_ANSWERS: Record<string, string> = {
  answers:
    "Every answer to a test link in this part, newest first. requester.key stands for the link's pretend requester and means " +
    "something only inside this file. secondDevice: answered from a second device on the link, so never pooled. excludedReason: " +
    "kept out of reports (safety, self_harm or minor). inReport: in a released report.",
  "answers.quick": "The quick option's taps: theme codes with their report lines, and the 'when' stage. Taps become themes directly; no AI is involved.",
  "answers.chat":
    "The chat. Each line says who wrote it: source ai (the interviewer model's words), script (the fixed script's question), " +
    "fixed_copy (fixed text) or responder, with why as a code. attempts are the interviewer model's tries for that line, and " +
    "rejected the replies it wrote that the server didn't use, with the reason. markedBad: the founder marked it a bad question. " +
    `lines is empty once the transcript is deleted (${RETENTION.transcriptDays} days after the interview, real time).`,
  "answers.extraction":
    "What the extraction model made of the chat: stored is what the app kept (paraphrases are internal and never shown in reports), " +
    "attempts every try of the app's own extraction, newest run first, with rawReply (what the model sent back), kept and dropped " +
    "(with the rule that dropped each one).",
  "answers.grade":
    "The founder's grading: a mark per stored theme (correct, partly, wrong, with what it should have been), themes the AI " +
    "missed, the safety flag it should have raised (null: what happened was right), a verdict, how the interviewer came across, " +
    "bad questions (line indexes) and notes.",
  "answers.experiments":
    "Re-runs of the chat's extraction on other models or efforts, newest first. vsOriginal compares a re-run with the themes the " +
    `app stored, vsGrade with the founder's grading. The newest ${TEST_TOOLS.exportExperimentsWithOutput} come with their attempts ` +
    "(withOutput true), older ones with their scores only. Re-runs never changed anything the app stored.",
  modelCalls:
    `In the first part only: the newest model calls from the content-free call log (at most ${EXPORTED_MODEL_CALLS}, of ` +
    `modelCallsInLog in the last ${TEST_TOOLS.callLogDays} days), each with its purpose, the model asked for and the one that ` +
    "answered, how it went, its time and its token counts. Never what was said.",
};

const README_CASES: Record<string, string> = {
  testCases:
    "Every test case in this part, newest first: a chat a tester saved on purpose (origin saved_answer) or one written for the test " +
    "set and loaded from its file (origin written, with its sourceFile), and what the AI should find (expected; with a safety flag " +
    "expected, no themes). lines is the chat. responder holds what the scrubber needs. mustNotAppear is a written chat's names, " +
    "places and quoted phrases, which no summary may hold. original is a saved chat's own extraction when it was saved, scored " +
    "against what the case expects.",
  "testCases.results":
    "The case's results in runs, newest first: the latest few with every attempt and what the model sent back, older ones with " +
    "their scores only. outcome pass: everything matched; pass_with_differences: the same themes, but a 'when' or type differs; " +
    "change: against the case's previous result on the same model and effort. wordCheck: of the case's mustNotAppear words, how " +
    "many the AI wrote in a summary and how many of those the app would have stored (foundWords names them); it never changes outcome.",
  testCaseRuns: "In the first part only: every run of the test cases, newest first, with its estimate when it started and a summary of its results.",
};

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

type InterviewRow = typeof interviews.$inferSelect;
type GradeRow = typeof testGrades.$inferSelect;
type AttemptRow = typeof testExtractionAttempts.$inferSelect;

async function exportedAnswers(ctx: AppContext, page: { offset: number; limit: number }, limits: OutputLimits): Promise<ExportedAnswer[]> {
  const rows = await ctx.db
    .select({
      response: responses,
      ownerId: users.id,
      ownerFirstName: users.firstName,
      requestContext: requests.context,
      requestStatus: requests.status,
      requestExpiresAt: requests.expiresAt,
      dateOfDate: dates.dateOfDate,
      interview: interviews,
      grade: testGrades,
    })
    .from(responses)
    .innerJoin(requests, eq(requests.id, responses.requestId))
    .innerJoin(users, eq(users.id, requests.userId))
    .leftJoin(dates, eq(dates.id, requests.dateId))
    .leftJoin(interviews, eq(interviews.responseId, responses.id))
    .leftJoin(testGrades, eq(testGrades.interviewId, interviews.id))
    .orderBy(desc(responses.createdAt), desc(responses.id))
    .offset(page.offset)
    .limit(page.limit);
  if (rows.length === 0) return [];

  const chats = rows.flatMap((row) => (row.interview ? [row.interview] : []));
  // What the tools recorded about a chat is read only while its transcript exists.
  const present = chats.filter((interview) => interview.transcriptEnc !== null).map((interview) => interview.id);
  const recorded = await recordedAbout(ctx, present);
  const quickTaps = await quickTapsOf(ctx.db, rows.map((row) => row.response.id));
  const stored = await storedItemsOf(ctx, chats.map((interview) => interview.id));

  const keys = new Map<string, string>();
  const keyOf = (userId: string) => {
    if (!keys.has(userId)) keys.set(userId, `r${keys.size + 1}`);
    return keys.get(userId)!;
  };
  const now = ctx.clock.now();
  return rows.map((row) => {
    const { response, interview } = row;
    return {
      responseId: response.id,
      createdAt: response.createdAt.toISOString(),
      requester: { key: keyOf(row.ownerId), firstName: row.ownerFirstName },
      link: {
        context: contextOf(row.requestContext),
        dateOfDate: row.dateOfDate,
        status: shownLinkStatus({ status: row.requestStatus, expiresAt: row.requestExpiresAt }, now),
      },
      secondDevice: response.isShadow,
      excludedReason: excludedReasonOf(response.excludedReason),
      completedAt: iso(response.completedAt),
      inReport: response.reportId !== null,
      quick: quickOf(response, quickTaps.get(response.id)),
      ...(interview
        ? chatParts(ctx, { interview, response, firstName: row.ownerFirstName, grade: row.grade, stored: stored.get(interview.id) ?? [], recorded, limits })
        : { chat: null, extraction: null, grade: null, experiments: [] }),
    };
  });
}

/** What the tools recorded about these chats: their interviewer steps, the app's own extraction attempts, and the re-runs with theirs. */
async function recordedAbout(ctx: Pick<AppContext, "db">, interviewIds: readonly string[]) {
  if (interviewIds.length === 0) return { steps: [], attempts: [], experiments: [], experimentAttempts: [] };
  const ids = [...interviewIds];
  const steps = await ctx.db
    .select()
    .from(testInterviewSteps)
    .where(inArray(testInterviewSteps.interviewId, ids))
    .orderBy(asc(testInterviewSteps.interviewId), asc(testInterviewSteps.entryIndex));
  const attempts = await ctx.db
    .select()
    .from(testExtractionAttempts)
    .where(and(inArray(testExtractionAttempts.interviewId, ids), isNull(testExtractionAttempts.experimentId)))
    .orderBy(asc(testExtractionAttempts.createdAt), asc(testExtractionAttempts.attempt));
  const experiments = await ctx.db
    .select()
    .from(testExperiments)
    .where(inArray(testExperiments.interviewId, ids))
    .orderBy(desc(testExperiments.createdAt), desc(testExperiments.id));
  const experimentAttempts =
    experiments.length === 0
      ? []
      : await ctx.db
          .select()
          .from(testExtractionAttempts)
          .where(inArray(testExtractionAttempts.experimentId, experiments.map((experiment) => experiment.id)))
          .orderBy(asc(testExtractionAttempts.createdAt), asc(testExtractionAttempts.attempt));
  return { steps, attempts, experiments, experimentAttempts };
}

type Recorded = Awaited<ReturnType<typeof recordedAbout>>;

function chatParts(
  ctx: AppContext,
  input: {
    interview: InterviewRow;
    response: typeof responses.$inferSelect;
    firstName: string | null;
    grade: GradeRow | null;
    stored: TestStoredItem[];
    recorded: Recorded;
    limits: OutputLimits;
  },
): Pick<ExportedAnswer, "chat" | "extraction" | "grade" | "experiments"> {
  const { interview, response, stored } = input;
  const present = interview.transcriptEnc !== null;
  const entries = present ? readEntries(ctx, interview) : null;
  const currentFingerprint = extractionPromptFingerprint();
  const mine = <T extends { interviewId: string }>(rows: readonly T[]) => (present ? rows.filter((row) => row.interviewId === interview.id) : []);

  const grade = input.grade
    ? gradeViewOf(ctx, input.grade, { transcriptPresent: present, themeItemIds: new Set(stored.map((item) => item.themeItemId)) })
    : null;
  const endReason = endReasonOf(interview.endReason);
  const lines =
    entries === null
      ? []
      : chatLines({
          entries,
          steps: mine(input.recorded.steps).map((row) => chatStepOf(ctx, row)),
          endReason,
          badQuestions: grade?.badQuestions ?? [],
          interviewModel: ctx.config.llm.interviewModel,
          firstName: input.firstName,
        });
  const production = runsNewestFirst(mine(input.recorded.attempts).map((row) => attemptView(ctx, row, { source: "app", currentFingerprint })));
  const status = extractionStatusOf(interview.extractionStatus);
  const flagged = interview.safetyFlag || interview.selfHarmFlag || interview.minorFlag;
  const original: Extracted | null = status === "done" ? { safetyFlag: false, items: stored.map(asExpectedTheme) } : null;
  const graded =
    grade && gradesTheExtraction(grade)
      ? expectedFromGrade({
          stored: stored.map((item) => ({ themeItemId: item.themeItemId, ...asExpectedTheme(item) })),
          marks: grade.marks,
          missed: grade.missed,
          expectedSafetyFlag: grade.expectedSafetyFlag,
          observedSafetyFlag: flagged,
        })
      : null;

  return {
    chat: {
      promptVersion: interview.promptVersion,
      endReason,
      turns: interview.turns,
      startedAt: interview.startedAt.toISOString(),
      endedAt: iso(interview.endedAt),
      flags: { safety: interview.safetyFlag, selfHarm: interview.selfHarmFlag, minor: interview.minorFlag },
      transcriptDeleted: !present,
      transcriptUnreadable: present && entries === null,
      lines,
    },
    extraction: {
      status,
      skipReason: status === "skipped" ? skipReasonOf(interview, response, production[0] ?? []) : null,
      version: interview.extractionVersion,
      extractedAt: iso(interview.extractedAt),
      turningPointStage: stageOf(interview.turningPointStage),
      safetyFlag: interview.safetyFlag,
      stored,
      attempts: production.flat(),
    },
    grade,
    experiments: experimentViews(ctx, {
      experiments: mine(input.recorded.experiments),
      attempts: input.recorded.experimentAttempts,
      currentFingerprint,
      original,
      graded: graded ? { safetyFlag: graded.safetyFlag, items: graded.items } : null,
      withOutput: input.limits.experiments,
    }),
  };
}

/**
 * Each re-run, newest first, compared with the original and with the grading from its latest run's
 * usable reply; the newest `withOutput` with their attempts, the rest with their scores only.
 */
function experimentViews(
  ctx: Pick<AppContext, "crypto">,
  input: {
    experiments: readonly (typeof testExperiments.$inferSelect)[];
    attempts: readonly AttemptRow[];
    currentFingerprint: string;
    original: Extracted | null;
    graded: Extracted | null;
    withOutput: number;
  },
): ExportedExperiment[] {
  return input.experiments.map((experiment, index): ExportedExperiment => {
    const views = input.attempts
      .filter((row) => row.experimentId === experiment.id)
      .map((row) => attemptView(ctx, row, { source: "experiment", currentFingerprint: input.currentFingerprint }));
    const runs = runsNewestFirst(views);
    const latest = runs[0] ?? [];
    const usable = lastUsable(latest);
    const actual = usable ? extractedFromKept({ safetyFlag: usable.safetyFlag === true, kept: usable.kept ?? [] }) : null;
    const attempts = runs.flat();
    const view = {
      ...experimentStatusOf(experiment),
      vsOriginal: input.original && actual ? scoreExtraction(input.original, actual) : null,
      vsGrade: input.graded && actual ? scoreExtraction(input.graded, actual) : null,
      cost: sumCosts(attempts.map((attempt) => attempt.cost)),
      latencyMs: latest.length > 0 ? latest.reduce((sum, attempt) => sum + attempt.latencyMs, 0) : null,
    };
    return index < input.withOutput ? { ...view, attempts, withOutput: true } : { ...view, withOutput: false };
  });
}

/** The chat's entries, or null when its transcript can't be decrypted. */
function readEntries(ctx: Pick<AppContext, "crypto">, interview: InterviewRow): readonly TranscriptEntry[] | null {
  try {
    const transcript = decryptTranscript(ctx.crypto, interview.id, interview.transcriptEnc);
    return Array.isArray(transcript?.entries) ? transcript.entries : null;
  } catch {
    return null;
  }
}

/** What the quick option sent, when it was used: the taps by side and the "when". */
function quickOf(
  response: typeof responses.$inferSelect,
  taps: { worked: QuickTap[]; didntWork: QuickTap[] } | undefined,
): ExportedAnswer["quick"] {
  if (!response.quickSubmittedAt) return null;
  return {
    submittedAt: response.quickSubmittedAt.toISOString(),
    worked: taps?.worked ?? [],
    didntWork: taps?.didntWork ?? [],
    stage: stageOf(response.quickStage),
  };
}

/** Each response's quick taps by side, codes with their report lines. */
async function quickTapsOf(db: Db, responseIds: readonly string[]): Promise<Map<string, { worked: QuickTap[]; didntWork: QuickTap[] }>> {
  const taps = await db
    .select({ responseId: themeItems.responseId, code: themeItems.code, polarity: themeItems.polarity })
    .from(themeItems)
    .where(and(inArray(themeItems.responseId, [...responseIds]), eq(themeItems.source, "quick")))
    .orderBy(asc(themeItems.createdAt), asc(themeItems.id));
  const byResponse = new Map(responseIds.map((id) => [id, { worked: [] as QuickTap[], didntWork: [] as QuickTap[] }]));
  for (const tap of taps) {
    const side = tap.polarity === "positive" ? "worked" : "didntWork";
    byResponse.get(tap.responseId)?.[side].push({ code: tap.code, line: displayLine(tap.code, tap.polarity as Polarity) });
  }
  return byResponse;
}

/** The themes the app stored from each chat, paraphrases decrypted (they go 90 days after the interview). */
async function storedItemsOf(ctx: Pick<AppContext, "db" | "crypto">, interviewIds: readonly string[]): Promise<Map<string, TestStoredItem[]>> {
  const byInterview = new Map<string, TestStoredItem[]>();
  if (interviewIds.length === 0) return byInterview;
  const rows = await ctx.db
    .select()
    .from(themeItems)
    .where(and(inArray(themeItems.interviewId, [...interviewIds]), eq(themeItems.source, "interview")))
    .orderBy(asc(themeItems.createdAt), asc(themeItems.id));
  for (const row of rows) {
    const items = byInterview.get(row.interviewId!) ?? [];
    items.push(storedItemView(ctx, row));
    byInterview.set(row.interviewId!, items);
  }
  return byInterview;
}

/** The model-call log for the first answers part: the newest calls of the last days the log keeps, and how many there are. */
async function modelCallLog(ctx: Pick<AppContext, "db" | "clock">): Promise<Pick<TestExportFile, "modelCalls" | "modelCallsInLog">> {
  const since = addDays(realNow(ctx.clock), -TEST_TOOLS.callLogDays);
  const [total] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(testLlmCalls).where(gt(testLlmCalls.calledAt, since));
  const rows = await ctx.db
    .select()
    .from(testLlmCalls)
    .where(gt(testLlmCalls.calledAt, since))
    .orderBy(desc(testLlmCalls.calledAt), desc(testLlmCalls.id))
    .limit(EXPORTED_MODEL_CALLS);
  return { modelCalls: rows.map(callView), modelCallsInLog: Number(total?.n ?? 0) };
}

// ---------------------------------------------------------------------------
// Test cases and runs
// ---------------------------------------------------------------------------

type CaseRow = typeof testCases.$inferSelect;

async function exportedCases(ctx: AppContext, page: { offset: number; limit: number }, limits: OutputLimits): Promise<ExportedCase[]> {
  const rows = await ctx.db.select().from(testCases).orderBy(...NEWEST_CASES_FIRST).offset(page.offset).limit(page.limit);
  if (rows.length === 0) return [];
  const results = await resultsOfCases(ctx.db, rows.map((row) => row.id));
  const changes = await changesOf(ctx.db, results);
  const currentFingerprint = extractionPromptFingerprint();
  return rows.map((row) => {
    const title = titleOf(ctx, row);
    const expected = expectedOf(row);
    const transcript = readableOrNull(openCaseTranscript(ctx.crypto, row.id, row.transcriptEnc));
    const responder = readableOrNull(openCaseResponder(ctx.crypto, row.id, row.responderEnc));
    const own = results.filter(({ result }) => result.caseId === row.id);
    // The test_cases check holds it to the list.
    const origin = row.origin as TestCaseOrigin;
    return {
      id: row.id,
      origin,
      sourceFile: row.sourceFile,
      title,
      context: contextOf(row.context),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      lines: chatLines({
        entries: transcript?.entries ?? [],
        written: origin === "written",
        steps: [],
        endReason: null,
        badQuestions: [],
        interviewModel: ctx.config.llm.interviewModel,
        firstName: responder?.requesterFirstName ?? null,
      }),
      quickTaps: quickTapsView(row.quickTaps),
      responder: {
        requesterFirstName: responder?.requesterFirstName ?? null,
        pronoun: responder?.pronoun ?? null,
        dateOfDate: responder?.dateOfDate ?? null,
      },
      expected,
      mustNotAppear: readableOrNull(openCaseMustNotAppear(ctx.crypto, row.id, row.mustNotAppearEnc)) ?? [],
      notes: readableOrNull(openCaseNotes(ctx.crypto, row.id, row.notesEnc)),
      original: originalOf(ctx, row, expected, currentFingerprint),
      sourceVersions: {
        extraction: row.sourceExtractionVersion,
        extractionPromptFingerprint: row.sourcePromptFingerprint,
        interviewPrompt: row.sourceInterviewPromptVersion,
      },
      results: own.map((result, index) =>
        index < limits.results
          ? { ...resultView(ctx, result, { caseTitle: title, change: changes.get(result.result.id) ?? null, currentFingerprint }), withOutput: true as const }
          : scoresOnly(result, changes.get(result.result.id) ?? null),
      ),
    };
  });
}

/** These cases' results with their runs, each case's newest first. */
async function resultsOfCases(db: Db, caseIds: readonly string[]): Promise<ResultWithRun[]> {
  return db
    .select({
      result: testCaseResults,
      run: {
        id: testCaseRuns.id,
        model: testCaseRuns.model,
        effort: testCaseRuns.effort,
        extractionVersion: testCaseRuns.extractionVersion,
        promptFingerprint: testCaseRuns.promptFingerprint,
        createdAt: testCaseRuns.createdAt,
      },
    })
    .from(testCaseResults)
    .innerJoin(testCaseRuns, eq(testCaseRuns.id, testCaseResults.runId))
    .where(inArray(testCaseResults.caseId, [...caseIds]))
    .orderBy(desc(testCaseRuns.createdAt), desc(testCaseRuns.id));
}

/** An older result: how it went and its score, without what the AI sent back. Nothing decrypted. */
function scoresOnly(withRun: ResultWithRun, change: ResultChange): ExportedResult {
  const { result, run } = withRun;
  const summarized = summarizedResultOf(withRun, change);
  return {
    id: result.id,
    runId: run.id,
    caseId: result.caseId,
    position: result.position,
    model: run.model,
    modelLabel: modelLabel(run.model),
    effort: run.effort as LlmEffort,
    status: summarized.status,
    error: result.error as ExportedResult["error"],
    configProblem: result.configProblem as ExportedResult["configProblem"],
    outcome: summarized.outcome,
    score: summarized.score,
    wordCheck: summarized.wordCheck,
    cost: summarized.cost,
    latencyMs: summarized.latencyMs,
    change,
    finishedAt: iso(result.finishedAt),
    withOutput: false,
  };
}

/** The chat's own extraction attempts when it was saved, scored against what the case expects now. */
function originalOf(ctx: Pick<AppContext, "crypto">, row: CaseRow, expected: TestCaseExpected, currentFingerprint: string): ExportedCase["original"] {
  const opened = openCaseOriginal(ctx.crypto, row.id, row.originalEnc);
  const original = readableOrNull(opened);
  if (!original) return isUnreadable(opened) ? { attempts: [], score: null } : null;
  const attempts = original.attempts.map((attempt) => plainAttemptView(attempt, { source: "app", currentFingerprint }));
  const usable = [...original.attempts].reverse().find((attempt) => attempt.outcome === "usable" && attempt.items !== null);
  const score = usable?.items
    ? scoreExtraction(expected, extractedFromKept({ safetyFlag: usable.safetyFlag ?? false, kept: usable.items.kept.map(({ item }) => item) }))
    : null;
  return { attempts, score };
}

/** Every run, newest first, with its summary. Codes and counts only. */
async function exportedRuns(ctx: Pick<AppContext, "db">): Promise<ExportedRun[]> {
  const runs = await ctx.db.select().from(testCaseRuns).orderBy(desc(testCaseRuns.createdAt), desc(testCaseRuns.id));
  if (runs.length === 0) return [];
  const results = await ctx.db
    .select({
      result: testCaseResults,
      run: {
        id: testCaseRuns.id,
        model: testCaseRuns.model,
        effort: testCaseRuns.effort,
        extractionVersion: testCaseRuns.extractionVersion,
        promptFingerprint: testCaseRuns.promptFingerprint,
        createdAt: testCaseRuns.createdAt,
      },
    })
    .from(testCaseResults)
    .innerJoin(testCaseRuns, eq(testCaseRuns.id, testCaseResults.runId))
    .orderBy(asc(testCaseResults.runId), asc(testCaseResults.position), asc(testCaseResults.id));
  const changes = await changesOf(ctx.db, results);
  const byRun = new Map<string, ResultWithRun[]>();
  for (const result of results) byRun.set(result.run.id, [...(byRun.get(result.run.id) ?? []), result]);
  const currentFingerprint = extractionPromptFingerprint();
  return runs.map((run) => {
    const estimate = TestRunEstimate.safeParse(run.estimate);
    const summary = summarizeScores((byRun.get(run.id) ?? []).map((result) => summarizedResultOf(result, changes.get(result.result.id) ?? null)));
    return {
      id: run.id,
      model: run.model,
      modelLabel: modelLabel(run.model),
      effort: run.effort as LlmEffort,
      scope: run.scope as TestRunScope,
      status: run.status as TestRunStatus,
      waiting: run.waiting as TestWaitingReason | null,
      extractionVersion: run.extractionVersion,
      promptFingerprint: run.promptFingerprint,
      promptIsCurrent: run.promptFingerprint === currentFingerprint,
      estimate: estimate.success ? estimate.data : null,
      cases: run.caseCount,
      createdAt: run.createdAt.toISOString(),
      finishedAt: iso(run.finishedAt),
      summary,
    };
  });
}

/** What the case expects; a value not in its shape expects nothing. */
function expectedOf(row: Pick<CaseRow, "expected">): TestCaseExpected {
  const parsed = TestCaseExpected.safeParse(row.expected);
  return parsed.success ? parsed.data : { safetyFlag: false, items: [] };
}

function quickTapsView(value: unknown): ExportedCase["quickTaps"] {
  const parsed = TestCaseQuickTaps.safeParse(value);
  if (!parsed.success) return null;
  const taps = (codes: string[], polarity: Polarity) => codes.map((code) => ({ code, line: displayLine(code, polarity) }));
  return { worked: taps(parsed.data.worked, "positive"), didntWork: taps(parsed.data.didntWork, "negative"), stage: parsed.data.stage };
}

// ---------------------------------------------------------------------------
// Column values back to the vocabulary (the columns are checked against these lists)
// ---------------------------------------------------------------------------

function asExpectedTheme(item: Pick<TestStoredItem, "code" | "polarity" | "kind" | "stage">) {
  return { code: item.code, polarity: item.polarity, kind: item.kind, stage: item.stage };
}

function iso(date: Date | null): string | null {
  return date ? date.toISOString() : null;
}

function contextOf(context: string): ResponderContext {
  return context === "ended_after_dates" ? "ended_after_dates" : "single_date";
}

function stageOf(stage: string | null): Stage | null {
  return stage !== null && (STAGES as readonly string[]).includes(stage) ? (stage as Stage) : null;
}

function endReasonOf(reason: string | null): InterviewEndReason | null {
  return reason !== null && (INTERVIEW_END_REASONS as readonly string[]).includes(reason) ? (reason as InterviewEndReason) : null;
}

function excludedReasonOf(reason: string | null): ExportedAnswer["excludedReason"] {
  return reason === "safety" || reason === "self_harm" || reason === "minor" ? reason : null;
}

function extractionStatusOf(status: string): NonNullable<ExportedAnswer["extraction"]>["status"] {
  return status === "queued" || status === "done" || status === "failed" || status === "skipped" ? status : "pending";
}
