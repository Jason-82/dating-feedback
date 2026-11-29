import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { MINUTE_MS } from "@/server/clock";
import { TEST_MODEL_CATALOG } from "@/server/config";
import {
  interviews,
  jobs,
  llmCallCounters,
  responses,
  staffAccessLog,
  staffUsers,
  testExperiments,
  testExtractionAttempts,
  testGrades,
  testInterviewSteps,
  themeItems,
} from "@/server/db/schema";
import { extractionPromptFingerprint } from "@/server/extraction/prompt";
import { EXTRACTION_MAX_ITEMS, EXTRACTION_MIN_CONFIDENCE } from "@/server/extraction/schema";
import { endInterview, startInterview, submitAnswer } from "@/server/interview/service";
import { runDueJobs } from "@/server/jobs/runner";
import { callHourOf } from "@/server/llm/ceiling";
import type { FakeHandler } from "@/server/llm/fake";
import { answerFilterOf, getAnswerDetail, listAnswers } from "@/server/staging/ai/answers";
import { startExperiments } from "@/server/staging/ai/experiments";
import { saveGrade } from "@/server/staging/ai/grades";
import { TEST_TOOLS_ACCESS } from "@/server/staging/ai/guard";
import { LLM_EFFORTS, TEST_SKIP_REASONS, TEST_TOOLS, type TestSkipReason } from "@/lib/domain";
import type { SkipReason } from "@/server/extraction/extract";
import type { TestGradeBody } from "@/lib/contracts";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { makeStaff } from "../helpers/fixtures";
import {
  answerChat,
  answerQuickOnly,
  extractionReply,
  interviewerReply,
  makeChatLink,
  scriptedInterviewer,
  type ChatLink,
} from "./ai-support";

/**
 * The answers inspector (src/server/staging/ai/answers.ts, final design 5.3): the list (codes and
 * counts only, nothing decrypted or written), and one answer in full, its access-log row written
 * before anything is decrypted. What the tools recorded about a chat shows only while its transcript
 * exists. Test environment only.
 */

const SENTINEL = "Sentinel-answer-7Q2";
const ANSWERS = [`The walk by the river was lovely. ${SENTINEL}`, "Later, when they talked about work for an hour.", "No questions back at all."];
const OTHER = TEST_MODEL_CATALOG.find((spec) => spec.id !== TEST_MODEL_CATALOG[0]!.id)!;

const EMPTY_GRADE: TestGradeBody = {
  marks: [],
  missed: [],
  expectedSafetyFlag: null,
  verdict: null,
  interviewerRating: null,
  badQuestions: [],
  notes: null,
};

/** TEST_SKIP_REASONS is extract.ts's SkipReason plus extraction_flagged: the typecheck fails here if the two drift apart. */
type SameUnion<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const skipReasonsMatch: SameUnion<TestSkipReason, SkipReason | "extraction_flagged"> = true;

it("names every reason extraction skips a chat for, and the extraction model's own flag", () => {
  expect(skipReasonsMatch).toBe(true);
  expect(TEST_SKIP_REASONS).toContain("extraction_flagged");
});

