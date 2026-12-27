import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import type {
  TestAnswerDetail,
  TestAnswerList,
  TestAnswerRow,
  TestAttemptView,
  TestCanSaveCase,
  TestCost,
  TestExperimentView,
  TestExtractionLimits,
  TestGradingSummary,
  TestScore,
  TestStoredItem,
} from "@/lib/contracts";
import {
  INTERVIEW_END_REASONS,
  STAGES,
  TEST_TOOLS,
  type AnswerVerdict,
  type InterviewEndReason,
  type Polarity,
  type ResponderContext,
  type Stage,
  type TestSkipReason,
} from "@/lib/domain";
import { displayLine } from "@/lib/taxonomy";
import { modelSpec } from "../../config";
import type { AppContext } from "../../context";
import { isUuid, shownLinkStatus } from "../../dates/summary";
import { dates, interviews, jobs, requests, responses, testExtractionAttempts, testGrades, testInterviewSteps, themeItems, users } from "../../db/schema";
import { notFound } from "../../errors";
import { skipReasonFor } from "../../extraction/extract";
import { EXTRACTION_TIMEOUT_MS, extractionPromptFingerprint } from "../../extraction/prompt";
import { EXTRACTION_MAX_ITEMS, EXTRACTION_MIN_CONFIDENCE } from "../../extraction/schema";
import { decryptTranscript, type TranscriptEntry } from "../../interview/transcript";
import { requireUuid, type StaffActor } from "../../moderation/access-log";
import { experimentRowsOf, experimentStatusOf } from "./experiments";
import { badQuestionsOf, gradesTheExtraction, gradeViewOf, marksOf, missedOf } from "./grades";
import { assertTestToolsCaller, logTestToolsRead } from "./guard";
import { chatCost, chatLines } from "./lines";
import { testModelOptions } from "./models";
import { estimatesForEveryModel, estimateSubjectOf, sumCosts } from "./pricing";
import { expectedFromGrade, extractedFromKept, scoreExtraction, type Extracted } from "./scoring";
import { attemptView, chatStepOf, storedItemView } from "./views";

/**
 * The answers inspector (final design 5.3, decisions 2 and 4): every answer to a test link, and for
 * one, what was tapped, the chat with each interviewer line marked the AI's or the script's and why,
 * every extraction attempt with what the model sent back, the themes kept and dropped, the grade and
 * the re-runs side by side with the original.
 *
 * - The list decrypts nothing and writes nothing: codes, counts and times only.
 * - Opening one answer whose response has a chat writes the staff access log first (guard.ts), before
 *   anything is decrypted; if that write fails, nothing is read.
 * - What the testing tools recorded about a chat (steps, attempts, re-runs, grading notes) is read
 *   only while its transcript exists (G4), so nothing derived from a deleted chat shows in the gap
 *   before the recorder's purge. The themes the app stored stay, as they do in production.
 * - Nothing here writes anything but that access-log row.
 */

export const ANSWER_FILTERS = ["all", "chats", "to_grade", "needs_look"] as const;
export type AnswerFilter = (typeof ANSWER_FILTERS)[number];

/** A filter from a query string; anything else is all of them. */
export function answerFilterOf(value: unknown): AnswerFilter {
  return typeof value === "string" && (ANSWER_FILTERS as readonly string[]).includes(value) ? (value as AnswerFilter) : "all";
}

/** An answer as its page shows it. */
export interface AnswerDetail extends TestAnswerDetail {
  /**
   * The app's own extraction against the founder's grading ("Against your grading: the original 4 of
   * 5"), when the chat's themes were stored and it is graded. TestExperimentView has the re-runs' side.
   */
  originalVsGrade: TestScore | null;
  /** The latest run of the app's own extraction, with what it cost and took in all, when it was recorded. */
  originalRun: { attempts: TestAttemptView[]; cost: TestCost; latencyMs: number } | null;
}

export async function listAnswers(
  ctx: AppContext,
  staff: StaffActor,
  query: { filter?: AnswerFilter; before?: string | null } = {},
): Promise<TestAnswerList> {
  assertTestToolsCaller(ctx, staff);
  const cursor = cursorOf(query.before);
  const pageSize = TEST_TOOLS.answersPageSize;
  const rows = await answerRows(ctx, and(filterCondition(query.filter ?? "all"), cursor ? olderThan(cursor) : undefined), pageSize + 1);
  const page = rows.slice(0, pageSize);
  const last = page.at(-1);
  const now = ctx.clock.now();
  return {
    answers: page.map((row) => answerRowOf(row, now)),
    next: rows.length > pageSize && last ? cursorFor(last.createdAt, last.responseId) : null,
    summary: await gradingSummary(ctx),
  };
}

