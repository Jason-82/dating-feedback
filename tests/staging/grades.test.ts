import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import type { TestGradeBody } from "@/lib/contracts";
import { interviews, staffAccessLog, staffUsers, testGrades, themeItems } from "@/server/db/schema";
import { startInterview, submitAnswer } from "@/server/interview/service";
import { openGradeNotes } from "@/server/staging/ai/codecs";
import { saveGrade } from "@/server/staging/ai/grades";
import { TEST_TOOLS_ACCESS } from "@/server/staging/ai/guard";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { makeStaff } from "../helpers/fixtures";
import { answerChat, answerQuickOnly, extractionReply, makeChatLink, scriptedInterviewer } from "./ai-support";

/**
 * Grading one chat (src/server/staging/ai/grades.ts, final design 5.4): saved whole in one
 * transaction under an id that never changes, every part checked against the chat with a fixed
 * message, the notes sealed under the grade's id and refused once the chat's transcript is gone.
 * Grading never touches what production stored. Test environment only.
 */

const NOTES = "Felt the work theme was right; the AI missed the pace bit. Note-sentinel-91";

const GRADE: TestGradeBody = {
  marks: [],
  missed: [],
  expectedSafetyFlag: null,
  verdict: null,
  interviewerRating: null,
  badQuestions: [],
  notes: null,
};

