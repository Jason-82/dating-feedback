import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import {
  TestCaseCreateBody,
  TestCaseExpected,
  TestCaseQuickTaps,
  TestCaseUpdateBody,
  TestGradeMark,
  TestScore,
  TestWordCheck,
  type TestAttemptView,
  type TestCaseCreateResponse,
  type TestCaseDetail,
  type TestCaseResponse,
  type TestCaseSummary,
  type TestCost,
  type TestExpectedTheme,
  type TestExtractionLimits,
  type TestModelOption,
  type TestRunResultView,
  type TestSaveCasePrefill,
  type TestStoredItem,
} from "@/lib/contracts";
import {
  STAGES,
  type Kind,
  type LlmConfigProblem,
  type LlmEffort,
  type Polarity,
  type ResponderContext,
  type Stage,
  type TestCaseOrigin,
  type TestResultError,
  type TestResultStatus,
  type TestRunOutcome,
} from "@/lib/domain";
import { displayLine, isTaxonomyCode } from "@/lib/taxonomy";
import { realNow } from "../../clock";
import { modelSpec, type AppConfig } from "../../config";
import type { AppContext } from "../../context";
import type { Db } from "../../db/client";
import {
  dates,
  interviews,
  requests,
  responses,
  testCaseResults,
  testCaseRuns,
  testCases,
  testExtractionAttempts,
  testGrades,
  themeItems,
  users,
} from "../../db/schema";
import { AppError, conflict, notFound } from "../../errors";
import { EXTRACTION_TIMEOUT_MS, extractionPromptFingerprint } from "../../extraction/prompt";
import { EXTRACTION_MAX_ITEMS, EXTRACTION_MIN_CONFIDENCE, type ThemeItemDraft } from "../../extraction/schema";
import { decryptTranscript, type Transcript } from "../../interview/transcript";
import { parseBody, requireUuid, type StaffActor } from "../../moderation/access-log";
import {
  caseResultAttemptsOf,
  caseTranscriptOf,
  openCaseMustNotAppear,
  openCaseNotes,
  openCaseOriginal,
  openCaseResponder,
  openCaseTitle,
  openCaseTranscript,
  openGradeNotes,
  openResultOutput,
  plainAttemptOf,
  readableOrNull,
  sealCaseNotes,
  sealCaseOriginal,
  sealCaseResponder,
  sealCaseTitle,
  sealCaseTranscript,
  type CaseResultAttempt,
  type PlainAttempt,
  type TestCaseResponder,
} from "./codecs";
import { assertTestToolsCaller, logTestToolsRead } from "./guard";
import { chatLines } from "./lines";
import { modelLabel, testModelOptions } from "./models";
import { costOfUsage, estimatesForEveryModel, estimateSubjectOf, sumCosts } from "./pricing";
import { expectedFromGrade, extractedFromKept, scoreExtraction, type GradedTheme, type SummarizedResult } from "./scoring";
import { caseAttemptsView, itemView, plainAttemptView } from "./views";

/**
 * Test cases (final design 5.6, decision 8): an ended chat staff save on purpose, after confirming a
 * tester wrote it, with what the AI should find. The one thing the AI testing tools keep past its
 * transcript: a copy, kept until staff delete it, through the panel's reset and the source account's
 * deletion too (CLAUDE.md invariant 6's test-environment exception). The copy is only what a run
 * needs: each line's role, kind, text and script markers (never its time), the requester's first
 * name for the scrubber with the pronoun and the date's day, the quick taps' codes, the founder's
 * notes when asked, and the chat's own extraction attempts. It keeps no reference to the response,
 * link, interview or account it came from. Kept tables are on real time. A chat written for the test
 * set (written-cases.ts) is kept, shown, changed and deleted the same way.
 *
 * This module also builds what the case and run pages show of a result, which test-case-runs.ts
 * shares.
 */

type CaseRow = typeof testCases.$inferSelect;
type ResultRow = typeof testCaseResults.$inferSelect;
type RunRow = typeof testCaseRuns.$inferSelect;
type InterviewRow = typeof interviews.$inferSelect;
type ThemeItemRow = typeof themeItems.$inferSelect;

const NO_CHAT = "There's no chat to save: they used the quick option only.";
const CHAT_OPEN = "The chat hasn't ended yet.";
const CHAT_GONE = "The chat was deleted, so it can't be saved.";
const CHAT_UNREADABLE = "This chat couldn't be read, so it can't be saved.";
const NOT_A_THEME = "Pick themes from the list, or this chat's own labels.";
const UNREADABLE_TITLE = "Untitled (its title couldn't be read)";

const SHORT_DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