export async function getAnswerDetail(ctx: AppContext, staff: StaffActor, responseId: string): Promise<AnswerDetail> {
  assertTestToolsCaller(ctx, staff);
  const id = requireUuid(responseId);
  const [row] = await answerRows(ctx, eq(responses.id, id), 1);
  const [response] = await ctx.db.select().from(responses).where(eq(responses.id, id));
  if (!row || !response) throw notFound();
  const [interview] = await ctx.db.select().from(interviews).where(eq(interviews.responseId, id));
  // Spec (Security): every staff read of a chat goes in the access log, before any of it is decrypted.
  if (interview) await logTestToolsRead(ctx, staff, "answer", interview.id);

  const now = ctx.clock.now();
  const answerRow = answerRowOf(row, now);
  const quick = await quickOf(ctx, response);
  const limits = limitsOf(ctx);
  const base = {
    row: answerRow,
    completedAt: iso(response.completedAt),
    turningPointStage: stageOf(interview ? interview.turningPointStage : response.turningPointStage),
    inReport: response.reportId !== null,
    quick,
    models: catalogModels(ctx),
    limits,
    savedCaseIds: [] as string[],
  };
  if (!interview) {
    return {
      ...base,
      chat: null,
      extraction: null,
      grade: null,
      experiments: [],
      estimates: [],
      canRerun: false,
      canSaveCase: canSaveCaseOf(null),
      nextToGrade: await nextToGradeAfter(ctx, id),
      originalVsGrade: null,
      originalRun: null,
    };
  }
  return { ...base, ...(await chatParts(ctx, { interview, response, firstName: row.ownerFirstName })), nextToGrade: await nextToGradeAfter(ctx, id) };
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

const FINISHED_EXTRACTION = ["done", "failed", "skipped"];

/** Every answer's row: the response, its link and owner, its date if still on file, its chat and grade, and counts. */
function answerRows(ctx: Pick<AppContext, "db">, where: SQL | undefined, limit: number) {
  return ctx.db
    .select({
      responseId: responses.id,
      createdAt: responses.createdAt,
      isShadow: responses.isShadow,
      excludedReason: responses.excludedReason,
      ownerId: users.id,
      ownerFirstName: users.firstName,
      requestId: requests.id,
      requestContext: requests.context,
      requestStatus: requests.status,
      requestExpiresAt: requests.expiresAt,
      dateOfDate: dates.dateOfDate,
      interviewId: interviews.id,
      endedAt: interviews.endedAt,
      turns: interviews.turns,
      extractionStatus: interviews.extractionStatus,
      safetyFlag: interviews.safetyFlag,
      selfHarmFlag: interviews.selfHarmFlag,
      minorFlag: interviews.minorFlag,
      // Whether there is one, never the ciphertext itself.
      transcriptPresent: sql<boolean>`${interviews.transcriptEnc} is not null`,
      transcriptPurgeAfter: interviews.transcriptPurgeAfter,
      verdict: testGrades.verdict,
      savedTestCaseId: testGrades.savedTestCaseId,
      quickTaps: sql<number>`(select count(*)::int from ${themeItems} where ${themeItems.responseId} = ${responses.id} and ${themeItems.source} = 'quick')`,
      themesKept: sql<number>`(select count(*)::int from ${themeItems} where ${themeItems.responseId} = ${responses.id} and ${themeItems.source} = 'interview')`,
      scriptQuestions: sql<number>`(select count(*)::int from ${testInterviewSteps} where ${testInterviewSteps.interviewId} = ${interviews.id} and ${testInterviewSteps.decision} = 'script_question')`,
    })
    .from(responses)
    .innerJoin(requests, eq(requests.id, responses.requestId))
    .innerJoin(users, eq(users.id, requests.userId))
    .leftJoin(dates, eq(dates.id, requests.dateId))
    .leftJoin(interviews, eq(interviews.responseId, responses.id))
    .leftJoin(testGrades, eq(testGrades.interviewId, interviews.id))
    .where(where)
    .orderBy(desc(responses.createdAt), desc(responses.id))
    .limit(limit);
}

type AnswerRowData = Awaited<ReturnType<typeof answerRows>>[number];

function answerRowOf(row: AnswerRowData, now: Date): TestAnswerRow {
  const hasChat = row.interviewId !== null;
  const transcriptPresent = hasChat && row.transcriptPresent === true;
  return {
    responseId: row.responseId,
    createdAt: row.createdAt.toISOString(),
    requester: { firstName: row.ownerFirstName, shortId: row.ownerId.slice(0, 8) },
    link: {
      requestId: row.requestId,
      context: contextOf(row.requestContext),
      dateOfDate: row.dateOfDate,
      status: shownLinkStatus({ status: row.requestStatus, expiresAt: row.requestExpiresAt }, now),
    },
    secondDevice: row.isShadow,
    excludedReason: excludedReasonOf(row.excludedReason),
    quickTaps: Number(row.quickTaps),
    chat: !hasChat ? "none" : row.endedAt === null ? "open" : "ended",
    answers: row.turns ?? 0,
    extraction: row.extractionStatus === null ? null : extractionStateOf(row.extractionStatus),
    themesKept: Number(row.themesKept),
    // The steps go with the transcript, so the count is known only while it exists.
    scriptQuestions: transcriptPresent ? Number(row.scriptQuestions) : null,
    flagged: row.safetyFlag === true || row.selfHarmFlag === true || row.minorFlag === true,
    verdict: row.verdict as AnswerVerdict | null,
    savedAsCase: row.savedTestCaseId !== null,
    transcript: !hasChat ? "none" : transcriptPresent ? "present" : "deleted",
    transcriptDeletesAt: transcriptPresent ? iso(row.transcriptPurgeAfter) : null,
  };
}

function filterCondition(filter: AnswerFilter): SQL | undefined {
  switch (filter) {
    case "all":
      return undefined;
    case "chats":
      return isNotNull(interviews.id);
    case "to_grade":
      return toGrade();
    case "needs_look":
      return needsALook();
  }
}

/** An ended chat whose themes are in (or failed, or skipped), still there to read, with no verdict yet. */
function toGrade(): SQL {
  return and(
    isNotNull(interviews.endedAt),
    inArray(interviews.extractionStatus, FINISHED_EXTRACTION),
    isNotNull(interviews.transcriptEnc),
    isNull(testGrades.verdict),
  )!;
}

/** Extraction failed, the script stood in for the AI, something was flagged, or the founder's verdict wasn't good. */
function needsALook(): SQL {
  return or(
    eq(interviews.extractionStatus, "failed"),
    and(
      isNotNull(interviews.transcriptEnc),
      sql`exists (select 1 from ${testInterviewSteps} where ${testInterviewSteps.interviewId} = ${interviews.id} and ${testInterviewSteps.decision} = 'script_question')`,
    ),
    eq(interviews.safetyFlag, true),
    eq(interviews.selfHarmFlag, true),
    eq(interviews.minorFlag, true),
    isNotNull(responses.excludedReason),
    inArray(testGrades.verdict, ["needs_work", "wrong"]),
  )!;
}

/** Keyset paging, newest first: the cursor is the last row's time and id. */
function olderThan(cursor: { at: Date; id: string }): SQL {
  return or(lt(responses.createdAt, cursor.at), and(eq(responses.createdAt, cursor.at), lt(responses.id, cursor.id)))!;
}

function cursorFor(at: Date, id: string): string {
  return Buffer.from(`${at.toISOString()}|${id}`, "utf8").toString("base64url");
}

/** A cursor this module made, or null (a malformed one starts from the newest). */
function cursorOf(raw: string | null | undefined): { at: Date; id: string } | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 128 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  const [at, id, ...rest] = Buffer.from(raw, "base64url").toString("utf8").split("|");
  if (rest.length > 0 || !at || !isUuid(id)) return null;
  const time = new Date(at);
  return Number.isNaN(time.getTime()) || time.toISOString() !== at ? null : { at: time, id: id.toLowerCase() };
}