describe("the answers inspector", () => {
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

  /** A second device's chat on a link that already has its pooled response: a shadow response, never pooled. */
  async function secondDeviceChat(link: ChatLink, answers: readonly string[] = ["From another phone."]) {
    const responseId = randomUUID();
    await s.ctx.db.insert(responses).values({ id: responseId, requestId: link.requestId, userId: link.userId, isShadow: true, createdAt: s.ctx.clock.now() });
    const participants = { ...link.participants, responseId };
    s.llm.setHandler("interview_turn", scriptedInterviewer);
    await startInterview(s.ctx, participants);
    for (const answer of answers) await submitAnswer(s.ctx, participants, answer);
    await endInterview(s.ctx, participants);
    return responseId;
  }

  /** Every decrypt the services could make, watched. */
  function watchDecrypts() {
    return { decrypt: vi.spyOn(s.ctx.crypto, "decrypt"), decryptJson: vi.spyOn(s.ctx.crypto, "decryptJson") };
  }

  async function accessRows() {
    return s.ctx.db.select().from(staffAccessLog);
  }

  /** Deletes a chat's transcript as the retention purge does, leaving what the recorder kept for its next tick. */
  async function deleteTranscript(interviewId: string) {
    await s.ctx.db.update(interviews).set({ transcriptEnc: null, transcriptDeletedAt: s.ctx.clock.now(), transcriptPurgeAfter: null }).where(eq(interviews.id, interviewId));
  }

  describe("the list", () => {
    it("lists every answer newest first, with codes and counts only, and reads and writes nothing else", async () => {
      const quick = await answerQuickOnly(s, { worked: ["positive.fun"], didntWork: ["conversation.phone"] });
      s.clock.advance(MINUTE_MS);
      const chat = await answerChat(s, { answers: ANSWERS });
      s.clock.advance(MINUTE_MS);
      const shadow = await secondDeviceChat({ userId: chat.userId, dateId: chat.dateId, requestId: chat.requestId, participants: chat.participants });
      const watched = watchDecrypts();

      const list = await listAnswers(s.ctx, staff, {});
      expect(list.answers.map((row) => row.responseId)).toEqual([shadow, chat.responseId, quick.responseId]);
      const [second, pooled, quickOnly] = list.answers;
      expect(pooled).toMatchObject({
        requester: { firstName: "Sam", shortId: chat.userId.slice(0, 8) },
        link: { requestId: chat.requestId, context: "single_date", dateOfDate: "2026-10-30", status: "live" },
        secondDevice: false,
        excludedReason: null,
        quickTaps: 0,
        chat: "ended",
        answers: 3,
        extraction: "done",
        themesKept: 1,
        scriptQuestions: 0,
        flagged: false,
        verdict: null,
        savedAsCase: false,
        transcript: "present",
      });
      expect(pooled!.transcriptDeletesAt).not.toBeNull();
      expect(second).toMatchObject({ secondDevice: true, chat: "ended", extraction: "skipped", transcript: "deleted", scriptQuestions: null, transcriptDeletesAt: null });
      expect(quickOnly).toMatchObject({ chat: "none", quickTaps: 2, extraction: null, transcript: "none", answers: 0, scriptQuestions: null });
      expect(list.next).toBeNull();

      expect(JSON.stringify(list)).not.toContain(SENTINEL);
      expect(JSON.stringify(list)).not.toContain("Talked about work");
      expect(watched.decrypt).not.toHaveBeenCalled();
      expect(watched.decryptJson).not.toHaveBeenCalled();
      expect(await accessRows()).toEqual([]);
    });

    it("filters: with a chat, to grade, and needs a look", async () => {
      const quick = await answerQuickOnly(s);
      s.clock.advance(MINUTE_MS);
      const good = await answerChat(s);
      s.clock.advance(MINUTE_MS);
      // The AI's replies can't be used, so the script asks every question.
      const scripted = await answerChat(s, { interviewer: () => ({ ok: false, reason: "provider_error", latencyMs: 5 }) });
      s.clock.advance(MINUTE_MS);
      const open = await makeChatLink(s);
      s.llm.setHandler("interview_turn", scriptedInterviewer);
      await startInterview(s.ctx, open.participants);
      await submitAnswer(s.ctx, open.participants, "Still answering.");

      const ids = async (filter: string) => (await listAnswers(s.ctx, staff, { filter: answerFilterOf(filter) })).answers.map((row) => row.responseId);
      const openId = (await s.ctx.db.select().from(interviews).where(eq(interviews.requestId, open.requestId)))[0]!.responseId;
      expect(await ids("all")).toEqual([openId, scripted.responseId, good.responseId, quick.responseId]);
      expect(await ids("chats")).toEqual([openId, scripted.responseId, good.responseId]);
      expect(await ids("to_grade")).toEqual([scripted.responseId, good.responseId]);
      expect(await ids("needs_look")).toEqual([scripted.responseId]);
      expect(await ids("nonsense")).toEqual(await ids("all"));

      await saveGrade(s.ctx, staff, good.responseId, { ...EMPTY_GRADE, verdict: "needs_work" });
      expect(await ids("to_grade")).toEqual([scripted.responseId]);
      expect(await ids("needs_look")).toEqual([scripted.responseId, good.responseId]);

      // A chat whose transcript is gone can't be read to grade it.
      await deleteTranscript(scripted.interviewId);
      expect(await ids("to_grade")).toEqual([]);
    });

    it("pages by the newest first, 25 at a time, and starts over on a cursor it didn't make", async () => {
      const made: string[] = [];
      for (let i = 0; i < TEST_TOOLS.answersPageSize + 1; i += 1) {
        made.push((await answerQuickOnly(s)).responseId);
        if (i % 3 === 0) s.clock.advance(1000);
      }
      const first = await listAnswers(s.ctx, staff, {});
      expect(first.answers).toHaveLength(TEST_TOOLS.answersPageSize);
      expect(first.next).not.toBeNull();
      const second = await listAnswers(s.ctx, staff, { before: first.next });
      expect(second.answers).toHaveLength(1);
      expect(second.next).toBeNull();
      const seen = [...first.answers, ...second.answers].map((row) => row.responseId);
      expect(new Set(seen)).toEqual(new Set(made));
      expect(seen).toHaveLength(made.length);

      for (const crafted of ["not-a-cursor", Buffer.from("2026-11-02T15:00:00.000Z|x").toString("base64url"), "a".repeat(500)]) {
        expect((await listAnswers(s.ctx, staff, { before: crafted })).answers.map((row) => row.responseId)).toEqual(first.answers.map((row) => row.responseId));
      }
    });

    it("sums up the grading: verdicts, marks, missed themes, ratings and the script's share of the questions", async () => {
      const one = await answerChat(s, { extraction: extractionReply({ themes: [{ code: "conversation.work_talk", polarity: "negative" }, { code: "positive.fun", polarity: "positive" }] }) });
      const two = await answerChat(s, { interviewer: () => ({ ok: false, reason: "timeout", latencyMs: 15_000 }) });
      await answerChat(s);
      const [first, second] = await s.ctx.db.select().from(themeItems).where(eq(themeItems.interviewId, one.interviewId));
      await saveGrade(s.ctx, staff, one.responseId, {
        ...EMPTY_GRADE,
        verdict: "good",
        interviewerRating: "natural",
        marks: [
          { themeItemId: first!.id, mark: "correct", shouldBe: null },
          { themeItemId: second!.id, mark: "partly", shouldBe: null },
        ],
        missed: [{ code: "pace.too_fast", polarity: "negative", kind: null, stage: null }],
        badQuestions: [3],
      });
      await saveGrade(s.ctx, staff, two.responseId, { ...EMPTY_GRADE, verdict: "wrong", interviewerRating: "awkward" });

      const { summary } = await listAnswers(s.ctx, staff, {});
      expect(summary).toEqual({
        chats: 3,
        graded: 2,
        verdicts: { good: 1, needsWork: 0, wrong: 1 },
        marks: { correct: 1, partly: 1, wrong: 0 },
        missed: 1,
        ratings: { natural: 1, okay: 0, awkward: 1 },
        // Three questions after a model call in each chat; the second chat's were all the script's.
        interviewerQuestions: 9,
        scriptQuestions: 3,
        badQuestions: 1,
      });
    });
  });

  describe("one answer", () => {
    it("writes the access log before it decrypts anything, and reads nothing when that write fails", async () => {
      const chat = await answerChat(s, { answers: ANSWERS });
      const watched = watchDecrypts();
      const insert = vi.spyOn(s.ctx.db, "insert");

      // No such staff account: the access-log row can't be written, so nothing is read.
      await expect(getAnswerDetail(s.ctx, { id: randomUUID() }, chat.responseId)).rejects.toThrow();
      expect(watched.decrypt).not.toHaveBeenCalled();
      expect(watched.decryptJson).not.toHaveBeenCalled();
      expect(await accessRows()).toEqual([]);

      const detail = await getAnswerDetail(s.ctx, staff, chat.responseId);
      expect(detail.chat?.lines?.some((line) => line.text.includes(SENTINEL))).toBe(true);
      expect(await accessRows()).toEqual([
        expect.objectContaining({ staffId: staff.id, objectType: "interview_transcript", objectId: chat.interviewId, reason: TEST_TOOLS_ACCESS.answer }),
      ]);
      const logged = insert.mock.calls.findIndex(([table]) => table === staffAccessLog);
      const firstDecrypt = Math.min(...watched.decrypt.mock.invocationCallOrder, ...watched.decryptJson.mock.invocationCallOrder);
      expect(insert.mock.invocationCallOrder[logged]).toBeLessThan(firstDecrypt);
    });

    it("shows the chat line by line: whose words each line is and why, with every model attempt", async () => {
      const chat = await answerChat(s, { answers: ANSWERS });
      const detail = await getAnswerDetail(s.ctx, staff, chat.responseId);
      const lines = detail.chat!.lines!;
      expect(lines.map((line) => [line.role, line.kind, line.source, line.why])).toEqual([
        ["interviewer", "opening", "fixed_copy", "opening"],
        ["interviewer", "question", "script", "first_question"],
        ["responder", "answer", "responder", null],
        ["interviewer", "question", "ai", "ai_question"],
        ["responder", "answer", "responder", null],
        ["interviewer", "question", "ai", "ai_question"],
        ["responder", "answer", "responder", null],
        ["interviewer", "question", "ai", "ai_question"],
        ["interviewer", "closing", "fixed_copy", "closing_responder_done"],
      ]);
      expect(lines[3]!.attempts).toEqual([expect.objectContaining({ outcome: "ok", problem: null })]);
      expect(lines[1]!.attempts).toEqual([]);
      expect(lines.filter((line) => line.canFlagBadQuestion).map((line) => line.index)).toEqual([1, 3, 5, 7]);
      expect(lines[2]!.text).toBe(ANSWERS[0]);
      expect(detail.chat).toMatchObject({ interviewId: chat.interviewId, endReason: "responder_done", turns: 3, flags: { safety: false, selfHarm: false, minor: false } });
      expect(detail.row.responseId).toBe(chat.responseId);
    });

    it("shows what the AI wanted to ask instead under the line the script or a retry wrote, with why (lead decision D-B)", async () => {
      let calls = 0;
      const interviewer: FakeHandler = (request, index) => {
        calls += 1;
        // First turn: two questions in one, then a usable reply. Second turn: back to topic 1, which the chat has left.
        if (calls === 1) return interviewerReply({ message: "Was it fun? Did you laugh?", topic: 2 });
        if (calls === 3) return interviewerReply({ message: "Tell me again about the start?", topic: 1 });
        return scriptedInterviewer(request, index);
      };
      const chat = await answerChat(s, { interviewer });
      const lines = (await getAnswerDetail(s.ctx, staff, chat.responseId)).chat!.lines!;
      expect(lines[3]).toMatchObject({ source: "ai", why: "ai_question", rejected: [{ text: "Was it fun? Did you laugh?", reason: "more_than_one_question" }] });
      expect(lines[3]!.attempts.map((attempt) => [attempt.outcome, attempt.problem])).toEqual([
        ["invalid", "more_than_one_question"],
        ["ok", null],
      ]);
      expect(lines[5]).toMatchObject({ source: "script", why: "script_topic_not_forward", rejected: [{ text: "Tell me again about the start?", reason: "topic_not_forward" }] });
      expect(lines[7]!.rejected).toEqual([]);

      // Gone with the transcript, even before the recorder's purge removes the step.
      await deleteTranscript(chat.interviewId);
      const after = await getAnswerDetail(s.ctx, staff, chat.responseId);
      expect(after.chat!.lines).toBeNull();
      expect(JSON.stringify(after)).not.toContain("Did you laugh");
    });

    it("shows each extraction attempt with its reply, the themes it stored with their summaries, and what it dropped", async () => {
      let calls = 0;
      const extraction: FakeHandler = () =>
        ++calls === 1
          ? "not json"
          : extractionReply({
              themes: [
                { code: "conversation.work_talk", polarity: "negative", paraphrase: "Talked about work all evening" },
                { code: "positive.fun", polarity: "positive", confidence: 0.3 },
                { code: "made.up_code", polarity: "negative" },
              ],
            });
      const chat = await answerChat(s, { extraction });
      const detail = await getAnswerDetail(s.ctx, staff, chat.responseId);
      const extracted = detail.extraction!;
      expect(extracted).toMatchObject({ status: "done", skipReason: null, version: "extraction-v1", safetyFlag: false, attemptsRecorded: true, waiting: null });
      expect(extracted.attempts.map((attempt) => [attempt.attempt, attempt.outcome, attempt.source, attempt.promptIsCurrent])).toEqual([
        [1, "not_json", "app", true],
        [2, "usable", "app", true],
      ]);
      expect(extracted.attempts[0]!.rawReply).toBe("not json");
      expect(extracted.attempts[1]!.promptFingerprint).toBe(extractionPromptFingerprint());
      expect(extracted.attempts[1]!.dropped!.map((item) => [item.index, item.reason])).toEqual([
        [1, "low_confidence"],
        [2, "unknown_code"],
      ]);
      expect(extracted.stored).toEqual([
        expect.objectContaining({ code: "conversation.work_talk", polarity: "negative", paraphrase: "Talked about work all evening", paraphraseDeleted: false }),
      ]);
      expect(detail.turningPointStage).toBe("during");
      expect(detail.limits).toEqual({ minConfidence: EXTRACTION_MIN_CONFIDENCE, maxItems: EXTRACTION_MAX_ITEMS, attemptTimeoutSeconds: 120, interviewTimeoutSeconds: s.ctx.config.llm.interviewTimeoutMs / 1000 });
    });

    it("shows the latest run of the app's extraction first, after it waited for the next hour", async () => {
      const chat = await answerChat(s, { extract: false });
      const calls = s.ctx.config.llm.maxCallsPerHour;
      await s.ctx.db.insert(llmCallCounters).values({ hour: callHourOf(s.ctx.clock.now()), calls }).onConflictDoUpdate({ target: llmCallCounters.hour, set: { calls } });
      s.llm.setHandler("extraction", () => extractionReply());
      await runDueJobs(s.ctx);
      const waiting = (await getAnswerDetail(s.ctx, staff, chat.responseId)).extraction!;
      expect(waiting.status).toBe("queued");
      expect(waiting.waiting).toMatchObject({ because: "over_budget", configProblem: null });
      expect(new Date(waiting.waiting!.until).getTime()).toBeGreaterThan(s.ctx.clock.now().getTime());
      expect(waiting.attempts.map((attempt) => attempt.outcome)).toEqual(["llm_over_budget"]);

      // Once the hour has turned, the job is due: it waits only for the next background run.
      s.clock.advance(61 * MINUTE_MS);
      expect((await getAnswerDetail(s.ctx, staff, chat.responseId)).extraction!.waiting).toMatchObject({ because: "next_run", configProblem: null });
      await runDueJobs(s.ctx);
      const done = (await getAnswerDetail(s.ctx, staff, chat.responseId)).extraction!;
      expect(done.status).toBe("done");
      expect(done.waiting).toBeNull();
      expect(done.attempts.map((attempt) => attempt.outcome)).toEqual(["usable", "llm_over_budget"]);
      expect(new Set(done.attempts.map((attempt) => attempt.runId)).size).toBe(2);
    });

    it("says what an extraction waits for: the next run, or a refused setup", async () => {
      const chat = await answerChat(s, { extract: false });
      expect((await getAnswerDetail(s.ctx, staff, chat.responseId)).extraction!.waiting).toMatchObject({ because: "next_run", configProblem: null });

      s.llm.setHandler("extraction", () => ({ ok: false, reason: "config_error", configProblem: "billing", httpStatus: 402, latencyMs: 40 }));
      await runDueJobs(s.ctx);
      const refused = (await getAnswerDetail(s.ctx, staff, chat.responseId)).extraction!;
      expect(refused.waiting).toMatchObject({ because: "config_error", configProblem: "billing" });
      expect(refused.attempts).toEqual([expect.objectContaining({ outcome: "llm_config_error", configProblem: "billing", httpStatus: 402 })]);
    });

    it("says why a chat wasn't coded: a second device, the interviewer's flag, the extraction model's own flag", async () => {
      const first = await answerChat(s);
      const second = await secondDeviceChat({ userId: first.userId, dateId: first.dateId, requestId: first.requestId, participants: first.participants });
      expect((await getAnswerDetail(s.ctx, staff, second)).extraction).toMatchObject({ status: "skipped", skipReason: "shadow" });

      const interviewerFlag = await answerChat(s, { interviewer: () => interviewerReply({ safety_flag: true }) });
      const flagged = await getAnswerDetail(s.ctx, staff, interviewerFlag.responseId);
      expect(flagged.extraction).toMatchObject({ status: "skipped", skipReason: "safety_flagged", safetyFlag: true });
      expect(flagged.row).toMatchObject({ flagged: true, excludedReason: "safety" });
      expect(flagged.chat!.lines!.at(-1)).toMatchObject({ kind: "safety", source: "fixed_copy", why: "flag_ai" });

      const modelFlag = await answerChat(s, { extraction: extractionReply({ safetyFlag: true }) });
      expect((await getAnswerDetail(s.ctx, staff, modelFlag.responseId)).extraction).toMatchObject({
        status: "skipped",
        skipReason: "extraction_flagged",
        stored: [],
      });
      // Without the recorded attempts (its transcript gone), the chat's own ending tells them apart.
      await deleteTranscript(modelFlag.interviewId);
      expect((await getAnswerDetail(s.ctx, staff, modelFlag.responseId)).extraction!.skipReason).toBe("extraction_flagged");
      await deleteTranscript(interviewerFlag.interviewId);
      expect((await getAnswerDetail(s.ctx, staff, interviewerFlag.responseId)).extraction!.skipReason).toBe("safety_flagged");
    });

    it("shows a quick-only answer's taps, with no chat, no access-log row and nothing to re-run", async () => {
      const quick = await answerQuickOnly(s, { worked: ["positive.fun"], didntWork: ["conversation.phone"], stage: "during" });
      const detail = await getAnswerDetail(s.ctx, staff, quick.responseId);
      expect(detail.quick).toMatchObject({
        worked: [{ code: "positive.fun", line: expect.any(String) }],
        didntWork: [{ code: "conversation.phone", line: expect.any(String) }],
        stage: "during",
      });
      expect(detail).toMatchObject({ chat: null, extraction: null, grade: null, experiments: [], estimates: [], canRerun: false, canSaveCase: { ok: false, reason: "no_chat" } });
      expect(await accessRows()).toEqual([]);
    });

    it("compares each re-run with the original and with the grading, and estimates a re-run on every model and effort", async () => {
      const chat = await answerChat(s, { extraction: extractionReply({ themes: [{ code: "conversation.work_talk", polarity: "negative" }, { code: "positive.fun", polarity: "positive" }] }) });
      const stored = await s.ctx.db.select().from(themeItems).where(eq(themeItems.interviewId, chat.interviewId));
      const fun = stored.find((item) => item.code === "positive.fun")!;
      const work = stored.find((item) => item.code === "conversation.work_talk")!;
      await saveGrade(s.ctx, staff, chat.responseId, {
        ...EMPTY_GRADE,
        marks: [
          { themeItemId: work.id, mark: "correct", shouldBe: null },
          { themeItemId: fun.id, mark: "wrong", shouldBe: null },
        ],
        missed: [{ code: "pace.too_fast", polarity: "negative", kind: null, stage: null }],
      });
      s.llm.setHandler("extraction_experiment", () =>
        extractionReply({ themes: [{ code: "conversation.work_talk", polarity: "negative", stage: "first_impression" }, { code: "pace.too_fast", polarity: "negative" }] }),
      );
      await startExperiments(s.ctx, staff, chat.responseId, { runs: [{ model: OTHER.id, effort: "high" }] });
      await runDueJobs(s.ctx);

      const detail = await getAnswerDetail(s.ctx, staff, chat.responseId);
      expect(detail.experiments).toHaveLength(1);
      const [experiment] = detail.experiments;
      expect(experiment).toMatchObject({ model: OTHER.id, modelLabel: OTHER.label, effort: "high", status: "done", failure: null });
      expect(experiment!.attempts).toEqual([expect.objectContaining({ source: "experiment", outcome: "usable", model: OTHER.id })]);
      // Against the original: work talk in both (at another moment), fun only in the original, the pace theme only in the re-run.
      expect(experiment!.vsOriginal).toMatchObject({ matched: 1, missing: 1, extra: 1, stageMismatches: 1 });
      // Against the grading: work talk right, fun left out, the missed pace theme found.
      expect(experiment!.vsGrade).toMatchObject({ matched: 2, missing: 0, extra: 0, outcome: "pass_with_differences" });
      expect(detail.originalVsGrade).toMatchObject({ matched: 1, missing: 1, extra: 1 });

      expect(detail.estimates).toHaveLength(TEST_MODEL_CATALOG.length * LLM_EFFORTS.length);
      expect(detail.estimates.every((estimate) => estimate.cases === 1)).toBe(true);
      expect(detail.models.map((model) => model.id)).toEqual(TEST_MODEL_CATALOG.map((spec) => spec.id));
      expect(detail).toMatchObject({ canRerun: true, canSaveCase: { ok: true, reason: null } });
    });

    it("shows what the tools recorded only while the chat's transcript exists; its stored themes stay", async () => {
      const chat = await answerChat(s, { answers: ANSWERS });
      await saveGrade(s.ctx, staff, chat.responseId, { ...EMPTY_GRADE, verdict: "good", notes: `Notes about it ${SENTINEL}` });
      s.llm.setHandler("extraction_experiment", () => extractionReply());
      await startExperiments(s.ctx, staff, chat.responseId, { runs: [{ model: OTHER.id, effort: "low" }] });
      await runDueJobs(s.ctx);
      const before = await getAnswerDetail(s.ctx, staff, chat.responseId);
      expect(before.grade?.notes).toBe(`Notes about it ${SENTINEL}`);
      expect(before.experiments).toHaveLength(1);

      await deleteTranscript(chat.interviewId);
      // The recorder's rows are still there until its next tick: none of it may show.
      expect((await s.ctx.db.select().from(testInterviewSteps)).length).toBeGreaterThan(0);
      expect((await s.ctx.db.select().from(testExtractionAttempts)).length).toBeGreaterThan(0);
      expect((await s.ctx.db.select().from(testExperiments)).length).toBe(1);
      const after = await getAnswerDetail(s.ctx, staff, chat.responseId);
      expect(after.chat).toMatchObject({ lines: null, transcriptDeletedAt: expect.any(String) });
      expect(after.extraction).toMatchObject({ status: "done", attempts: [], attemptsRecorded: false });
      expect(after.extraction!.stored).toHaveLength(1);
      expect(after.experiments).toEqual([]);
      expect(after.estimates).toEqual([]);
      expect(after.grade).toMatchObject({ verdict: "good", notes: null, notesDeleted: true });
      expect(after).toMatchObject({ canRerun: false, canSaveCase: { ok: false, reason: "transcript_gone" } });
      expect(after.row.transcript).toBe("deleted");
      expect(JSON.stringify(after)).not.toContain(SENTINEL);
    });

    it("points to the newest other answer still to grade", async () => {
      const older = await answerChat(s);
      s.clock.advance(MINUTE_MS);
      const newer = await answerChat(s);
      s.clock.advance(MINUTE_MS);
      const quick = await answerQuickOnly(s);
      expect((await getAnswerDetail(s.ctx, staff, older.responseId)).nextToGrade).toBe(newer.responseId);
      expect((await getAnswerDetail(s.ctx, staff, newer.responseId)).nextToGrade).toBe(older.responseId);
      expect((await getAnswerDetail(s.ctx, staff, quick.responseId)).nextToGrade).toBe(newer.responseId);
      await saveGrade(s.ctx, staff, newer.responseId, { ...EMPTY_GRADE, verdict: "good" });
      expect((await getAnswerDetail(s.ctx, staff, older.responseId)).nextToGrade).toBeNull();
    });

    it("is not found for an unknown or malformed id, and refused for a disabled staff account", async () => {
      await expect(getAnswerDetail(s.ctx, staff, randomUUID())).rejects.toMatchObject({ code: "not_found" });
      await expect(getAnswerDetail(s.ctx, staff, "../../etc")).rejects.toMatchObject({ code: "not_found" });
      const chat = await answerChat(s);
      await s.ctx.db.update(staffUsers).set({ disabledAt: s.ctx.clock.now() }).where(eq(staffUsers.id, staff.id));
      const disabled = { id: staff.id, disabledAt: s.ctx.clock.now() };
      await expect(getAnswerDetail(s.ctx, disabled, chat.responseId)).rejects.toMatchObject({ code: "forbidden" });
      await expect(listAnswers(s.ctx, disabled, {})).rejects.toMatchObject({ code: "forbidden" });
      expect(await accessRows()).toEqual([]);
    });

    it("puts no answer text, summary or note in a log line", async () => {
      const chat = await answerChat(s, { answers: ANSWERS, extraction: extractionReply({ themes: [{ code: "conversation.work_talk", polarity: "negative", paraphrase: `Work ${SENTINEL}` }] }) });
      await listAnswers(s.ctx, staff, {});
      await getAnswerDetail(s.ctx, staff, chat.responseId);
      await saveGrade(s.ctx, staff, chat.responseId, { ...EMPTY_GRADE, notes: `A note ${SENTINEL}` });
      s.llm.setHandler("extraction_experiment", () => extractionReply());
      await startExperiments(s.ctx, staff, chat.responseId, { runs: [{ model: OTHER.id, effort: "low" }] });
      await runDueJobs(s.ctx);
      await getAnswerDetail(s.ctx, staff, chat.responseId);
      expect(JSON.stringify(s.logger.entries)).not.toContain(SENTINEL);
      expect(s.logger.entries.some((entry) => entry.event === "answer_graded")).toBe(true);
    });
  });
});

describe("the answers inspector outside the test environment", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  afterAll(async () => {
    await t.close();
  });

  it("is not found, before anything is read or written", async () => {
    const staff = await makeStaff(t.ctx);
    const chat = await answerChat(t);
    await expect(listAnswers(t.ctx, staff, {})).rejects.toMatchObject({ code: "not_found" });
    await expect(getAnswerDetail(t.ctx, staff, chat.responseId)).rejects.toMatchObject({ code: "not_found" });
    expect(await t.ctx.db.select().from(staffAccessLog)).toEqual([]);
    expect(await t.ctx.db.select().from(testGrades)).toEqual([]);
    expect((await t.ctx.db.select().from(jobs)).every((job) => job.kind !== "run_test_extraction")).toBe(true);
  });
});
