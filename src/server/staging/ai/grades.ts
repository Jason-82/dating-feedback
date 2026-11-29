import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { z } from "zod";
import { TestExpectedTheme, TestGradeBody, TestGradeMark, type TestGradeView } from "@/lib/contracts";
import { ANSWER_VERDICTS, INTERVIEWER_RATINGS, type AnswerVerdict, type InterviewerRating, type Polarity } from "@/lib/domain";
import { displayLine, isTaxonomyCode } from "@/lib/taxonomy";
import type { AppContext } from "../../context";
import { interviews, responses, testGrades, themeItems } from "../../db/schema";
import { AppError, conflict, notFound } from "../../errors";
import { decryptTranscript, type TranscriptEntry } from "../../interview/transcript";
import { parseBody, requireUuid, type StaffActor } from "../../moderation/access-log";
import { openGradeNotes, readableOrNull, sealGradeNotes } from "./codecs";
import { assertTestToolsCaller, logTestToolsRead } from "./guard";

/**
 * The founder's grading of one chat (final design 5.4, decision 4): a mark per stored theme, what it
 * missed, the safety flag it should have raised, a verdict, how the interviewer came across, bad
 * questions and notes. Saved whole on every change (the page autosaves), in one transaction, under a
 * row id that never changes, so the notes' ciphertext (test_grades:notes:<id>) stays bound to it.
 *
 * Codes and marks stay with the interview; the notes go with its transcript (the recorder nulls them
 * on the first tick after the transcript is gone), and once it is gone none can be saved. Grading
 * never touches what production stored for the chat.
 */

export type GradeRow = typeof testGrades.$inferSelect;

const ONE_OF_THE_LIST = "Pick themes from the list.";

export async function saveGrade(ctx: AppContext, staff: StaffActor, responseId: string, body: TestGradeBody): Promise<TestGradeView> {
  assertTestToolsCaller(ctx, staff);
  const id = requireUuid(responseId);
  const grade = parseBody(TestGradeBody, body);
  const badQuestions = await checkedBadQuestions(ctx, staff, await gradableChat(ctx, id), grade.badQuestions);
  const saved = await inTransaction(ctx, async (tx) => {
    const chat = await gradableChat(tx, id);
    const items = await storedThemes(tx, chat.interviewId);
    const marks = checkedMarks(grade.marks, items);
    const missed = checkedMissed(grade.missed);
    const existing = await lockedGrade(tx, chat.interviewId);
    const transcriptPresent = chat.transcriptEnc !== null;
    const notes = grade.notes === null || grade.notes === "" ? null : grade.notes;
    if (notes !== null && !transcriptPresent) throw new AppError("bad_request", "This chat was deleted, so notes can't be saved for it.");
    const fields = {
      verdict: grade.verdict,
      interviewerRating: grade.interviewerRating,
      marks,
      missed,
      expectedSafetyFlag: grade.expectedSafetyFlag,
      badQuestions,
      gradedByStaffId: staff.id,
    };
    const row = await writeGrade(tx, chat.interviewId, existing, fields, notes);
    return { row, interviewId: chat.interviewId, transcriptPresent };
  });
  ctx.logger.info("answer_graded", { interview_id: saved.interviewId });
  return gradeViewOf(ctx, saved.row, { transcriptPresent: saved.transcriptPresent });
}

/**
 * A grade as the page shows it. The notes only while the chat's transcript exists (they go with it);
 * with `themeItemIds`, marks on themes no longer stored are left out, so the page never sends them back.
 */
export function gradeViewOf(
  ctx: Pick<AppContext, "crypto">,
  row: GradeRow,
  options: { transcriptPresent: boolean; themeItemIds?: ReadonlySet<string> },
): TestGradeView {
  const marks = marksOf(row.marks);
  return {
    verdict: oneOf(row.verdict, ANSWER_VERDICTS) as AnswerVerdict | null,
    interviewerRating: oneOf(row.interviewerRating, INTERVIEWER_RATINGS) as InterviewerRating | null,
    marks: options.themeItemIds ? marks.filter((mark) => options.themeItemIds!.has(mark.themeItemId)) : marks,
    missed: missedOf(row.missed),
    expectedSafetyFlag: row.expectedSafetyFlag,
    badQuestions: badQuestionsOf(row.badQuestions),
    notes: options.transcriptPresent ? readableOrNull(openGradeNotes(ctx.crypto, row.id, row.notesEnc)) : null,
    notesDeleted: !options.transcriptPresent,
    updatedAt: row.updatedAt.toISOString(),
    savedTestCaseId: row.savedTestCaseId,
  };
}