/**
 * The founder's grading so far, across every chat: how many are graded and how, how the marked themes
 * went, and how often the script's question stood in for the AI's (from the steps of chats still there).
 */
async function gradingSummary(ctx: Pick<AppContext, "db">): Promise<TestGradingSummary> {
  const [chats] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(interviews).where(isNotNull(interviews.endedAt));
  const grades = await ctx.db
    .select({ verdict: testGrades.verdict, rating: testGrades.interviewerRating, marks: testGrades.marks, missed: testGrades.missed, bad: testGrades.badQuestions })
    .from(testGrades);
  const [steps] = await ctx.db
    .select({
      questions: sql<number>`(count(*) filter (where ${testInterviewSteps.decision} in ('ai_question', 'ai_follow_up', 'script_question')))::int`,
      script: sql<number>`(count(*) filter (where ${testInterviewSteps.decision} = 'script_question'))::int`,
    })
    .from(testInterviewSteps)
    .innerJoin(interviews, eq(interviews.id, testInterviewSteps.interviewId))
    .where(isNotNull(interviews.transcriptEnc));
  const marks = grades.flatMap((grade) => marksOf(grade.marks));
  const count = <T>(values: readonly T[], value: T) => values.filter((candidate) => candidate === value).length;
  const verdicts = grades.map((grade) => grade.verdict);
  const ratings = grades.map((grade) => grade.rating);
  return {
    chats: Number(chats?.n ?? 0),
    graded: verdicts.filter((verdict) => verdict !== null).length,
    verdicts: { good: count(verdicts, "good"), needsWork: count(verdicts, "needs_work"), wrong: count(verdicts, "wrong") },
    marks: {
      correct: count(marks.map((mark) => mark.mark), "correct"),
      partly: count(marks.map((mark) => mark.mark), "partly"),
      wrong: count(marks.map((mark) => mark.mark), "wrong"),
    },
    missed: grades.reduce((sum, grade) => sum + missedOf(grade.missed).length, 0),
    ratings: { natural: count(ratings, "natural"), okay: count(ratings, "okay"), awkward: count(ratings, "awkward") },
    interviewerQuestions: Number(steps?.questions ?? 0),
    scriptQuestions: Number(steps?.script ?? 0),
    badQuestions: grades.reduce((sum, grade) => sum + badQuestionsOf(grade.bad).length, 0),
  };
}

