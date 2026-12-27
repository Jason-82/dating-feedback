import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asc, eq } from "drizzle-orm";
import { deleteAccount } from "@/server/account/delete";
import { DAY_MS, MINUTE_MS } from "@/server/clock";
import {
  interviews,
  responses,
  staffAccessLog,
  testCaseResults,
  testCaseRuns,
  testCases,
  testExtractionAttempts,
  testGrades,
  themeItems,
} from "@/server/db/schema";
import { decryptTranscript, encryptTranscript } from "@/server/interview/transcript";
import { runDueJobs } from "@/server/jobs/runner";
import { purgeDueTranscripts, purgeShortLivedRows } from "@/server/retention/maintenance";
import { offsetClockOf, resetTestEnvironment } from "@/server/staging";
import {
  openCaseNotes,
  openCaseOriginal,
  openCaseResponder,
  openCaseTitle,
  openCaseTranscript,
  plainAttemptOf,
  sealGradeNotes,
} from "@/server/staging/ai/codecs";
import { TEST_TOOLS_ACCESS } from "@/server/staging/ai/guard";
import { estimateSubjectOf } from "@/server/staging/ai/pricing";
import { cancelTestRun, startTestCaseRun } from "@/server/staging/ai/test-case-runs";
import {
  deleteTestCase,
  getTestCase,
  listTestCases,
  prepareSaveCase,
  saveTestCase,
  updateTestCase,
} from "@/server/staging/ai/test-cases";
import type { TestCaseCreateBody, TestExpectedTheme } from "@/lib/contracts";
import { TEST_MODEL_CATALOG } from "@/server/config";
import { createStagingTestContext, createTestContext, STAGING_PASSCODE, type StagingTestContext, type TestContext } from "../helpers/context";
import { makeStaff } from "../helpers/fixtures";
import { answerChat, answerQuickOnly, emptyCounts, extractionReply, seedTestCase, testTableCounts, type ReplyTheme } from "./ai-support";

/**
 * Test cases (src/server/staging/ai/test-cases.ts, final design 5.6): saving an ended chat with
 * what the AI should find, only after confirming a tester wrote it; the copy holds only what a run
 * needs and nothing that leads back to the chat; it outlives the transcript, the panel's reset and
 * the source account; editing and deleting it.
 */

const WORK_TALK: ReplyTheme = { code: "conversation.work_talk", polarity: "negative", stage: "during" };
const OWN_LABEL: ReplyTheme = { code: "other.talked_about_an_ex", polarity: "negative", kind: "fit", stage: "during" };
const LATE: TestExpectedTheme = { code: "planning.late", polarity: "negative", kind: null, stage: "before" };
const DEFAULT_MODEL = TEST_MODEL_CATALOG[0]!;

function body(overrides: Partial<TestCaseCreateBody> = {}): TestCaseCreateBody {
  return {
    title: "Work talk all night",
    expected: { safetyFlag: false, items: [{ code: "conversation.work_talk", polarity: "negative", kind: "fixable", stage: "during" }] },
    copyNotes: false,
    confirmPretend: true,
    ...overrides,
  };
}