// ---------------------------------------------------------------------------
// Saving a chat
// ---------------------------------------------------------------------------

/** The save page's prefill, and whether the founder wrote grading notes for this chat (copied only if asked). */
export type SaveCasePrefill = TestSaveCasePrefill & { hasNotes: boolean };

/**
 * What the save page starts from: what the founder's grading says the chat should give (stored
 * themes as marked, then the ones it missed; a safety flag, expected or seen, means none), the
 * themes nobody marked, a title and whether the chat can be saved. Codes only, nothing decrypted, so
 * no access-log row.
 */
export async function prepareSaveCase(ctx: AppContext, staff: StaffActor, responseId: string): Promise<SaveCasePrefill> {
  assertTestToolsCaller(ctx, staff);
  const chat = await loadChat(ctx.db, requireUuid(responseId));
  if (!chat) throw notFound();
  const interview = chat.interview;
  const stored = interview ? await storedThemesOf(ctx.db, interview.id) : [];
  const grade = interview ? await gradeOf(ctx.db, interview.id) : null;
  const expected = interview
    ? expectedFromGrade({
        stored: stored.map(gradedThemeOf),
        marks: gradeMarksOf(grade),
        missed: grade ? expectedItemsOf(grade.missed) : [],
        expectedSafetyFlag: grade?.expectedSafetyFlag ?? null,
        observedSafetyFlag: interview.safetyFlag || interview.selfHarmFlag || interview.minorFlag,
      })
    : { items: [], safetyFlag: false, unmarked: [] };
  return {
    title: defaultTitle(interview?.startedAt ?? chat.createdAt, chat.ownerFirstName),
    context: chat.context,
    expected: { safetyFlag: expected.safetyFlag, items: expected.items },
    unmarked: expected.unmarked,
    stored: stored.map(storedCodesView),
    canSave: canSaveOf(interview),
    hasNotes: (grade?.notesEnc ?? null) !== null,
  };
}

/**
 * Saves an ended chat as a test case. The access log is written before anything is decrypted; one
 * transaction inserts the case (after checking the transcript is still there) and marks the grade
 * as saved. Expected themes are taxonomy codes with a line on their side, or this chat's own other.*
 * labels (the model's words production already stores as codes; nothing typed by staff lands in a
 * plain column), one per code and side; an expected safety flag means none at all.
 */
export async function saveTestCase(
  ctx: AppContext,
  staff: StaffActor,
  responseId: string,
  body: TestCaseCreateBody,
): Promise<TestCaseCreateResponse> {
  assertTestToolsCaller(ctx, staff);
  const input = parseBody(TestCaseCreateBody, body);
  const chat = await loadChat(ctx.db, requireUuid(responseId));
  if (!chat) throw notFound();
  const interview = savableInterview(chat.interview);
  const stored = await storedThemesOf(ctx.db, interview.id);
  const ownLabels = new Set(stored.map((item) => item.code).filter(isOwnLabel));
  const expected = checkedExpected(input.expected, (item) => ownLabels.has(item.code));

  await logTestToolsRead(ctx, staff, "saveCase", interview.id);
  const transcript = readTranscript(ctx, interview);
  const grade = await gradeOf(ctx.db, interview.id);
  const attempts = await latestProductionAttempts(ctx.db, interview.id);
  const quick = await quickTapsOf(ctx.db, chat);

  const id = randomUUID();
  const now = realNow(ctx.clock);
  const notes = input.copyNotes && grade ? readableOrNull(openGradeNotes(ctx.crypto, grade.id, grade.notesEnc)) : null;
  const responder: TestCaseResponder = { requesterFirstName: chat.ownerFirstName, pronoun: chat.ownerPronoun, dateOfDate: chat.dateOfDate };
  const row: typeof testCases.$inferInsert = {
    id,
    origin: "saved_answer",
    titleEnc: sealCaseTitle(ctx.crypto, id, input.title),
    context: chat.context,
    transcriptEnc: sealCaseTranscript(ctx.crypto, id, caseTranscriptOf(transcript.entries)),
    responderEnc: sealCaseResponder(ctx.crypto, id, responder),
    userMessageChars: estimateSubjectOf({ context: chat.context, entries: transcript.entries }).userMessageChars,
    quickTaps: quick,
    expected,
    notesEnc: notes ? sealCaseNotes(ctx.crypto, id, notes) : null,
    originalEnc: attempts.length > 0 ? sealCaseOriginal(ctx.crypto, id, { v: 1, attempts: detachedAttempts(ctx, attempts) }) : null,
    sourceExtractionVersion: attempts[0]?.extractionVersion ?? interview.extractionVersion,
    sourcePromptFingerprint: attempts[0]?.promptFingerprint ?? null,
    sourceInterviewPromptVersion: interview.promptVersion,
    createdByStaffId: staff.id,
    createdAt: now,
    updatedAt: now,
  };
  await ctx.db.transaction(async (db) => {
    // The transcript may have gone since it was read: its copy goes with it, never kept past it.
    const [current] = await db.select({ transcriptEnc: interviews.transcriptEnc }).from(interviews).where(eq(interviews.id, interview.id)).for("share");
    if (!current || current.transcriptEnc === null) throw conflict(CHAT_GONE);
    await db.insert(testCases).values(row);
    await db.update(testGrades).set({ savedTestCaseId: id }).where(eq(testGrades.interviewId, interview.id));
  });
  ctx.logger.info("test_case_saved", { case_id: id });
  return { testCase: { id } };
}