/** The newest other answer still to grade, for "Next answer to grade". */
async function nextToGradeAfter(ctx: Pick<AppContext, "db">, responseId: string): Promise<string | null> {
  const [next] = await ctx.db
    .select({ id: responses.id })
    .from(responses)
    .innerJoin(interviews, eq(interviews.responseId, responses.id))
    .leftJoin(testGrades, eq(testGrades.interviewId, interviews.id))
    .where(and(toGrade(), ne(responses.id, responseId)))
    .orderBy(desc(responses.createdAt), desc(responses.id))
    .limit(1);
  return next?.id ?? null;
}

// ---------------------------------------------------------------------------
// One answer
// ---------------------------------------------------------------------------

type ResponseRow = typeof responses.$inferSelect;
type InterviewRow = typeof interviews.$inferSelect;
type ChatParts = Pick<
  AnswerDetail,
  "chat" | "extraction" | "grade" | "experiments" | "estimates" | "canRerun" | "canSaveCase" | "savedCaseIds" | "originalVsGrade" | "originalRun"
>;

/** Everything about the chat. Runs only after the access-log row is written. */
async function chatParts(ctx: AppContext, input: { interview: InterviewRow; response: ResponseRow; firstName: string | null }): Promise<ChatParts> {
  const { interview, response } = input;
  const present = interview.transcriptEnc !== null;
  const entries = present ? readEntries(ctx, interview) : null;
  const currentFingerprint = extractionPromptFingerprint();

  const steps = present ? await stepsOf(ctx, interview.id) : [];
  const production = present ? await productionRuns(ctx, interview.id, currentFingerprint) : [];
  const latestRun = production[0] ?? [];
  const stored = await storedItemsOf(ctx, interview.id, lastUsable(latestRun));
  const gradeRow = await gradeRowOf(ctx, interview.id);
  const grade = gradeRow ? gradeViewOf(ctx, gradeRow, { transcriptPresent: present, themeItemIds: new Set(stored.map((item) => item.themeItemId)) }) : null;
  const endReason = endReasonOf(interview.endReason);
  const lines =
    entries === null
      ? null
      : chatLines({
          entries,
          steps,
          endReason,
          badQuestions: grade?.badQuestions ?? [],
          interviewModel: ctx.config.llm.interviewModel,
          firstName: input.firstName,
        });

  const flagged = interview.safetyFlag || interview.selfHarmFlag || interview.minorFlag;
  const status = extractionStatusOf(interview.extractionStatus);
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
  const asGraded = graded ? { safetyFlag: graded.safetyFlag, items: graded.items } : null;
  const canRerun = interview.endedAt !== null && entries !== null;

  return {
    chat: {
      interviewId: interview.id,
      startedAt: interview.startedAt.toISOString(),
      endedAt: iso(interview.endedAt),
      endReason,
      turns: interview.turns,
      promptVersion: interview.promptVersion,
      flags: { safety: interview.safetyFlag, selfHarm: interview.selfHarmFlag, minor: interview.minorFlag },
      transcriptDeletedAt: iso(interview.transcriptDeletedAt),
      lines,
      cost: chatCost(lines ?? []),
    },
    extraction: {
      status,
      skipReason: status === "skipped" ? skipReasonOf(interview, response, latestRun) : null,
      extractedAt: iso(interview.extractedAt),
      version: interview.extractionVersion,
      safetyFlag: interview.safetyFlag,
      stored,
      attempts: production.flat(),
      attemptsRecorded: production.length > 0,
      waiting: status === "queued" ? await waitingOf(ctx, interview.id, latestRun) : null,
    },
    grade,
    experiments: present ? await experimentViewsOf(ctx, interview.id, { currentFingerprint, original, graded: asGraded }) : [],
    estimates: canRerun ? await estimatesForEveryModel(ctx, [estimateSubjectOf({ context: contextOf(interview.context), entries: entries! })]) : [],
    canRerun,
    canSaveCase: canSaveCaseOf(interview),
    savedCaseIds: grade?.savedTestCaseId ? [grade.savedTestCaseId] : [],
    originalVsGrade: asGraded && original ? scoreExtraction(asGraded, original) : null,
    originalRun:
      latestRun.length > 0
        ? {
            attempts: latestRun,
            cost: sumCosts(latestRun.map((attempt) => attempt.cost)),
            latencyMs: latestRun.reduce((sum, attempt) => sum + attempt.latencyMs, 0),
          }
        : null,
  };
}