/** Whether the grade says anything about what the AI pulled out (not only about the interviewer). */
export function gradesTheExtraction(grade: Pick<TestGradeView, "verdict" | "marks" | "missed" | "expectedSafetyFlag">): boolean {
  return grade.verdict !== null || grade.marks.length > 0 || grade.missed.length > 0 || grade.expectedSafetyFlag !== null;
}

// ---------------------------------------------------------------------------
// Checks: each failure is a fixed message that never echoes what was sent
// ---------------------------------------------------------------------------

interface GradableChat {
  interviewId: string;
  transcriptEnc: string | null;
}

/** The response's chat, which must have ended. */
async function gradableChat(tx: AppContext, responseId: string): Promise<GradableChat> {
  const [row] = await tx.db
    .select({ interviewId: interviews.id, endedAt: interviews.endedAt, transcriptEnc: interviews.transcriptEnc })
    .from(responses)
    .leftJoin(interviews, eq(interviews.responseId, responses.id))
    .where(eq(responses.id, responseId));
  if (!row) throw notFound();
  if (row.interviewId === null) throw conflict("This answer has no chat to grade.");
  if (row.endedAt === null) throw conflict("Grade a chat once it has ended.");
  return { interviewId: row.interviewId, transcriptEnc: row.transcriptEnc };
}

interface StoredTheme {
  code: string;
  polarity: Polarity;
}

/** The themes the app stored from the chat (not its quick taps), by id. */
async function storedThemes(tx: AppContext, interviewId: string): Promise<Map<string, StoredTheme>> {
  const rows = await tx.db
    .select({ id: themeItems.id, code: themeItems.code, polarity: themeItems.polarity })
    .from(themeItems)
    .where(and(eq(themeItems.interviewId, interviewId), eq(themeItems.source, "interview")));
  return new Map(rows.map((row) => [row.id, { code: row.code, polarity: row.polarity as Polarity }]));
}

/**
 * One mark per stored theme of this chat. A correction must leave a theme from the list with a line
 * on its side; a "correct" mark, or a correction that changes nothing, keeps none.
 */
function checkedMarks(marks: readonly TestGradeMark[], items: ReadonlyMap<string, StoredTheme>): TestGradeMark[] {
  const seen = new Set<string>();
  return marks.map((mark) => {
    const themeItemId = mark.themeItemId.toLowerCase();
    const item = items.get(themeItemId);
    if (!item) throw new AppError("bad_request", "Mark only this chat's themes.");
    if (seen.has(themeItemId)) throw new AppError("bad_request", "Mark each theme once.");
    seen.add(themeItemId);
    const fix = mark.mark === "correct" ? null : correctionOf(mark.shouldBe);
    if (fix && !correctsToAListedTheme(fix, item)) throw new AppError("bad_request", ONE_OF_THE_LIST);
    return { themeItemId, mark: mark.mark, shouldBe: fix };
  });
}

/**
 * Whether a correction leaves a theme a test case can expect. A new code, or a new side for a
 * listed one, must have a line on that side, or the expected theme could never be found. The AI's
 * own other.* label stays its own words on either side (scoring only asks for "something outside
 * the list, same side").
 */
function correctsToAListedTheme(fix: NonNullable<TestGradeMark["shouldBe"]>, item: StoredTheme): boolean {
  if (fix.code === undefined && (fix.polarity === undefined || !isTaxonomyCode(item.code))) return true;
  return displayLine(fix.code ?? item.code, fix.polarity ?? item.polarity) !== null;
}

/** The fields a correction sets, or null when it sets none. */
function correctionOf(shouldBe: TestGradeMark["shouldBe"]): TestGradeMark["shouldBe"] {
  if (!shouldBe) return null;
  const fix = Object.fromEntries(Object.entries(shouldBe).filter(([, value]) => value !== undefined)) as NonNullable<TestGradeMark["shouldBe"]>;
  return Object.keys(fix).length === 0 ? null : fix;
}