/** The interview a save copies: an ended chat with its transcript. */
function savableInterview(interview: InterviewRow | null): InterviewRow {
  const reason = canSaveOf(interview).reason;
  if (reason === "no_chat" || !interview) throw conflict(NO_CHAT);
  if (reason === "chat_open") throw conflict(CHAT_OPEN);
  if (reason === "transcript_gone") throw conflict(CHAT_GONE);
  return interview;
}

function canSaveOf(interview: InterviewRow | null): TestSaveCasePrefill["canSave"] {
  if (!interview) return { ok: false, reason: "no_chat" };
  if (interview.endedAt === null) return { ok: false, reason: "chat_open" };
  if (interview.transcriptEnc === null) return { ok: false, reason: "transcript_gone" };
  return { ok: true, reason: null };
}

function readTranscript(ctx: Pick<AppContext, "crypto">, interview: InterviewRow): Transcript {
  let transcript: Transcript | null;
  try {
    transcript = decryptTranscript(ctx.crypto, interview.id, interview.transcriptEnc);
  } catch {
    transcript = null;
  }
  if (!transcript || !Array.isArray(transcript.entries)) throw conflict(CHAT_UNREADABLE);
  return transcript;
}

/**
 * The chat's own attempts as the case keeps them: fresh ids for each attempt and their run, so the
 * copy holds no id that leads back to the chat while its own rows last.
 */
function detachedAttempts(ctx: Pick<AppContext, "crypto">, rows: readonly (typeof testExtractionAttempts.$inferSelect)[]): PlainAttempt[] {
  const runId = randomUUID();
  return rows.map((row) => ({ ...plainAttemptOf(ctx.crypto, row), id: randomUUID(), runId }));
}

/** "Chat from Nov 28 (Alex's link)": when the chat started (test time) and whose link it was. */
function defaultTitle(at: Date, firstName: string | null): string {
  const day = SHORT_DAY.format(at);
  return firstName ? `Chat from ${day} (${firstName}'s link)` : `Chat from ${day}`;
}

// ---------------------------------------------------------------------------
// Reading the chat a case is saved from (codes only until the access log is written)
// ---------------------------------------------------------------------------

interface ChatSource {
  responseId: string;
  createdAt: Date;
  quickSubmittedAt: Date | null;
  quickStage: string | null;
  context: ResponderContext;
  ownerFirstName: string | null;
  ownerPronoun: TestCaseResponder["pronoun"];
  dateOfDate: string | null;
  interview: InterviewRow | null;
}

async function loadChat(db: Db, responseId: string): Promise<ChatSource | null> {
  const [row] = await db
    .select({
      responseId: responses.id,
      createdAt: responses.createdAt,
      quickSubmittedAt: responses.quickSubmittedAt,
      quickStage: responses.quickStage,
      context: requests.context,
      ownerFirstName: users.firstName,
      ownerPronoun: users.pronoun,
      dateOfDate: dates.dateOfDate,
    })
    .from(responses)
    .innerJoin(requests, eq(requests.id, responses.requestId))
    .innerJoin(users, eq(users.id, requests.userId))
    .leftJoin(dates, eq(dates.id, requests.dateId))
    .where(eq(responses.id, responseId));
  if (!row) return null;
  const [interview] = await db.select().from(interviews).where(eq(interviews.responseId, responseId));
  return {
    ...row,
    context: contextOf(interview?.context ?? row.context),
    // The users.pronoun check holds it to the three pronouns.
    ownerPronoun: row.ownerPronoun as TestCaseResponder["pronoun"],
    interview: interview ?? null,
  };
}

/**
 * The themes the app stored from the chat (not its quick taps). One extraction stores them all at
 * once, so within the same time they go by code and side: the same order every time.
 */