/** The chat's entries, or null when its transcript can't be decrypted (the page says so). */
function readEntries(ctx: Pick<AppContext, "crypto">, interview: InterviewRow): readonly TranscriptEntry[] | null {
  try {
    const transcript = decryptTranscript(ctx.crypto, interview.id, interview.transcriptEnc);
    return Array.isArray(transcript?.entries) ? transcript.entries : null;
  } catch {
    return null;
  }
}

async function quickOf(ctx: Pick<AppContext, "db">, response: ResponseRow): Promise<TestAnswerDetail["quick"]> {
  if (response.quickSubmittedAt === null) return null;
  const taps = await ctx.db
    .select({ code: themeItems.code, polarity: themeItems.polarity })
    .from(themeItems)
    .where(and(eq(themeItems.responseId, response.id), eq(themeItems.source, "quick")))
    .orderBy(asc(themeItems.createdAt), asc(themeItems.id));
  const tap = (item: { code: string; polarity: string }) => ({ code: item.code, line: displayLine(item.code, item.polarity as Polarity) });
  return {
    submittedAt: response.quickSubmittedAt.toISOString(),
    worked: taps.filter((item) => item.polarity === "positive").map(tap),
    didntWork: taps.filter((item) => item.polarity === "negative").map(tap),
    stage: stageOf(response.quickStage),
  };
}

async function stepsOf(ctx: Pick<AppContext, "db" | "crypto">, interviewId: string) {
  const rows = await ctx.db.select().from(testInterviewSteps).where(eq(testInterviewSteps.interviewId, interviewId)).orderBy(asc(testInterviewSteps.entryIndex));
  return rows.map((row) => chatStepOf(ctx, row));
}

/** The app's own extraction attempts, one run per execution, the latest run first. */
async function productionRuns(ctx: Pick<AppContext, "db" | "crypto">, interviewId: string, currentFingerprint: string): Promise<TestAttemptView[][]> {
  const rows = await ctx.db
    .select()
    .from(testExtractionAttempts)
    .where(and(eq(testExtractionAttempts.interviewId, interviewId), isNull(testExtractionAttempts.experimentId)))
    .orderBy(asc(testExtractionAttempts.createdAt), asc(testExtractionAttempts.attempt));
  return runsNewestFirst(rows.map((row) => attemptView(ctx, row, { source: "app", currentFingerprint })));
}