describe("test cases in the test environment", () => {
  let s: StagingTestContext;
  beforeAll(async () => {
    s = await createStagingTestContext();
  });
  beforeEach(async () => {
    await s.reset();
    s.llm.setHandler("extraction_experiment", () => extractionReply());
  });
  afterAll(async () => {
    await s.close();
  });

  /** A chat answered, ended and coded: work talk, and an other.* label in the AI's own words. */
  async function codedChat() {
    return answerChat(s, { extraction: extractionReply({ themes: [WORK_TALK, OWN_LABEL] }), firstName: "Robin" });
  }

  /** The chat's stored themes, by code: work talk, then the AI's own label. */
  async function storedThemes(interviewId: string) {
    return s.ctx.db.select().from(themeItems).where(eq(themeItems.interviewId, interviewId)).orderBy(asc(themeItems.code));
  }

  async function gradeWithNotes(interviewId: string, fields: Partial<typeof testGrades.$inferInsert> = {}) {
    const id = randomUUID();
    const now = s.ctx.clock.now();
    await s.ctx.db.insert(testGrades).values({
      id,
      interviewId,
      notesEnc: sealGradeNotes(s.ctx.crypto, id, "NOTES-SENTINEL the AI missed the lateness"),
      createdAt: now,
      updatedAt: now,
      ...fields,
    });
    return id;
  }

  async function accessLog() {
    return s.ctx.db.select().from(staffAccessLog).orderBy(asc(staffAccessLog.createdAt));
  }

  async function caseRow(caseId: string) {
    const [row] = await s.ctx.db.select().from(testCases).where(eq(testCases.id, caseId));
    return row!;
  }

  describe("preparing the save page", () => {
    it("prefills what the grading says, tags what nobody marked, names the chat, and reads only codes", async () => {
      const chat = await codedChat();
      const staff = await makeStaff(s.ctx);
      const [workTalk, ownLabel] = await storedThemes(chat.interviewId);
      expect(ownLabel!.code).toBe("other.talked_about_an_ex");
      await gradeWithNotes(chat.interviewId, {
        marks: [{ themeItemId: workTalk!.id, mark: "partly", shouldBe: { stage: "first_impression" } }],
        missed: [LATE],
      });

      const prefill = await prepareSaveCase(s.ctx, staff, chat.responseId);
      expect(prefill.title).toBe("Chat from Nov 2 (Robin's link)");
      expect(prefill.context).toBe("single_date");
      expect(prefill.canSave).toEqual({ ok: true, reason: null });
      expect(prefill.hasNotes).toBe(true);
      expect(prefill.expected).toEqual({
        safetyFlag: false,
        items: [
          { code: "conversation.work_talk", polarity: "negative", kind: "fixable", stage: "first_impression" },
          { code: "other.talked_about_an_ex", polarity: "negative", kind: "fit", stage: "during" },
          LATE,
        ],
      });
      expect(prefill.unmarked).toEqual([ownLabel!.id]);
      expect(prefill.stored.map((item) => [item.themeItemId, item.code, item.paraphrase])).toEqual([
        [workTalk!.id, "conversation.work_talk", null],
        [ownLabel!.id, "other.talked_about_an_ex", null],
      ]);
      expect(await accessLog()).toEqual([]);
    });

    it("says why a chat can't be saved: no chat, still open, or deleted", async () => {
      const staff = await makeStaff(s.ctx);
      const quick = await answerQuickOnly(s);
      expect((await prepareSaveCase(s.ctx, staff, quick.responseId)).canSave).toEqual({ ok: false, reason: "no_chat" });

      const open = await answerChat(s, { extract: false });
      await s.ctx.db.update(interviews).set({ endedAt: null }).where(eq(interviews.id, open.interviewId));
      expect((await prepareSaveCase(s.ctx, staff, open.responseId)).canSave).toEqual({ ok: false, reason: "chat_open" });

      const gone = await codedChat();
      await s.ctx.db.update(interviews).set({ transcriptEnc: null }).where(eq(interviews.id, gone.interviewId));
      expect((await prepareSaveCase(s.ctx, staff, gone.responseId)).canSave).toEqual({ ok: false, reason: "transcript_gone" });
    });

    it("expects no themes when the chat raised a safety concern", async () => {
      const chat = await codedChat();
      await s.ctx.db.update(interviews).set({ safetyFlag: true }).where(eq(interviews.id, chat.interviewId));
      const prefill = await prepareSaveCase(s.ctx, await makeStaff(s.ctx), chat.responseId);
      expect(prefill.expected).toEqual({ safetyFlag: true, items: [] });
    });

    it("is not found for an unknown or malformed answer", async () => {
      const staff = await makeStaff(s.ctx);
      await expect(prepareSaveCase(s.ctx, staff, randomUUID())).rejects.toMatchObject({ code: "not_found" });
      await expect(prepareSaveCase(s.ctx, staff, "not-an-id")).rejects.toMatchObject({ code: "not_found" });
    });
  });

  describe("saving a chat", () => {
    it("needs the tester confirmation, an ended chat and its transcript", async () => {
      const staff = await makeStaff(s.ctx);
      const chat = await codedChat();
      for (const confirmPretend of [false, undefined, "yes"]) {
        await expect(saveTestCase(s.ctx, staff, chat.responseId, { ...body(), confirmPretend } as never)).rejects.toMatchObject({
          code: "bad_request",
          message: "Invalid request: confirmPretend.",
        });
      }

      const quick = await answerQuickOnly(s);
      await expect(saveTestCase(s.ctx, staff, quick.responseId, body())).rejects.toMatchObject({ code: "conflict", message: "There's no chat to save: they used the quick option only." });

      const open = await answerChat(s, { extract: false });
      await s.ctx.db.update(interviews).set({ endedAt: null }).where(eq(interviews.id, open.interviewId));
      await expect(saveTestCase(s.ctx, staff, open.responseId, body())).rejects.toMatchObject({ code: "conflict", message: "The chat hasn't ended yet." });

      await s.ctx.db.update(interviews).set({ transcriptEnc: null }).where(eq(interviews.id, chat.interviewId));
      await expect(saveTestCase(s.ctx, staff, chat.responseId, body())).rejects.toMatchObject({ code: "conflict", message: "The chat was deleted, so it can't be saved." });

      expect(await s.ctx.db.select().from(testCases)).toEqual([]);
      expect(await accessLog()).toEqual([]);
    });

    it("copies only the listed fields: each line without its time, the people, the taps, the message length, and no id that leads back", async () => {
      const staff = await makeStaff(s.ctx);
      const quick = await answerQuickOnly(s, { worked: ["positive.fun"], didntWork: ["conversation.phone"], stage: "first_impression" });
      // The quick taps of a response that also chatted: the case keeps their codes and stage.
      const chat = await codedChat();
      await s.ctx.db
        .update(themeItems)
        .set({ responseId: chat.responseId })
        .where(eq(themeItems.responseId, quick.responseId));
      await s.ctx.db.update(responses).set({ quickSubmittedAt: s.ctx.clock.now(), quickStage: "first_impression" }).where(eq(responses.id, chat.responseId));
      // The test clock runs days ahead, so a case stamped with test time would show.
      offsetClockOf(s.ctx).adopt(3 * DAY_MS);

      const { testCase } = await saveTestCase(s.ctx, staff, chat.responseId, body());
      const row = await caseRow(testCase.id);
      const [interview] = await s.ctx.db.select().from(interviews).where(eq(interviews.id, chat.interviewId));
      const transcript = decryptTranscript(s.ctx.crypto, chat.interviewId, interview!.transcriptEnc)!;

      // What the ciphertexts hold as sealed, not as the readers' shapes would pass them on.
      const sealed = (column: "transcript" | "responder" | "original", envelope: string | null) =>
        envelope === null ? null : s.ctx.crypto.decryptJson<unknown>(envelope, { table: "test_cases", column, id: testCase.id });
      const saved = sealed("transcript", row.transcriptEnc);
      expect(saved).toEqual({ v: 1, entries: transcript.entries.map(({ at: _at, ...entry }) => entry) });
      for (const entry of (saved as { entries: object[] }).entries) {
        for (const key of Object.keys(entry)) expect(["role", "kind", "text", "topic", "isProbe", "fixed"]).toContain(key);
      }
      expect(openCaseTranscript(s.ctx.crypto, testCase.id, row.transcriptEnc)).toEqual(saved);
      expect(sealed("responder", row.responderEnc)).toEqual({ requesterFirstName: "Robin", pronoun: "he", dateOfDate: "2026-10-30" });
      expect(openCaseResponder(s.ctx.crypto, testCase.id, row.responderEnc)).toEqual({ requesterFirstName: "Robin", pronoun: "he", dateOfDate: "2026-10-30" });
      expect(row.quickTaps).toEqual({ worked: ["positive.fun"], didntWork: ["conversation.phone"], stage: "first_impression" });
      expect(row.context).toBe("single_date");
      expect(row.userMessageChars).toBe(estimateSubjectOf({ context: "single_date", entries: transcript.entries }).userMessageChars);
      expect(row.notesEnc).toBeNull();
      expect(row.origin).toBe("saved_answer");
      expect(row.sourceInterviewPromptVersion).toBe(interview!.promptVersion);
      expect(row.sourceExtractionVersion).toBe("extraction-v1");
      expect(row.createdByStaffId).toBe(staff.id);
      // Real time, as the kept tables are.
      expect(row.createdAt).toEqual(s.clock.now());
      expect(row.updatedAt).toEqual(s.clock.now());
      expect(row.createdAt).not.toEqual(s.ctx.clock.now());

      // Nothing in the row, or in anything it seals, names the response, link, chat, date or account.
      const ids = [chat.responseId, chat.interviewId, chat.requestId, chat.userId, chat.dateId];
      const opened = [
        openCaseTitle(s.ctx.crypto, testCase.id, row.titleEnc),
        saved,
        sealed("responder", row.responderEnc),
        sealed("original", row.originalEnc),
      ];
      expect(opened[3]).not.toBeNull();
      const everything = JSON.stringify([row, opened]);
      for (const id of ids) expect(everything).not.toContain(id);
      expect(Object.keys(row).sort()).toEqual(
        [
          "id",
          "origin",
          "sourceFile",
          "titleEnc",
          "context",
          "transcriptEnc",
          "responderEnc",
          "userMessageChars",
          "quickTaps",
          "expected",
          "mustNotAppearEnc",
          "notesEnc",
          "originalEnc",
          "sourceExtractionVersion",
          "sourcePromptFingerprint",
          "sourceInterviewPromptVersion",
          "createdByStaffId",
          "createdAt",
          "updatedAt",
        ].sort(),
      );
      // What only a chat written for the test set has.
      expect(row).toMatchObject({ origin: "saved_answer", sourceFile: null, mustNotAppearEnc: null });
    });

    it("copies the founder's notes only when asked", async () => {
      const staff = await makeStaff(s.ctx);
      const chat = await codedChat();
      await gradeWithNotes(chat.interviewId);
      const without = await saveTestCase(s.ctx, staff, chat.responseId, body());
      expect((await caseRow(without.testCase.id)).notesEnc).toBeNull();
      const withNotes = await saveTestCase(s.ctx, staff, chat.responseId, body({ copyNotes: true }));
      const row = await caseRow(withNotes.testCase.id);
      expect(openCaseNotes(s.ctx.crypto, row.id, row.notesEnc)).toBe("NOTES-SENTINEL the AI missed the lateness");
      // Sealed under the case: the grade's own envelope doesn't open there.
      expect(row.notesEnc).not.toBe((await s.ctx.db.select().from(testGrades))[0]!.notesEnc);
    });

    it("keeps the chat's own extraction attempts, re-sealed under the case with fresh ids", async () => {
      const staff = await makeStaff(s.ctx);
      let calls = 0;
      const chat = await answerChat(s, {
        extraction: () => (calls++ === 0 ? "not json" : extractionReply({ themes: [WORK_TALK] })),
      });
      const rows = await s.ctx.db.select().from(testExtractionAttempts).where(eq(testExtractionAttempts.interviewId, chat.interviewId)).orderBy(asc(testExtractionAttempts.attempt));
      expect(rows.map((row) => row.outcome)).toEqual(["not_json", "usable"]);

      const { testCase } = await saveTestCase(s.ctx, staff, chat.responseId, body());
      const row = await caseRow(testCase.id);
      const original = openCaseOriginal(s.ctx.crypto, testCase.id, row.originalEnc) as { v: 1; attempts: ReturnType<typeof plainAttemptOf>[] };
      const plain = rows.map((attempt) => plainAttemptOf(s.ctx.crypto, attempt));
      expect(original.attempts).toEqual(plain.map((attempt) => ({ ...attempt, id: expect.any(String), runId: original.attempts[0]!.runId })));
      expect(original.attempts[1]!.rawReply).toBe(extractionReply({ themes: [WORK_TALK] }));
      for (const attempt of original.attempts) {
        expect(rows.map((r) => r.id)).not.toContain(attempt.id);
        expect(attempt.runId).not.toBe(rows[0]!.runId);
      }
      expect(row.sourcePromptFingerprint).toBe(rows[0]!.promptFingerprint);
    });

    it("keeps no attempts for a chat read before the tools recorded any", async () => {
      const staff = await makeStaff(s.ctx);
      const chat = await codedChat();
      await s.ctx.db.delete(testExtractionAttempts).where(eq(testExtractionAttempts.interviewId, chat.interviewId));
      const { testCase } = await saveTestCase(s.ctx, staff, chat.responseId, body());
      expect((await caseRow(testCase.id)).originalEnc).toBeNull();
    });

    it("takes taxonomy themes on a side they have a line for, and this chat's own labels; one per theme and side; none with a safety flag", async () => {
      const staff = await makeStaff(s.ctx);
      const chat = await codedChat();
      const refused: TestExpectedTheme[] = [
        { code: "conversation.not_a_theme", polarity: "negative", kind: null, stage: null },
        // Work talk has no "worked" line.
        { code: "conversation.work_talk", polarity: "positive", kind: null, stage: null },
        // An own label this chat never had: free text a person typed would land in a plain column.
        { code: "other.something_staff_made_up", polarity: "negative", kind: null, stage: null },
      ];
      for (const item of refused) {
        await expect(saveTestCase(s.ctx, staff, chat.responseId, body({ expected: { safetyFlag: false, items: [item] } }))).rejects.toMatchObject({
          code: "bad_request",
          message: "Pick themes from the list, or this chat's own labels.",
        });
      }
      const ownLabel: TestExpectedTheme = { code: "other.talked_about_an_ex", polarity: "positive", kind: null, stage: null };
      const items: TestExpectedTheme[] = [LATE, ownLabel, { ...LATE, stage: "during" }, { code: "other.no_spark", polarity: "negative", kind: "no_spark", stage: null }];
      const { testCase } = await saveTestCase(s.ctx, staff, chat.responseId, body({ expected: { safetyFlag: false, items } }));
      expect((await caseRow(testCase.id)).expected).toEqual({ safetyFlag: false, items: [LATE, ownLabel, items[3]] });

      const flagged = await saveTestCase(s.ctx, staff, chat.responseId, body({ expected: { safetyFlag: true, items: [...refused, LATE] } }));
      expect((await caseRow(flagged.testCase.id)).expected).toEqual({ safetyFlag: true, items: [] });
    });

    it("marks the grade as saved, logs the read of the chat, and logs ids only", async () => {
      const staff = await makeStaff(s.ctx);
      const chat = await codedChat();
      await gradeWithNotes(chat.interviewId);
      const { testCase } = await saveTestCase(s.ctx, staff, chat.responseId, body({ copyNotes: true }));
      const [grade] = await s.ctx.db.select().from(testGrades);
      expect(grade!.savedTestCaseId).toBe(testCase.id);
      expect(await accessLog()).toEqual([
        expect.objectContaining({ staffId: staff.id, objectType: "interview_transcript", objectId: chat.interviewId, reason: TEST_TOOLS_ACCESS.saveCase }),
      ]);
      expect(s.logger.entries).toContainEqual({ level: "info", event: "test_case_saved", fields: { case_id: testCase.id } });
      expect(JSON.stringify(s.logger.entries)).not.toContain("NOTES-SENTINEL");
      expect(JSON.stringify(s.logger.entries)).not.toContain("Work talk all night");
    });

    it("writes the access log before it decrypts anything: a chat that can't be read is still logged", async () => {
      const staff = await makeStaff(s.ctx);
      const chat = await codedChat();
      // Sealed for another chat, so it won't open as this one's.
      const elsewhere = encryptTranscript(s.ctx.crypto, randomUUID(), { v: 1, entries: [] });
      await s.ctx.db.update(interviews).set({ transcriptEnc: elsewhere }).where(eq(interviews.id, chat.interviewId));
      await expect(saveTestCase(s.ctx, staff, chat.responseId, body())).rejects.toMatchObject({ code: "conflict", message: "This chat couldn't be read, so it can't be saved." });
      expect(await accessLog()).toHaveLength(1);
      expect(await s.ctx.db.select().from(testCases)).toEqual([]);
    });
  });

  describe("a saved case", () => {
    it("outlives the chat's transcript, the panel's reset and the source account's deletion", async () => {
      const staff = await makeStaff(s.ctx);
      const chat = await codedChat();
      await gradeWithNotes(chat.interviewId);
      const { testCase } = await saveTestCase(s.ctx, staff, chat.responseId, body({ copyNotes: true }));
      const before = await getTestCase(s.ctx, staff, testCase.id);
      expect(before.lines.length).toBeGreaterThan(3);

      s.clock.advance(14 * DAY_MS + MINUTE_MS);
      expect(await purgeDueTranscripts(s.ctx)).toBe(1);
      await purgeShortLivedRows(s.ctx);
      expect((await s.ctx.db.select().from(interviews))[0]!.transcriptEnc).toBeNull();
      expect(await getTestCase(s.ctx, staff, testCase.id)).toMatchObject({ lines: before.lines, notes: before.notes, original: before.original });

      await deleteAccount(s.ctx, chat.userId);
      expect(await s.ctx.db.select().from(interviews)).toEqual([]);
      expect((await getTestCase(s.ctx, staff, testCase.id)).lines).toEqual(before.lines);

      await resetTestEnvironment(s.ctx, { passcode: STAGING_PASSCODE, staffId: staff.id });
      const after = await getTestCase(s.ctx, staff, testCase.id);
      expect(after).toMatchObject({ title: "Work talk all night", lines: before.lines, expected: before.expected, notes: "NOTES-SENTINEL the AI missed the lateness" });
    });

    it("reads back with its chat, what it expects, the chat's own run scored, and the estimates, the access log first", async () => {
      const staff = await makeStaff(s.ctx);
      const chat = await codedChat();
      const { testCase } = await saveTestCase(s.ctx, staff, chat.responseId, body());
      const detail = await getTestCase(s.ctx, staff, testCase.id);
      expect(detail).toMatchObject({
        id: testCase.id,
        title: "Work talk all night",
        context: "single_date",
        expectedCount: 1,
        expectsSafetyFlag: false,
        lastResult: null,
        responder: { requesterFirstName: "Robin", pronoun: "he", dateOfDate: "2026-10-30" },
        notes: null,
        results: [],
        quick: null,
      });
      expect(detail.lines[0]).toMatchObject({ role: "interviewer", kind: "opening", source: "fixed_copy", why: "opening", attempts: [] });
      expect(detail.lines.find((line) => line.kind === "question")).toMatchObject({ source: "script", why: "first_question" });
      expect(detail.lines.filter((line) => line.role === "responder").map((line) => line.text)).toEqual(
        expect.arrayContaining(["The walk by the river was lovely."]),
      );
      // The chat's own run found work talk and its own label: the case expects only work talk.
      expect(detail.original!.attempts).toHaveLength(1);
      expect(detail.original!.attempts[0]).toMatchObject({ source: "app", outcome: "usable" });
      expect(detail.original!.score).toMatchObject({ outcome: "fail", matched: 1, missing: 0, extra: 1 });
      expect(detail.estimates).toHaveLength(TEST_MODEL_CATALOG.length * 3);
      expect(detail.models.map((model) => model.id)).toEqual(TEST_MODEL_CATALOG.map((spec) => spec.id));
      // Saving logged its read of the chat; opening the case logs its own.
      const log = await accessLog();
      expect(log).toHaveLength(2);
      expect(log).toContainEqual(expect.objectContaining({ objectType: "interview_transcript", objectId: testCase.id, reason: TEST_TOOLS_ACCESS.testCase }));
    });

    it("lists newest first with the latest result, and decrypts nothing that needs the access log", async () => {
      const staff = await makeStaff(s.ctx);
      const first = await seedTestCase(s, { title: "First", createdAt: new Date(s.clock.now().getTime() - MINUTE_MS) });
      const second = await seedTestCase(s, { title: "Second" });
      await startTestCaseRun(s.ctx, staff, { model: DEFAULT_MODEL.id, effort: "low", caseId: first.caseId, confirmedAtMostUsd: 1000 });
      await runDueJobs(s.ctx);
      const list = await listTestCases(s.ctx, staff);
      expect(list.map((item) => item.title)).toEqual(["Second", "First"]);
      expect(list[0]!.lastResult).toBeNull();
      expect(list[1]!.lastResult).toMatchObject({ modelLabel: DEFAULT_MODEL.label, effort: "low", status: "done", outcome: "pass" });
      expect(list[1]).toMatchObject({ id: first.caseId, expectedCount: 1, expectsSafetyFlag: false });
      expect(second.caseId).toBe(list[0]!.id);
      expect(await accessLog()).toEqual([]);
    });

    it("updates its title, notes and expected themes: new themes from the taxonomy only, its own labels kept or removed", async () => {
      const staff = await makeStaff(s.ctx);
      const chat = await codedChat();
      const ownLabel: TestExpectedTheme = { code: "other.talked_about_an_ex", polarity: "negative", kind: "fit", stage: "during" };
      const { testCase } = await saveTestCase(s.ctx, staff, chat.responseId, body({ expected: { safetyFlag: false, items: [ownLabel] } }));
      s.clock.advance(MINUTE_MS);

      const { testCase: summary } = await updateTestCase(s.ctx, staff, testCase.id, { title: "Renamed", notes: "Watch the lateness." });
      expect(summary).toMatchObject({ id: testCase.id, title: "Renamed", expectedCount: 1, updatedAt: s.clock.now().toISOString() });
      const row = await caseRow(testCase.id);
      expect(openCaseNotes(s.ctx.crypto, testCase.id, row.notesEnc)).toBe("Watch the lateness.");

      // Its own label may stay (its "when" may change), and a taxonomy theme may join it.
      const kept = await updateTestCase(s.ctx, staff, testCase.id, { expected: { safetyFlag: false, items: [{ ...ownLabel, stage: "after" }, LATE] } });
      expect(kept.testCase.expectedCount).toBe(2);
      // A new own label, or the label on its other side, is refused.
      for (const item of [
        { code: "other.another_made_up_label", polarity: "negative" as const, kind: null, stage: null },
        { ...ownLabel, polarity: "positive" as const },
      ]) {
        await expect(updateTestCase(s.ctx, staff, testCase.id, { expected: { safetyFlag: false, items: [item] } })).rejects.toMatchObject({ code: "bad_request" });
      }
      // Removed, it can't come back.
      await updateTestCase(s.ctx, staff, testCase.id, { expected: { safetyFlag: false, items: [LATE] } });
      await expect(updateTestCase(s.ctx, staff, testCase.id, { expected: { safetyFlag: false, items: [ownLabel] } })).rejects.toMatchObject({ code: "bad_request" });
      // A safety flag empties the list; notes can be cleared.
      await updateTestCase(s.ctx, staff, testCase.id, { expected: { safetyFlag: true, items: [LATE] }, notes: null });
      const flagged = await caseRow(testCase.id);
      expect(flagged.expected).toEqual({ safetyFlag: true, items: [] });
      expect(flagged.notesEnc).toBeNull();
      expect(openCaseTitle(s.ctx.crypto, testCase.id, flagged.titleEnc)).toBe("Renamed");

      await expect(updateTestCase(s.ctx, staff, testCase.id, {} as never)).rejects.toMatchObject({ code: "bad_request" });
      await expect(updateTestCase(s.ctx, staff, randomUUID(), { title: "x" })).rejects.toMatchObject({ code: "not_found" });
    });

    it("deletes with its results; a run left with no results goes too, and the grade loses its badge", async () => {
      const staff = await makeStaff(s.ctx);
      const chat = await codedChat();
      await gradeWithNotes(chat.interviewId);
      const { testCase } = await saveTestCase(s.ctx, staff, chat.responseId, body());
      const other = await seedTestCase(s, { title: "Another" });

      const all = await startTestCaseRun(s.ctx, staff, { model: DEFAULT_MODEL.id, effort: "low", caseId: null, confirmedAtMostUsd: 1000 });
      await runDueJobs(s.ctx);
      const one = await startTestCaseRun(s.ctx, staff, { model: DEFAULT_MODEL.id, effort: "low", caseId: testCase.id, confirmedAtMostUsd: 1000 });
      await cancelTestRun(s.ctx, staff, one.run.id);
      expect(await s.ctx.db.select().from(testCaseResults)).toHaveLength(3);

      await deleteTestCase(s.ctx, staff, testCase.id);
      expect(await s.ctx.db.select({ id: testCases.id }).from(testCases)).toEqual([{ id: other.caseId }]);
      expect((await s.ctx.db.select().from(testCaseResults)).map((result) => result.caseId)).toEqual([other.caseId]);
      expect((await s.ctx.db.select({ id: testCaseRuns.id }).from(testCaseRuns)).map((run) => run.id)).toEqual([all.run.id]);
      expect((await s.ctx.db.select().from(testGrades))[0]!.savedTestCaseId).toBeNull();
      expect(s.logger.entries).toContainEqual({ level: "info", event: "test_case_deleted", fields: { case_id: testCase.id, runs_deleted: 1 } });

      await expect(deleteTestCase(s.ctx, staff, testCase.id)).rejects.toMatchObject({ code: "not_found" });
    });

    it("refuses a disabled staff account", async () => {
      const staff = { ...(await makeStaff(s.ctx)), disabledAt: s.ctx.clock.now() };
      const { caseId } = await seedTestCase(s);
      await expect(listTestCases(s.ctx, staff)).rejects.toMatchObject({ code: "forbidden" });
      await expect(getTestCase(s.ctx, staff, caseId)).rejects.toMatchObject({ code: "forbidden" });
      await expect(deleteTestCase(s.ctx, staff, caseId)).rejects.toMatchObject({ code: "forbidden" });
      expect(await accessLog()).toEqual([]);
    });
  });
});

describe("test cases anywhere else", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  afterAll(async () => {
    await t.close();
  });

  it("are not found, for staff too, and nothing is read or written", async () => {
    const staff = await makeStaff(t.ctx);
    const id = randomUUID();
    const calls = [
      () => prepareSaveCase(t.ctx, staff, id),
      () => saveTestCase(t.ctx, staff, id, body()),
      () => listTestCases(t.ctx, staff),
      () => getTestCase(t.ctx, staff, id),
      () => updateTestCase(t.ctx, staff, id, { title: "x" }),
      () => deleteTestCase(t.ctx, staff, id),
    ];
    for (const call of calls) await expect(call()).rejects.toMatchObject({ code: "not_found" });
    expect(await testTableCounts(t.ctx)).toEqual(emptyCounts());
    expect(await t.ctx.db.select().from(staffAccessLog)).toEqual([]);
  });
});