/** Themes it missed: from the list, each with a line on its side, one per code and side. */
function checkedMissed(missed: readonly TestExpectedTheme[]): TestExpectedTheme[] {
  const seen = new Set<string>();
  const kept: TestExpectedTheme[] = [];
  for (const theme of missed) {
    if (displayLine(theme.code, theme.polarity) === null) throw new AppError("bad_request", ONE_OF_THE_LIST);
    const key = `${theme.code}|${theme.polarity}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push({ code: theme.code, polarity: theme.polarity, kind: theme.kind, stage: theme.stage });
  }
  return kept;
}

/**
 * Bad questions are the interviewer's questions, by their place in the transcript. Only a question
 * newly marked is checked, so most saves decrypt nothing; when one is, the transcript is read for its
 * entries' roles and kinds only, nothing of it is returned, and (spec: Security) the access log gets
 * its row first, committed before the decrypt. A mark already saved was checked when it was added;
 * the chat has ended, so its transcript can't have changed since. Once the transcript is gone, marks
 * can only be taken away, since there is nothing left to check a new one against.
 */
async function checkedBadQuestions(ctx: AppContext, staff: StaffActor, chat: GradableChat, indexes: readonly number[]): Promise<number[]> {
  const wanted = [...new Set(indexes)].sort((a, b) => a - b);
  const saved = new Set(await savedBadQuestions(ctx, chat.interviewId));
  const added = wanted.filter((index) => !saved.has(index));
  if (added.length === 0) return wanted;
  if (chat.transcriptEnc === null) throw new AppError("bad_request", "This chat was deleted, so its questions can't be marked.");
  await logTestToolsRead(ctx, staff, "grade", chat.interviewId);
  const entries = readableEntries(ctx, chat);
  if (entries === null) throw new AppError("bad_request", "This chat can't be read, so its questions can't be marked.");
  for (const index of added) {
    const entry = entries[index];
    if (!entry || entry.role !== "interviewer" || entry.kind !== "question") throw new AppError("bad_request", "Mark only the interviewer's questions.");
  }
  return wanted;
}

/** The questions the chat's saved grade marks as bad, if it has one. */
async function savedBadQuestions(ctx: Pick<AppContext, "db">, interviewId: string): Promise<number[]> {
  const [row] = await ctx.db.select({ badQuestions: testGrades.badQuestions }).from(testGrades).where(eq(testGrades.interviewId, interviewId));
  return row ? badQuestionsOf(row.badQuestions) : [];
}

function readableEntries(ctx: Pick<AppContext, "crypto">, chat: GradableChat): readonly TranscriptEntry[] | null {
  try {
    return decryptTranscript(ctx.crypto, chat.interviewId, chat.transcriptEnc)?.entries ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

type GradeFields = Pick<
  typeof testGrades.$inferInsert,
  "verdict" | "interviewerRating" | "marks" | "missed" | "expectedSafetyFlag" | "badQuestions" | "gradedByStaffId"
>;

async function lockedGrade(tx: AppContext, interviewId: string): Promise<GradeRow | null> {
  const [row] = await tx.db.select().from(testGrades).where(eq(testGrades.interviewId, interviewId)).for("update");
  return row ?? null;
}

/**
 * Updates the chat's grade, or creates it. A save that raced this one to create it wins the insert;
 * this one then writes over that row under its id, so the notes are always sealed under the row's own id.
 */
async function writeGrade(tx: AppContext, interviewId: string, existing: GradeRow | null, fields: GradeFields, notes: string | null): Promise<GradeRow> {
  const now = tx.clock.now();
  const notesUnder = (id: string) => (notes === null ? null : sealGradeNotes(tx.crypto, id, notes));
  if (!existing) {
    const id = randomUUID();
    const [inserted] = await tx.db
      .insert(testGrades)
      .values({ id, interviewId, ...fields, notesEnc: notesUnder(id), createdAt: now, updatedAt: now })
      .onConflictDoNothing({ target: testGrades.interviewId })
      .returning();
    if (inserted) return inserted;
    existing = await lockedGrade(tx, interviewId);
    if (!existing) throw new Error("grade row missing after a conflicting insert");
  }
  const [updated] = await tx.db
    .update(testGrades)
    .set({ ...fields, notesEnc: notesUnder(existing.id), updatedAt: now })
    .where(eq(testGrades.id, existing.id))
    .returning();
  return updated!;
}

// ---------------------------------------------------------------------------
// Reading the jsonb columns back: anything not in its shape is left out
// ---------------------------------------------------------------------------

export function marksOf(value: unknown): TestGradeMark[] {
  return Array.isArray(value) ? value.flatMap((element) => parsed(TestGradeMark, element)) : [];
}

export function missedOf(value: unknown): TestExpectedTheme[] {
  return Array.isArray(value) ? value.flatMap((element) => parsed(TestExpectedTheme, element)) : [];
}

export function badQuestionsOf(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((index): index is number => Number.isInteger(index) && index >= 0) : [];
}

function parsed<T>(schema: z.ZodType<T>, value: unknown): T[] {
  const result = schema.safeParse(value);
  return result.success ? [result.data] : [];
}

function oneOf(value: string | null, list: readonly string[]): string | null {
  return value !== null && list.includes(value) ? value : null;
}

/** One transaction whose context's db is the transaction: everything inside uses it, never the outer handle. */
function inTransaction<T>(ctx: AppContext, work: (tx: AppContext) => Promise<T>): Promise<T> {
  return ctx.db.transaction((db) => work({ ...ctx, db }));
}