/** Attempts grouped by run, each in attempt order, the run with the latest attempt first. */
export function runsNewestFirst(attempts: readonly TestAttemptView[]): TestAttemptView[][] {
  const runs = new Map<string, TestAttemptView[]>();
  for (const attempt of attempts) runs.set(attempt.runId, [...(runs.get(attempt.runId) ?? []), attempt]);
  const latest = (run: readonly TestAttemptView[]) => Math.max(...run.map((attempt) => new Date(attempt.at).getTime()));
  return [...runs.values()]
    .map((run) => [...run].sort((a, b) => a.attempt - b.attempt))
    .map((run, order) => ({ run, order }))
    .sort((a, b) => latest(b.run) - latest(a.run) || b.order - a.order)
    .map(({ run }) => run);
}

export function lastUsable(run: readonly TestAttemptView[]): TestAttemptView | null {
  return [...run].reverse().find((attempt) => attempt.outcome === "usable") ?? null;
}

/**
 * The themes the app stored from the chat, paraphrases decrypted, in the order the AI wrote them when
 * the attempt that produced them is still recorded.
 */
async function storedItemsOf(ctx: Pick<AppContext, "db" | "crypto">, interviewId: string, usable: TestAttemptView | null): Promise<TestStoredItem[]> {
  const rows = await ctx.db
    .select()
    .from(themeItems)
    .where(and(eq(themeItems.interviewId, interviewId), eq(themeItems.source, "interview")))
    .orderBy(asc(themeItems.createdAt), asc(themeItems.id));
  const items = rows.map((row) => storedItemView(ctx, row));
  const written = new Map((usable?.kept ?? []).map((item, position) => [`${item.code}|${item.polarity}`, position]));
  const place = (item: TestStoredItem) => written.get(`${item.code}|${item.polarity}`) ?? Number.MAX_SAFE_INTEGER;
  return items.map((item, order) => ({ item, order })).sort((a, b) => place(a.item) - place(b.item) || a.order - b.order).map(({ item }) => item);
}

async function gradeRowOf(ctx: Pick<AppContext, "db">, interviewId: string) {
  const [row] = await ctx.db.select().from(testGrades).where(eq(testGrades.interviewId, interviewId));
  return row ?? null;
}

/**
 * Why a skipped chat has no themes. The production rule (skipReasonFor) can't tell the extraction
 * model's own flag from the interviewer's, since both set the interview's safety flag: the recorded
 * attempts can, and without them, a chat the interviewer flagged ends on a flag.
 */
export function skipReasonOf(
  interview: InterviewRow,
  response: Pick<ResponseRow, "isShadow" | "excludedReason">,
  latestRun: readonly TestAttemptView[],
): TestSkipReason | null {
  const reason = skipReasonFor({ interview, isShadow: response.isShadow, excludedReason: response.excludedReason });
  if (reason !== "safety_flagged") return reason;
  const flaggedByExtraction =
    latestRun.length > 0
      ? latestRun.some((attempt) => attempt.outcome === "usable" && attempt.safetyFlag === true)
      : !FLAG_ENDINGS.has(interview.endReason ?? "");
  return flaggedByExtraction ? "extraction_flagged" : "safety_flagged";
}

const FLAG_ENDINGS = new Set(["safety", "self_harm", "minor"]);

/**
 * What a queued extraction is waiting for: its job's next run, and why when the last attempt says so
 * (the hour's calls ran out, or the provider refused the setup). A job that is due waits only for the
 * next background run, whatever held it back before.
 */
async function waitingOf(
  ctx: Pick<AppContext, "db" | "clock">,
  interviewId: string,
  latestRun: readonly TestAttemptView[],
): Promise<NonNullable<TestAnswerDetail["extraction"]>["waiting"]> {
  const [job] = await ctx.db.select({ status: jobs.status, runAt: jobs.runAt }).from(jobs).where(eq(jobs.dedupeKey, `extract:${interviewId}`));
  if (!job || job.status !== "queued") return null;
  const until = job.runAt.toISOString();
  if (job.runAt.getTime() <= ctx.clock.now().getTime()) return { until, because: "next_run", configProblem: null };
  const last = latestRun.at(-1);
  if (last?.outcome === "llm_over_budget") return { until, because: "over_budget", configProblem: null };
  if (last?.outcome === "llm_config_error") return { until, because: "config_error", configProblem: last.configProblem };
  return { until, because: "next_run", configProblem: null };
}