async function storedThemesOf(db: Db, interviewId: string): Promise<ThemeItemRow[]> {
  return db
    .select()
    .from(themeItems)
    .where(and(eq(themeItems.interviewId, interviewId), eq(themeItems.source, "interview")))
    .orderBy(asc(themeItems.createdAt), asc(themeItems.code), asc(themeItems.polarity), asc(themeItems.id));
}

async function gradeOf(db: Db, interviewId: string): Promise<typeof testGrades.$inferSelect | null> {
  const [grade] = await db.select().from(testGrades).where(eq(testGrades.interviewId, interviewId));
  return grade ?? null;
}

/** The quick option's codes and "when", if they used it. */
async function quickTapsOf(db: Db, chat: ChatSource): Promise<TestCaseQuickTaps | null> {
  if (chat.quickSubmittedAt === null) return null;
  const taps = await db
    .select({ code: themeItems.code, polarity: themeItems.polarity })
    .from(themeItems)
    .where(and(eq(themeItems.responseId, chat.responseId), eq(themeItems.source, "quick")))
    .orderBy(asc(themeItems.createdAt), asc(themeItems.code), asc(themeItems.id));
  return {
    worked: taps.filter((tap) => tap.polarity === "positive").map((tap) => tap.code),
    didntWork: taps.filter((tap) => tap.polarity === "negative").map((tap) => tap.code),
    stage: stageOrNull(chat.quickStage),
  };
}

/** The attempts of the app's own latest extraction run for the chat, in attempt order. */
async function latestProductionAttempts(db: Db, interviewId: string): Promise<(typeof testExtractionAttempts.$inferSelect)[]> {
  const a = testExtractionAttempts;
  const own = and(eq(a.interviewId, interviewId), isNull(a.experimentId));
  const [latest] = await db.select({ runId: a.runId }).from(a).where(own).orderBy(desc(a.createdAt), desc(a.attempt)).limit(1);
  if (!latest) return [];
  return db.select().from(a).where(and(own, eq(a.runId, latest.runId))).orderBy(asc(a.attempt));
}

function gradedThemeOf(row: ThemeItemRow): GradedTheme {
  // theme_items checks hold polarity, kind and stage to their lists.
  return { themeItemId: row.id, code: row.code, polarity: row.polarity as Polarity, kind: row.kind as Kind, stage: row.stage as Stage };
}

/** A stored theme with its codes only: the paraphrase stays encrypted (null here). */
function storedCodesView(row: ThemeItemRow): TestStoredItem {
  const draft = { ...gradedThemeOf(row), specificity: row.specificity as ThemeItemDraft["specificity"], confidence: row.confidence, paraphrase: null };
  return {
    ...itemView(draft, null),
    themeItemId: row.id,
    paraphraseDeleted: row.paraphraseEnc === null && row.paraphrasePurgeAfter !== null,
  };
}

function gradeMarksOf(grade: typeof testGrades.$inferSelect | null): TestGradeMark[] {
  const parsed = TestGradeMark.array().safeParse(grade?.marks ?? []);
  return parsed.success ? parsed.data : [];
}

function expectedItemsOf(value: unknown): TestExpectedTheme[] {
  const parsed = TestCaseExpected.shape.items.safeParse(value);
  return parsed.success ? parsed.data : [];
}

// ---------------------------------------------------------------------------
// Expected themes
// ---------------------------------------------------------------------------

/** A free other.<label>: the model's own words (other.no_spark and other.external are taxonomy codes). */
function isOwnLabel(code: string): boolean {
  return code.startsWith("other.") && !isTaxonomyCode(code);
}

/**
 * What a case may expect: taxonomy codes on a side with a line, or own labels `ownLabelAllowed`
 * accepts; one per code and side, the first winning. An expected safety flag means no themes.
 */