describe("grading a chat", () => {
  let s: StagingTestContext;
  let staff: Awaited<ReturnType<typeof makeStaff>>;
  beforeAll(async () => {
    s = await createStagingTestContext();
  });
  beforeEach(async () => {
    await s.reset();
    staff = await makeStaff(s.ctx);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await s.close();
  });

  async function chatWithThemes() {
    const chat = await answerChat(s, {
      extraction: extractionReply({ themes: [{ code: "conversation.work_talk", polarity: "negative" }, { code: "positive.fun", polarity: "positive" }] }),
    });
    const items = await s.ctx.db.select().from(themeItems).where(eq(themeItems.interviewId, chat.interviewId));
    return { chat, work: items.find((item) => item.code === "conversation.work_talk")!, fun: items.find((item) => item.code === "positive.fun")! };
  }

  async function gradeRows() {
    return s.ctx.db.select().from(testGrades);
  }

  it("saves every part, under one id that stays the same, with the notes sealed under it", async () => {
    const { chat, work, fun } = await chatWithThemes();
    const storedBefore = await s.ctx.db.select().from(themeItems).where(eq(themeItems.interviewId, chat.interviewId));
    const interviewBefore = await s.ctx.db.select().from(interviews).where(eq(interviews.id, chat.interviewId));
    const body: TestGradeBody = {
      marks: [
        { themeItemId: work.id, mark: "correct", shouldBe: null },
        // Partly, without saying what it should have been, is allowed.
        { themeItemId: fun.id, mark: "partly", shouldBe: null },
      ],
      missed: [{ code: "pace.too_fast", polarity: "negative", kind: null, stage: "during" }],
      expectedSafetyFlag: false,
      verdict: "needs_work",
      interviewerRating: "okay",
      badQuestions: [5, 3, 3],
      notes: NOTES,
    };
    const view = await saveGrade(s.ctx, staff, chat.responseId, body);
    expect(view).toMatchObject({
      verdict: "needs_work",
      interviewerRating: "okay",
      marks: body.marks,
      missed: body.missed,
      expectedSafetyFlag: false,
      badQuestions: [3, 5],
      notes: NOTES,
      notesDeleted: false,
      savedTestCaseId: null,
    });

    const [row] = await gradeRows();
    expect(row).toMatchObject({ interviewId: chat.interviewId, gradedByStaffId: staff.id });
    expect(row!.notesEnc).not.toContain("sentinel");
    expect(openGradeNotes(s.ctx.crypto, row!.id, row!.notesEnc)).toBe(NOTES);

    s.clock.advance(60_000);
    const again = await saveGrade(s.ctx, staff, chat.responseId, { ...body, verdict: "good", notes: "Better now." });
    const rows = await gradeRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(row!.id);
    expect(rows[0]!.createdAt).toEqual(row!.createdAt);
    expect(rows[0]!.updatedAt.getTime()).toBeGreaterThan(row!.updatedAt.getTime());
    expect(openGradeNotes(s.ctx.crypto, row!.id, rows[0]!.notesEnc)).toBe("Better now.");
    expect(again).toMatchObject({ verdict: "good", notes: "Better now." });

    // Empty notes are none.
    await saveGrade(s.ctx, staff, chat.responseId, { ...body, notes: "" });
    expect((await gradeRows())[0]!.notesEnc).toBeNull();

    // What production stored is untouched.
    expect(await s.ctx.db.select().from(themeItems).where(eq(themeItems.interviewId, chat.interviewId))).toEqual(storedBefore);
    expect(await s.ctx.db.select().from(interviews).where(eq(interviews.id, chat.interviewId))).toEqual(interviewBefore);
    expect(s.logger.entries.filter((entry) => entry.event === "answer_graded").map((entry) => entry.fields)).toEqual([
      { interview_id: chat.interviewId },
      { interview_id: chat.interviewId },
      { interview_id: chat.interviewId },
    ]);
  });

  it("keeps a correction only where it says something: not on a correct mark, and not when empty", async () => {
    const { chat, work, fun } = await chatWithThemes();
    const view = await saveGrade(s.ctx, staff, chat.responseId, {
      ...GRADE,
      marks: [
        { themeItemId: work.id, mark: "correct", shouldBe: { code: "conversation.phone" } },
        { themeItemId: fun.id, mark: "wrong", shouldBe: {} },
      ],
    });
    expect(view.marks).toEqual([
      { themeItemId: work.id, mark: "correct", shouldBe: null },
      { themeItemId: fun.id, mark: "wrong", shouldBe: null },
    ]);
    const corrected = await saveGrade(s.ctx, staff, chat.responseId, {
      ...GRADE,
      marks: [{ themeItemId: work.id, mark: "wrong", shouldBe: { code: "conversation.talked_a_lot", stage: "during" } }],
    });
    expect(corrected.marks).toEqual([{ themeItemId: work.id, mark: "wrong", shouldBe: { code: "conversation.talked_a_lot", stage: "during" } }]);
  });

  it("checks every part against the chat, with a fixed message that never repeats what was sent", async () => {
    const { chat, work, fun } = await chatWithThemes();
    const quick = await answerQuickOnly(s);
    const [quickItem] = await s.ctx.db.select().from(themeItems).where(and(eq(themeItems.responseId, quick.responseId), eq(themeItems.source, "quick")));
    const refused: [TestGradeBody, string][] = [
      [{ ...GRADE, marks: [{ themeItemId: randomUUID(), mark: "correct", shouldBe: null }] }, "Mark only this chat's themes."],
      [{ ...GRADE, marks: [{ themeItemId: quickItem!.id, mark: "correct", shouldBe: null }] }, "Mark only this chat's themes."],
      [
        {
          ...GRADE,
          marks: [
            { themeItemId: work.id, mark: "correct", shouldBe: null },
            { themeItemId: work.id, mark: "wrong", shouldBe: null },
          ],
        },
        "Mark each theme once.",
      ],
      [{ ...GRADE, marks: [{ themeItemId: work.id, mark: "wrong", shouldBe: { code: "made.up_code" } }] }, "Pick themes from the list."],
      // Work talk has no "worked" line.
      [{ ...GRADE, marks: [{ themeItemId: work.id, mark: "partly", shouldBe: { polarity: "positive", code: "conversation.work_talk" } }] }, "Pick themes from the list."],
      // A correction to fun's side keeps fun's code unless it names another.
      [{ ...GRADE, marks: [{ themeItemId: fun.id, mark: "wrong", shouldBe: { code: "conversation.phone" } }] }, "Pick themes from the list."],
      [{ ...GRADE, missed: [{ code: "other.made_up_label_here", polarity: "negative", kind: null, stage: null }] }, "Pick themes from the list."],
      [{ ...GRADE, missed: [{ code: "positive.fun", polarity: "negative", kind: null, stage: null }] }, "Pick themes from the list."],
      // Entry 2 is the responder's answer, 0 the opening, 99 nothing.
      [{ ...GRADE, badQuestions: [2] }, "Mark only the interviewer's questions."],
      [{ ...GRADE, badQuestions: [0] }, "Mark only the interviewer's questions."],
      [{ ...GRADE, badQuestions: [99] }, "Mark only the interviewer's questions."],
    ];
    for (const [body, message] of refused) {
      await expect(saveGrade(s.ctx, staff, chat.responseId, body), message).rejects.toMatchObject({ code: "bad_request", message });
    }
    // A body a route didn't check is checked here too, naming fields only.
    await expect(saveGrade(s.ctx, staff, chat.responseId, { ...GRADE, verdict: "great" } as unknown as TestGradeBody)).rejects.toMatchObject({
      code: "bad_request",
      message: "Invalid request: verdict.",
    });
    expect(await gradeRows()).toEqual([]);
  });

  it("takes a correction to the other side only where the theme has a line there, or is the AI's own label", async () => {
    const chat = await answerChat(s, {
      extraction: extractionReply({
        themes: [
          { code: "conversation.work_talk", polarity: "negative" },
          { code: "conversation.listening", polarity: "negative" },
          { code: "other.talked_about_their_ex", polarity: "negative", kind: "fit" },
        ],
      }),
    });
    const items = await s.ctx.db.select().from(themeItems).where(eq(themeItems.interviewId, chat.interviewId));
    const idOf = (code: string) => items.find((item) => item.code === code)!.id;
    expect(items.map((item) => item.code).sort()).toEqual(["conversation.listening", "conversation.work_talk", "other.talked_about_their_ex"]);

    // Work talk has no "worked" line, so a test case could never find it on that side.
    await expect(
      saveGrade(s.ctx, staff, chat.responseId, { ...GRADE, marks: [{ themeItemId: idOf("conversation.work_talk"), mark: "partly", shouldBe: { polarity: "positive" } }] }),
    ).rejects.toMatchObject({ code: "bad_request", message: "Pick themes from the list." });
    expect(await gradeRows()).toEqual([]);

    const view = await saveGrade(s.ctx, staff, chat.responseId, {
      ...GRADE,
      marks: [
        { themeItemId: idOf("conversation.listening"), mark: "partly", shouldBe: { polarity: "positive" } },
        { themeItemId: idOf("other.talked_about_their_ex"), mark: "wrong", shouldBe: { polarity: "positive" } },
        { themeItemId: idOf("conversation.work_talk"), mark: "partly", shouldBe: { stage: "goodbye" } },
      ],
    });
    expect(view.marks.map((mark) => mark.shouldBe)).toEqual([{ polarity: "positive" }, { polarity: "positive" }, { stage: "goodbye" }]);
  });

  it("grades only an ended chat", async () => {
    const quick = await answerQuickOnly(s);
    await expect(saveGrade(s.ctx, staff, quick.responseId, GRADE)).rejects.toMatchObject({ code: "conflict", message: "This answer has no chat to grade." });

    const link = await makeChatLink(s);
    s.llm.setHandler("interview_turn", scriptedInterviewer);
    await startInterview(s.ctx, link.participants);
    await submitAnswer(s.ctx, link.participants, "Still going.");
    const [open] = await s.ctx.db.select().from(interviews).where(eq(interviews.requestId, link.requestId));
    await expect(saveGrade(s.ctx, staff, open!.responseId, GRADE)).rejects.toMatchObject({ code: "conflict", message: "Grade a chat once it has ended." });

    await expect(saveGrade(s.ctx, staff, randomUUID(), GRADE)).rejects.toMatchObject({ code: "not_found" });
    await expect(saveGrade(s.ctx, staff, "not-an-id", GRADE)).rejects.toMatchObject({ code: "not_found" });
    expect(await gradeRows()).toEqual([]);
  });

  it("once the transcript is gone, keeps the marks but takes no notes and no new bad questions", async () => {
    const { chat, work } = await chatWithThemes();
    await saveGrade(s.ctx, staff, chat.responseId, { ...GRADE, badQuestions: [3, 5], notes: NOTES });
    await s.ctx.db.update(interviews).set({ transcriptEnc: null, transcriptDeletedAt: s.ctx.clock.now() }).where(eq(interviews.id, chat.interviewId));

    await expect(saveGrade(s.ctx, staff, chat.responseId, { ...GRADE, notes: "More notes" })).rejects.toMatchObject({
      code: "bad_request",
      message: "This chat was deleted, so notes can't be saved for it.",
    });
    await expect(saveGrade(s.ctx, staff, chat.responseId, { ...GRADE, badQuestions: [3, 7] })).rejects.toMatchObject({
      code: "bad_request",
      message: "This chat was deleted, so its questions can't be marked.",
    });
    const view = await saveGrade(s.ctx, staff, chat.responseId, { ...GRADE, verdict: "good", marks: [{ themeItemId: work.id, mark: "correct", shouldBe: null }], badQuestions: [3] });
    expect(view).toMatchObject({ verdict: "good", badQuestions: [3], notes: null, notesDeleted: true });
    expect((await gradeRows())[0]!.notesEnc).toBeNull();
  });

  it("reads the chat only to check a question newly marked as bad, and writes its access-log row first", async () => {
    const { chat } = await chatWithThemes();
    const decryptJson = vi.spyOn(s.ctx.crypto, "decryptJson");
    const transcriptReads = () => decryptJson.mock.calls.filter(([, aad]) => aad.table === "interviews" && aad.column === "transcript").length;
    const accessLog = () => s.ctx.db.select().from(staffAccessLog);

    // A save that marks no new question reads nothing of the chat, so it logs nothing.
    await saveGrade(s.ctx, staff, chat.responseId, { ...GRADE, verdict: "good", notes: NOTES });
    expect(transcriptReads()).toBe(0);
    expect(await accessLog()).toEqual([]);

    // Marking one reads the transcript once (its entries' roles and kinds), after a row naming the chat.
    await saveGrade(s.ctx, staff, chat.responseId, { ...GRADE, badQuestions: [3] });
    expect(transcriptReads()).toBe(1);
    expect(await accessLog()).toEqual([
      expect.objectContaining({ staffId: staff.id, objectType: "interview_transcript", objectId: chat.interviewId, reason: TEST_TOOLS_ACCESS.grade }),
    ]);

    // Keeping the mark while the rest changes, or taking it away, reads nothing more.
    await saveGrade(s.ctx, staff, chat.responseId, { ...GRADE, badQuestions: [3], verdict: "needs_work" });
    await saveGrade(s.ctx, staff, chat.responseId, { ...GRADE, badQuestions: [] });
    expect(transcriptReads()).toBe(1);
    expect(await accessLog()).toHaveLength(1);

    // If the row can't be written, the transcript isn't read and nothing is saved.
    await s.ctx.db.execute(sql.raw("alter table staff_access_log add constraint grades_test_no_rows check (false) not valid"));
    try {
      await expect(saveGrade(s.ctx, staff, chat.responseId, { ...GRADE, badQuestions: [5], verdict: "wrong" })).rejects.toThrow();
    } finally {
      await s.ctx.db.execute(sql.raw("alter table staff_access_log drop constraint grades_test_no_rows"));
    }
    expect(transcriptReads()).toBe(1);
    expect((await gradeRows())[0]).toMatchObject({ badQuestions: [], verdict: null });
  });

  it("keeps one grade when two saves race to create it", async () => {
    const { chat } = await chatWithThemes();
    await Promise.all([
      saveGrade(s.ctx, staff, chat.responseId, { ...GRADE, verdict: "good", notes: "one" }),
      saveGrade(s.ctx, staff, chat.responseId, { ...GRADE, verdict: "wrong", notes: "two" }),
    ]);
    const rows = await gradeRows();
    expect(rows).toHaveLength(1);
    expect(["one", "two"]).toContain(openGradeNotes(s.ctx.crypto, rows[0]!.id, rows[0]!.notesEnc));
  });

  it("is refused for a disabled staff account", async () => {
    const { chat } = await chatWithThemes();
    await s.ctx.db.update(staffUsers).set({ disabledAt: s.ctx.clock.now() }).where(eq(staffUsers.id, staff.id));
    await expect(saveGrade(s.ctx, { id: staff.id, disabledAt: s.ctx.clock.now() }, chat.responseId, GRADE)).rejects.toMatchObject({ code: "forbidden" });
    expect(await gradeRows()).toEqual([]);
  });
});

describe("grading outside the test environment", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  afterAll(async () => {
    await t.close();
  });

  it("is not found, and writes nothing", async () => {
    const staff = await makeStaff(t.ctx);
    const chat = await answerChat(t);
    await expect(saveGrade(t.ctx, staff, chat.responseId, { ...GRADE, verdict: "good" })).rejects.toMatchObject({ code: "not_found" });
    expect(await t.ctx.db.select().from(testGrades)).toEqual([]);
  });
});