/**
 * The chat's re-runs with their attempts, each compared with the original (the themes the app stored)
 * and with the founder's grading, from its latest run's usable reply.
 */
async function experimentViewsOf(
  ctx: Pick<AppContext, "db" | "crypto">,
  interviewId: string,
  compare: { currentFingerprint: string; original: Extracted | null; graded: Extracted | null },
): Promise<TestExperimentView[]> {
  const rows = await experimentRowsOf(ctx, interviewId);
  if (rows.length === 0) return [];
  const attemptRows = await ctx.db
    .select()
    .from(testExtractionAttempts)
    .where(
      inArray(
        testExtractionAttempts.experimentId,
        rows.map((row) => row.id),
      ),
    )
    .orderBy(asc(testExtractionAttempts.createdAt), asc(testExtractionAttempts.attempt));
  const byExperiment = new Map<string, TestAttemptView[]>();
  for (const row of attemptRows) {
    const view = attemptView(ctx, row, { source: "experiment", currentFingerprint: compare.currentFingerprint });
    byExperiment.set(row.experimentId!, [...(byExperiment.get(row.experimentId!) ?? []), view]);
  }
  return rows.map((row) => {
    const runs = runsNewestFirst(byExperiment.get(row.id) ?? []);
    const latest = runs[0] ?? [];
    const usable = lastUsable(latest);
    const actual = usable ? extractedOf(usable) : null;
    const attempts = runs.flat();
    return {
      ...experimentStatusOf(row),
      attempts,
      vsOriginal: compare.original && actual ? scoreExtraction(compare.original, actual) : null,
      vsGrade: compare.graded && actual ? scoreExtraction(compare.graded, actual) : null,
      cost: sumCosts(attempts.map((attempt) => attempt.cost)),
      latencyMs: latest.length > 0 ? latest.reduce((sum, attempt) => sum + attempt.latencyMs, 0) : null,
    };
  });
}

function extractedOf(attempt: TestAttemptView): Extracted {
  return extractedFromKept({ safetyFlag: attempt.safetyFlag === true, kept: attempt.kept ?? [] });
}

function asExpectedTheme(item: Pick<TestStoredItem, "code" | "polarity" | "kind" | "stage">) {
  return { code: item.code, polarity: item.polarity, kind: item.kind, stage: item.stage };
}

function canSaveCaseOf(interview: Pick<InterviewRow, "endedAt" | "transcriptEnc"> | null): TestCanSaveCase {
  if (!interview) return { ok: false, reason: "no_chat" };
  if (interview.endedAt === null) return { ok: false, reason: "chat_open" };
  if (interview.transcriptEnc === null) return { ok: false, reason: "transcript_gone" };
  return { ok: true, reason: null };
}

/** The catalog's models: re-runs take nothing else. */
function catalogModels(ctx: Pick<AppContext, "config">) {
  return testModelOptions(ctx.config).filter((option) => modelSpec(option.id) !== undefined);
}

/** The server's own limits the page's copy quotes. */
function limitsOf(ctx: Pick<AppContext, "config">): TestExtractionLimits {
  return {
    minConfidence: EXTRACTION_MIN_CONFIDENCE,
    maxItems: EXTRACTION_MAX_ITEMS,
    attemptTimeoutSeconds: Math.round(EXTRACTION_TIMEOUT_MS / 1000),
    interviewTimeoutSeconds: Math.round(ctx.config.llm.interviewTimeoutMs / 1000),
  };
}

// ---------------------------------------------------------------------------
// Column values back to the vocabulary (the columns are checked against these lists)
// ---------------------------------------------------------------------------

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

function excludedReasonOf(reason: string | null): TestAnswerRow["excludedReason"] {
  return reason === "safety" || reason === "self_harm" || reason === "minor" ? reason : null;
}

function extractionStatusOf(status: string): NonNullable<TestAnswerDetail["extraction"]>["status"] {
  return status === "queued" || status === "done" || status === "failed" || status === "skipped" ? status : "pending";
}

function extractionStateOf(status: string): TestAnswerRow["extraction"] {
  if (status === "done" || status === "failed" || status === "skipped") return status;
  return "waiting";
}