function checkedExpected(expected: TestCaseExpected, ownLabelAllowed: (item: TestExpectedTheme) => boolean): TestCaseExpected {
  if (expected.safetyFlag) return { safetyFlag: true, items: [] };
  const seen = new Set<string>();
  const items: TestExpectedTheme[] = [];
  for (const item of expected.items) {
    const allowed = isTaxonomyCode(item.code) ? displayLine(item.code, item.polarity) !== null : ownLabelAllowed(item);
    if (!allowed) throw new AppError("bad_request", NOT_A_THEME);
    const key = `${item.code}|${item.polarity}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ code: item.code, polarity: item.polarity, kind: item.kind, stage: item.stage });
  }
  return { safetyFlag: false, items };
}

/** The expected column read back (a value not in its shape expects nothing). */
function expectedOf(row: Pick<CaseRow, "expected">): TestCaseExpected {
  const parsed = TestCaseExpected.safeParse(row.expected);
  return parsed.success ? parsed.data : { safetyFlag: false, items: [] };
}

// ---------------------------------------------------------------------------
// Listing, reading, editing and deleting cases
// ---------------------------------------------------------------------------

/** Newest first. Written cases loaded together share a time, so those go by file name. */
export const NEWEST_CASES_FIRST = [desc(testCases.createdAt), asc(testCases.sourceFile), desc(testCases.id)];

/** Every test case, newest first, with its latest result. Titles are staff's own words: no access-log row. */
export async function listTestCases(ctx: AppContext, staff: StaffActor): Promise<TestCaseSummary[]> {
  assertTestToolsCaller(ctx, staff);
  const rows = await ctx.db.select().from(testCases).orderBy(...NEWEST_CASES_FIRST);
  const last = await lastResultsOf(ctx.db, null);
  return rows.map((row) => caseSummaryOf(ctx, row, last.get(row.id) ?? null));
}

/**
 * One test case with its chat, what it expects, the chat's own run at save time (scored against
 * that), every result newest first and the estimates for running it. The access log first.
 */
export async function getTestCase(ctx: AppContext, staff: StaffActor, caseId: string): Promise<TestCaseDetail> {
  assertTestToolsCaller(ctx, staff);
  const id = requireUuid(caseId);
  const [row] = await ctx.db.select().from(testCases).where(eq(testCases.id, id));
  if (!row) throw notFound();
  await logTestToolsRead(ctx, staff, "testCase", id);

  const expected = expectedOf(row);
  const transcript = readableOrNull(openCaseTranscript(ctx.crypto, id, row.transcriptEnc));
  const responder = readableOrNull(openCaseResponder(ctx.crypto, id, row.responderEnc));
  const currentFingerprint = extractionPromptFingerprint();
  const results = await resultsWithRuns(ctx.db, { caseId: id });
  const changes = await changesOf(ctx.db, results);
  const summary = caseSummaryOf(ctx, row, results[0] ? lastResultOf(results[0]) : null);
  return {
    ...summary,
    lines: chatLines({
      entries: transcript?.entries ?? [],
      written: summary.origin === "written",
      steps: [],
      endReason: null,
      badQuestions: [],
      interviewModel: ctx.config.llm.interviewModel,
      firstName: responder?.requesterFirstName ?? null,
    }),
    quick: quickView(row.quickTaps),
    responder: {
      requesterFirstName: responder?.requesterFirstName ?? null,
      pronoun: responder?.pronoun ?? null,
      dateOfDate: responder?.dateOfDate ?? null,
    },
    expected,
    mustNotAppear: row.mustNotAppearEnc === null ? [] : readableOrNull(openCaseMustNotAppear(ctx.crypto, id, row.mustNotAppearEnc)),
    notes: readableOrNull(openCaseNotes(ctx.crypto, id, row.notesEnc)),
    original: originalView(ctx, row, expected, currentFingerprint),
    results: results.map((result) => resultView(ctx, result, { caseTitle: summary.title, change: changes.get(result.result.id) ?? null, currentFingerprint })),
    estimates: await estimatesForEveryModel(ctx, [{ context: contextOf(row.context), userMessageChars: row.userMessageChars }]),
    models: runModelOptions(ctx.config),
    limits: extractionLimits(ctx.config),
  };
}

/**
 * Changes a case's title, notes or expected themes. New themes come from the taxonomy only; the
 * chat's own other.* labels it already expects may stay or go. Nothing stored is re-scored: new runs
 * use what it expects now.
 */
export async function updateTestCase(ctx: AppContext, staff: StaffActor, caseId: string, body: TestCaseUpdateBody): Promise<TestCaseResponse> {
  assertTestToolsCaller(ctx, staff);
  const input = parseBody(TestCaseUpdateBody, body);
  const id = requireUuid(caseId);
  const updated = await ctx.db.transaction(async (db) => {
    const [row] = await db.select().from(testCases).where(eq(testCases.id, id)).for("update");
    if (!row) throw notFound();
    const kept = new Set(expectedOf(row).items.filter((item) => isOwnLabel(item.code)).map((item) => `${item.code}|${item.polarity}`));
    const fields: Partial<typeof testCases.$inferInsert> = { updatedAt: realNow(ctx.clock) };
    if (input.title !== undefined) fields.titleEnc = sealCaseTitle(ctx.crypto, id, input.title);
    if (input.notes !== undefined) fields.notesEnc = input.notes ? sealCaseNotes(ctx.crypto, id, input.notes) : null;
    if (input.expected !== undefined) fields.expected = checkedExpected(input.expected, (item) => kept.has(`${item.code}|${item.polarity}`));
    const [saved] = await db.update(testCases).set(fields).where(eq(testCases.id, id)).returning();
    return saved!;
  });
  ctx.logger.info("test_case_updated", { case_id: id });
  const last = await lastResultsOf(ctx.db, [id]);
  return { testCase: caseSummaryOf(ctx, updated, last.get(id) ?? null) };
}

/**
 * Deletes a case for good: its results go with it (cascade), and so does any run left with no
 * results. The grade it was saved from loses its badge (set null).
 */
export async function deleteTestCase(ctx: AppContext, staff: StaffActor, caseId: string): Promise<void> {
  assertTestToolsCaller(ctx, staff);
  const id = requireUuid(caseId);
  const runsDeleted = await ctx.db.transaction(async (db) => {
    const [row] = await db.select({ id: testCases.id }).from(testCases).where(eq(testCases.id, id)).for("update");
    if (!row) throw notFound();
    const runIds = (await db.selectDistinct({ runId: testCaseResults.runId }).from(testCaseResults).where(eq(testCaseResults.caseId, id))).map((r) => r.runId);
    await db.delete(testCases).where(eq(testCases.id, id));
    if (runIds.length === 0) return 0;
    const emptied = await db
      .delete(testCaseRuns)
      .where(
        and(
          inArray(testCaseRuns.id, runIds),
          sql`not exists (select 1 from ${testCaseResults} where ${testCaseResults.runId} = ${testCaseRuns.id})`,
        ),
      )
      .returning({ id: testCaseRuns.id });
    return emptied.length;
  });
  ctx.logger.info("test_case_deleted", { case_id: id, runs_deleted: runsDeleted });
}

function caseSummaryOf(ctx: Pick<AppContext, "crypto">, row: CaseRow, lastResult: TestCaseSummary["lastResult"]): TestCaseSummary {
  const expected = expectedOf(row);
  return {
    id: row.id,
    // The test_cases check holds it to the list.
    origin: row.origin as TestCaseOrigin,
    sourceFile: row.sourceFile,
    title: titleOf(ctx, row),
    context: contextOf(row.context),
    expectedCount: expected.items.length,
    expectsSafetyFlag: expected.safetyFlag,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    lastResult,
  };
}

/** A case's title, for every page that names it. */
export function titleOf(ctx: Pick<AppContext, "crypto">, row: Pick<CaseRow, "id" | "titleEnc">): string {
  return readableOrNull(openCaseTitle(ctx.crypto, row.id, row.titleEnc)) ?? UNREADABLE_TITLE;
}

/** Each case's latest result: the one from the newest run that included it, whatever its status. */
async function lastResultsOf(db: Db, caseIds: string[] | null): Promise<Map<string, NonNullable<TestCaseSummary["lastResult"]>>> {
  if (caseIds !== null && caseIds.length === 0) return new Map();
  const rows = await db
    .selectDistinctOn([testCaseResults.caseId], {
      caseId: testCaseResults.caseId,
      runId: testCaseResults.runId,
      status: testCaseResults.status,
      outcome: testCaseResults.outcome,
      finishedAt: testCaseResults.finishedAt,
      runCreatedAt: testCaseRuns.createdAt,
      model: testCaseRuns.model,
      effort: testCaseRuns.effort,
    })
    .from(testCaseResults)
    .innerJoin(testCaseRuns, eq(testCaseRuns.id, testCaseResults.runId))
    .where(caseIds === null ? undefined : inArray(testCaseResults.caseId, caseIds))
    .orderBy(testCaseResults.caseId, desc(testCaseRuns.createdAt), desc(testCaseRuns.id));
  return new Map(
    rows.map((row) => [
      row.caseId,
      {
        runId: row.runId,
        at: (row.finishedAt ?? row.runCreatedAt).toISOString(),
        modelLabel: modelLabel(row.model),
        effort: row.effort as LlmEffort,
        status: row.status as TestResultStatus,
        outcome: row.outcome as TestRunOutcome | null,
      },
    ]),
  );
}

function lastResultOf({ result, run }: ResultWithRun): NonNullable<TestCaseSummary["lastResult"]> {
  return {
    runId: run.id,
    at: (result.finishedAt ?? run.createdAt).toISOString(),
    modelLabel: modelLabel(run.model),
    effort: run.effort as LlmEffort,
    status: result.status as TestResultStatus,
    outcome: result.outcome as TestRunOutcome | null,
  };
}

function quickView(value: unknown): TestCaseDetail["quick"] {
  const parsed = TestCaseQuickTaps.safeParse(value);
  if (!parsed.success) return null;
  const taps = (codes: string[], polarity: Polarity) => codes.map((code) => ({ code, line: displayLine(code, polarity) }));
  return { worked: taps(parsed.data.worked, "positive"), didntWork: taps(parsed.data.didntWork, "negative"), stage: parsed.data.stage };
}

/** The chat's own run at save time, scored against what the case expects (from its last usable attempt). */
function originalView(ctx: Pick<AppContext, "crypto">, row: CaseRow, expected: TestCaseExpected, currentFingerprint: string): TestCaseDetail["original"] {
  const original = readableOrNull(openCaseOriginal(ctx.crypto, row.id, row.originalEnc));
  if (!original) return null;
  const attempts: TestAttemptView[] = original.attempts.map((attempt) => plainAttemptView(attempt, { source: "app", currentFingerprint }));
  const usable = [...original.attempts].reverse().find((attempt) => attempt.outcome === "usable" && attempt.items !== null);
  const score = usable?.items
    ? scoreExtraction(expected, extractedFromKept({ safetyFlag: usable.safetyFlag ?? false, kept: usable.items.kept.map(({ item }) => item) }))
    : null;
  return { attempts, score };
}

// ---------------------------------------------------------------------------
// Results, as the case and run pages show them
// ---------------------------------------------------------------------------

/** A result with the run it belongs to. */
export interface ResultWithRun {
  result: ResultRow;
  run: Pick<RunRow, "id" | "model" | "effort" | "extractionVersion" | "promptFingerprint" | "createdAt">;
}

/** Results with their runs: runs' in position order, or one case's newest first. */
export async function resultsWithRuns(db: Db, where: { runId: string } | { runIds: readonly string[] } | { caseId: string }): Promise<ResultWithRun[]> {
  if ("runIds" in where && where.runIds.length === 0) return [];
  const filter =
    "runId" in where
      ? eq(testCaseResults.runId, where.runId)
      : "runIds" in where
        ? inArray(testCaseResults.runId, [...where.runIds])
        : eq(testCaseResults.caseId, where.caseId);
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
    .where(filter)
    .orderBy(
      ...("caseId" in where
        ? [desc(testCaseRuns.createdAt), desc(testCaseRuns.id)]
        : [asc(testCaseResults.runId), asc(testCaseResults.position), asc(testCaseResults.id)]),
    );
}

export type ResultChange = TestRunResultView["change"];

/** How a result ranks: a pass beats one with a different "when" or type, which beats a fail, which beats a case that couldn't run. */
const RANK: Record<TestRunOutcome | "error", number> = { pass: 3, pass_with_differences: 2, fail: 1, error: 0 };

function rankOf(status: string, outcome: string | null): number | null {
  if (status === "error") return RANK.error;
  if (status === "done" && outcome !== null && outcome in RANK) return RANK[outcome as TestRunOutcome];
  return null;
}

/**
 * For each finished result: better, worse or the same as the latest scored (done) result for the
 * same case, model and effort in an earlier run, or new when there is none. Codes only.
 */
export async function changesOf(db: Db, results: readonly ResultWithRun[]): Promise<Map<string, ResultChange>> {
  const changes = new Map<string, ResultChange>();
  const finished = results.filter(({ result }) => rankOf(result.status, result.outcome) !== null);
  if (finished.length === 0) return changes;
  const history = await db
    .select({
      caseId: testCaseResults.caseId,
      outcome: testCaseResults.outcome,
      runId: testCaseRuns.id,
      model: testCaseRuns.model,
      effort: testCaseRuns.effort,
      createdAt: testCaseRuns.createdAt,
    })
    .from(testCaseResults)
    .innerJoin(testCaseRuns, eq(testCaseRuns.id, testCaseResults.runId))
    .where(
      and(
        eq(testCaseResults.status, "done"),
        inArray(testCaseResults.caseId, [...new Set(finished.map(({ result }) => result.caseId))]),
        lt(testCaseRuns.createdAt, latestRunStart(finished)),
      ),
    )
    .orderBy(desc(testCaseRuns.createdAt), desc(testCaseRuns.id));
  // Each case's scored results per model and effort, newest first, so each lookup reads only its own.
  const earlier = new Map<string, typeof history>();
  for (const row of history) {
    const key = historyKey(row.caseId, row.model, row.effort);
    const rows = earlier.get(key);
    if (rows) rows.push(row);
    else earlier.set(key, [row]);
  }
  for (const { result, run } of finished) {
    const previous = earlier
      .get(historyKey(result.caseId, run.model, run.effort))
      ?.find((row) => row.createdAt < run.createdAt && row.runId !== run.id);
    const now = rankOf(result.status, result.outcome)!;
    const before = previous ? rankOf("done", previous.outcome) : null;
    changes.set(result.id, before === null ? "new" : now > before ? "better" : now < before ? "worse" : "same");
  }
  return changes;
}

function historyKey(caseId: string, model: string, effort: string): string {
  return `${caseId}|${model}|${effort}`;
}

function latestRunStart(results: readonly ResultWithRun[]): Date {
  return new Date(results.reduce((latest, { run }) => Math.max(latest, run.createdAt.getTime()), 0));
}

/** What a result cost: every attempt, at list prices. */
function costOfAttempts(attempts: readonly CaseResultAttempt[]): TestCost {
  return sumCosts(attempts.map((attempt) => costOfUsage(attempt.model, attempt.usage, { fallbackUsed: attempt.fallbackUsed })));
}

/** How long a result's model calls took, all attempts together. */
function latencyOfAttempts(attempts: readonly CaseResultAttempt[]): number | null {
  return attempts.length === 0 ? null : attempts.reduce((sum, attempt) => sum + attempt.latencyMs, 0);
}

function scoreOf(value: unknown): TestScore | null {
  const parsed = TestScore.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function wordCheckOf(value: unknown): TestWordCheck | null {
  const parsed = TestWordCheck.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** A result in codes and counts, as a run's summary reads it. Nothing decrypted. */
export function summarizedResultOf({ result }: ResultWithRun, change: ResultChange): SummarizedResult {
  const attempts = caseResultAttemptsOf(result.attempts);
  return {
    status: result.status as TestResultStatus,
    outcome: result.outcome as TestRunOutcome | null,
    score: scoreOf(result.score),
    wordCheck: wordCheckOf(result.wordCheck),
    cost: costOfAttempts(attempts),
    latencyMs: latencyOfAttempts(attempts),
    change,
  };
}

/** A result with what the AI sent back, decrypted: for pages that have written the access log. */
export function resultView(
  ctx: Pick<AppContext, "crypto">,
  { result, run }: ResultWithRun,
  extra: { caseTitle: string; change: ResultChange; currentFingerprint: string },
): TestRunResultView {
  const attempts = caseResultAttemptsOf(result.attempts);
  const output = openResultOutput(ctx.crypto, result.id, result.outputEnc);
  return {
    id: result.id,
    runId: run.id,
    caseId: result.caseId,
    caseTitle: extra.caseTitle,
    position: result.position,
    model: run.model,
    modelLabel: modelLabel(run.model),
    effort: run.effort as LlmEffort,
    status: result.status as TestResultStatus,
    error: result.error as TestResultError | null,
    configProblem: result.configProblem as LlmConfigProblem | null,
    outcome: result.outcome as TestRunOutcome | null,
    score: scoreOf(result.score),
    wordCheck: wordCheckOf(result.wordCheck),
    foundWords: readableOrNull(output)?.foundWords ?? null,
    attempts: caseAttemptsView({
      resultId: result.id,
      run,
      at: result.finishedAt ?? result.startedAt ?? run.createdAt,
      currentFingerprint: extra.currentFingerprint,
      attempts,
      output,
    }),
    cost: costOfAttempts(attempts),
    latencyMs: latencyOfAttempts(attempts),
    change: extra.change,
    finishedAt: result.finishedAt?.toISOString() ?? null,
  };
}

// ---------------------------------------------------------------------------
// Shared with the run pages
// ---------------------------------------------------------------------------

/** The models a run may use: the catalog's, since runs take catalog models only (no price, no run). */
export function runModelOptions(config: Pick<AppConfig, "llm">): TestModelOption[] {
  return testModelOptions(config).filter((option) => modelSpec(option.id) !== undefined);
}

/** The server's own limits the copy quotes. */
export function extractionLimits(config: Pick<AppConfig, "llm">): TestExtractionLimits {
  return {
    minConfidence: EXTRACTION_MIN_CONFIDENCE,
    maxItems: EXTRACTION_MAX_ITEMS,
    attemptTimeoutSeconds: Math.round(EXTRACTION_TIMEOUT_MS / 1000),
    interviewTimeoutSeconds: Math.round(config.llm.interviewTimeoutMs / 1000),
  };
}

function contextOf(context: string): ResponderContext {
  return context === "ended_after_dates" ? "ended_after_dates" : "single_date";
}

function stageOrNull(stage: string | null): Stage | null {
  return stage !== null && (STAGES as readonly string[]).includes(stage) ? (stage as Stage) : null;
}
