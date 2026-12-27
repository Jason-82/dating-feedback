import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { GET as getExport } from "@/app/api/staff/test/export/route.staging";
import type { TestGradeBody } from "@/lib/contracts";
import { LLM_EFFORTS, TEST_TOOLS } from "@/lib/domain";
import { TAXONOMY_V1, TAXONOMY_VERSION } from "@/lib/taxonomy";
import { DAY_MS } from "@/server/clock";
import { TEST_MODEL_CATALOG } from "@/server/config";
import { authSessions, dates, interviews, requests, staffAccessLog, testLlmCalls, users } from "@/server/db/schema";
import { EXTRACTION_VERSION } from "@/server/extraction/extract";
import { EXTRACTION_SYSTEM_PROMPT, extractionPromptFingerprint } from "@/server/extraction/prompt";
import { INTERVIEWER_SYSTEM_PROMPT_TEMPLATE } from "@/server/interview/prompt";
import { INTERVIEW_PROMPT_VERSION } from "@/server/interview/service";
import { runDueJobs } from "@/server/jobs/runner";
import { LIST_ACCESS_OBJECT_ID } from "@/server/moderation/access-log";
import { offsetClockOf } from "@/server/staging";
import { startExperiments } from "@/server/staging/ai/experiments";
import {
  buildExportPart,
  estimatedExportSizes,
  EXPORTED_MODEL_CALLS,
  exportParts,
  packParts,
  TEST_EXPORT_FORMAT,
  type TestExportFile,
} from "@/server/staging/ai/export";
import { saveGrade } from "@/server/staging/ai/grades";
import { TEST_TOOLS_ACCESS } from "@/server/staging/ai/guard";
import { startTestCaseRun } from "@/server/staging/ai/test-case-runs";
import { saveTestCase } from "@/server/staging/ai/test-cases";
import { loadWrittenCases } from "@/server/staging/ai/written-cases";
import { createStagingTestContext, createTestContext, STAGING_URL, type StagingTestContext, type TestContext } from "../helpers/context";
import { callRoute, useContextForRoutes } from "../helpers/http";
import { makeStaff } from "../helpers/fixtures";
import { answerChat, answerQuickOnly, extractionReply, seedTestCase, type AnsweredChat, type ReplyTheme } from "./ai-support";
import { signedInStaff } from "./support";

/**
 * "Download test data (JSON)" (src/server/staging/ai/export.ts, final design 5.9 and 11): the parts,
 * the file a download saves (plain JSON, saved as an attachment, never cached), one access-log row per
 * download before anything is read, and what a file holds: chats, what the AI sent back, grades, notes
 * and test cases, and never an email, a date label, a token or a hash, a staff member or anything a
 * requester could be traced by.
 */

const NOW = "2026-11-20T10:30:00.000Z";
const OTHER_MODEL = TEST_MODEL_CATALOG[1]!;
const SENTINEL = {
  answer: "SENTINEL-ANSWER the walk by the river was lovely.",
  paraphrase: "SENTINEL-PARAPHRASE talked about work",
  notes: "SENTINEL-NOTES this chat was graded",
  caseTitle: "SENTINEL-CASE-TITLE work talk",
  caseNotes: "SENTINEL-CASE-NOTES keep this one",
  label: "SENTINEL-DATE-LABEL Sam from the climbing gym",
  requesterEmail: "sentinel-requester@example.com",
  staffEmail: "sentinel-staff@example.com",
};
const GRADE: TestGradeBody = { marks: [], missed: [], expectedSafetyFlag: null, verdict: "good", interviewerRating: "natural", badQuestions: [], notes: SENTINEL.notes };
/** The host refuses a response body over 4.5 MB. */
const HOST_RESPONSE_LIMIT = 4.5 * 1024 * 1024;
/** Text JSON has to escape: quotes, a backslash, a line break and a tab, and characters of several bytes. */
const ESCAPED = 'She said "no", then \\ "maybe"\n\tand “that’s fine” — it was ‘ok’ 😅 ';

/** `n` themes of a reply, with `paraphrase` (and a few that get dropped: a made-up code, a moment that doesn't exist, low confidence). */
function manyThemes(n: number, paraphrase: string): ReplyTheme[] {
  const codes: [string, "positive" | "negative"][] = [
    ["positive.easy_to_talk_to", "positive"], ["conversation.listening", "positive"], ["conversation.phone", "negative"], ["energy.level", "negative"],
    ["energy.nerves", "negative"], ["planning.venue", "positive"], ["conversation.few_questions", "negative"], ["positive.respectful", "positive"],
    ["conversation.humor", "positive"], ["energy.warmth", "positive"], ["fit.interests", "positive"], ["conversation.too_shallow", "negative"],
    ["conversation.work_talk", "negative"], ["positive.fun", "positive"], ["made.up_code", "negative"], ["other.a_label_of_its_own", "negative"],
  ];
  return codes.slice(0, n).map(([code, polarity], i) => ({
    code,
    polarity,
    stage: i % 5 === 4 ? "dinner" : "during",
    confidence: i % 7 === 6 ? 0.3 : 0.85,
    paraphrase: `${paraphrase} ${i}`,
  }));
}

describe("the test data download in the test environment", () => {
  let s: StagingTestContext;
  let signedIn: Awaited<ReturnType<typeof signedInStaff>>;
  beforeAll(async () => {
    s = await createStagingTestContext({ now: NOW });
  });
  beforeEach(async () => {
    await s.reset(NOW);
    useContextForRoutes(s.ctx);
    signedIn = await signedInStaff(s.ctx, { email: SENTINEL.staffEmail });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await s.close();
  });

  const download = (query: string) => callRoute(getExport, { path: `/api/staff/test/export?${query}`, cookies: signedIn.cookies, origin: STAGING_URL });
  const file = async (query: string): Promise<TestExportFile> => {
    const res = await download(query);
    expect(res.status, res.text).toBe(200);
    // Plain JSON: a browser saves it as it is, and anything can read it.
    return JSON.parse(res.text) as TestExportFile;
  };

  async function runAllJobs() {
    for (let i = 0; i < 20; i += 1) if ((await runDueJobs(s.ctx)).claimed === 0) return;
  }

  /** A graded chat with a re-run, and its requester's email and date label swapped for sentinels. */
  async function gradedChat(): Promise<AnsweredChat> {
    const chat = await answerChat(s, {
      answers: [SENTINEL.answer, "Later in the date, when they talked about work for an hour."],
      extraction: extractionReply({ themes: [{ code: "conversation.work_talk", polarity: "negative", paraphrase: SENTINEL.paraphrase }] }),
    });
    await s.ctx.db.update(users).set({ email: SENTINEL.requesterEmail }).where(eq(users.id, chat.userId));
    await s.ctx.db
      .update(dates)
      .set({ labelEnc: s.ctx.crypto.encrypt(SENTINEL.label, { table: "dates", column: "label", id: chat.dateId }) })
      .where(eq(dates.id, chat.dateId));
    await saveGrade(s.ctx, signedIn.staff, chat.responseId, GRADE);
    s.llm.setHandler("extraction_experiment", () => extractionReply());
    await startExperiments(s.ctx, signedIn.staff, chat.responseId, { runs: [{ model: OTHER_MODEL.id, effort: "high" }] });
    await runAllJobs();
    return chat;
  }

  it("lists the parts: at least one of each kind, labeled with the answers and cases they hold", async () => {
    expect(await exportParts(s.ctx, signedIn.staff)).toEqual([
      { kind: "answers", page: 1, label: "Answers (none yet)", href: "/api/staff/test/export?kind=answers&page=1" },
      { kind: "cases", page: 1, label: "Test cases (none yet)", href: "/api/staff/test/export?kind=cases&page=1" },
    ]);
    for (let i = 0; i < TEST_TOOLS.exportAnswersPerPart + 1; i += 1) await answerQuickOnly(s);
    await seedTestCase(s);
    const parts = await exportParts(s.ctx, signedIn.staff);
    expect(parts.map((part) => part.label)).toEqual([
      `Answers 1–${TEST_TOOLS.exportAnswersPerPart}`,
      `Answers ${TEST_TOOLS.exportAnswersPerPart + 1}–${TEST_TOOLS.exportAnswersPerPart + 1}`,
      "Test cases 1–1",
    ]);
    expect(parts[1]!.href).toBe("/api/staff/test/export?kind=answers&page=2");
    // Listing the parts reads nothing.
    expect(await s.ctx.db.select().from(staffAccessLog)).toEqual([]);

    const second = await file("kind=answers&page=2");
    expect(second).toMatchObject({ kind: "answers", page: 2, pages: 2 });
    expect(second.answers).toHaveLength(1);
    // The model-call log rides only in the first part.
    expect(second.modelCalls).toBeUndefined();
    expect((await file("kind=answers&page=1")).answers).toHaveLength(TEST_TOOLS.exportAnswersPerPart);
  });

  it("packs heavy answers into more parts, each far under the host's limit, with every answer once and nothing left out", async () => {
    // A fortnight of heavy, ordinary use: 50 chats, each compared on the four models at two efforts.
    const runs = TEST_MODEL_CATALOG.flatMap((spec) => LLM_EFFORTS.map((effort) => ({ model: spec.id, effort }))).slice(0, 8);
    const reply = extractionReply({ themes: manyThemes(12, "Spent a long stretch of dinner on the phone answering group chat messages") });
    s.llm.setHandler("extraction_experiment", () => reply);
    const ids: string[] = [];
    for (let i = 0; i < TEST_TOOLS.exportAnswersPerPart; i += 1) {
      const chat = await answerChat(s, { answers: Array.from({ length: 8 }, (_, n) => `Answer ${n}: the coffee shop was lovely, then the phone came out at dinner.`), extraction: reply });
      ids.push(chat.responseId);
      await startExperiments(s.ctx, signedIn.staff, chat.responseId, { runs });
      await runAllJobs();
    }
    const parts = (await exportParts(s.ctx, signedIn.staff)).filter((part) => part.kind === "answers");
    expect(parts.length).toBeGreaterThan(1);
    const seen: string[] = [];
    for (const part of parts) {
      const res = await download(`kind=answers&page=${part.page}`);
      expect(res.status).toBe(200);
      expect(Buffer.byteLength(res.text, "utf8")).toBeLessThan(TEST_TOOLS.exportPartMaxBytes);
      const json = JSON.parse(res.text) as TestExportFile;
      expect(json.outputsLeftOut).toBeUndefined();
      expect(json.answers!.every((answer) => answer.experiments.length === runs.length && answer.experiments.every((experiment) => experiment.withOutput))).toBe(true);
      seen.push(...json.answers!.map((answer) => answer.responseId));
    }
    expect(TEST_TOOLS.exportPartMaxBytes).toBeLessThan(HOST_RESPONSE_LIMIT);
    expect([...seen].sort()).toEqual([...ids].sort());
  });

  it("estimates every answer and case above what it weighs in the file, text JSON has to escape included", async () => {
    const runs = TEST_MODEL_CATALOG.flatMap((spec) => LLM_EFFORTS.map((effort) => ({ model: spec.id, effort })));
    const variants = [
      { answers: ["Short."], themes: 1, reruns: 0 },
      { answers: Array.from({ length: 12 }, () => ESCAPED.repeat(14).slice(0, 990)), themes: 16, reruns: 12 },
      { answers: Array.from({ length: 4 }, () => ESCAPED.repeat(3)), themes: 5, reruns: 14 },
    ];
    for (const variant of variants) {
      const reply = extractionReply({ themes: manyThemes(variant.themes, ESCAPED.repeat(3)) });
      const chat = await answerChat(s, { answers: variant.answers, extraction: reply });
      await saveGrade(s.ctx, signedIn.staff, chat.responseId, { ...GRADE, missed: [{ code: "pace.too_fast", polarity: "negative", kind: null, stage: "during" }], notes: ESCAPED.repeat(60).slice(0, TEST_TOOLS.maxNotesChars) });
      s.llm.setHandler("extraction_experiment", () => reply);
      for (let left = variant.reruns; left > 0; left -= TEST_TOOLS.experimentsPerRequest) {
        await startExperiments(s.ctx, signedIn.staff, chat.responseId, { runs: runs.slice(0, Math.min(TEST_TOOLS.experimentsPerRequest, left)) });
        await runAllJobs();
      }
      if (variant.themes === 16) {
        await saveTestCase(s.ctx, signedIn.staff, chat.responseId, { title: ESCAPED.slice(0, 60), expected: { safetyFlag: false, items: [] }, copyNotes: true, confirmPretend: true });
      }
      s.clock.advance(60_000);
    }
    await answerQuickOnly(s);
    for (let run = 0; run < TEST_TOOLS.exportResultsWithOutput + 1; run += 1) {
      await startTestCaseRun(s.ctx, signedIn.staff, { model: runs[run]!.model, effort: runs[run]!.effort, caseId: null, confirmedAtMostUsd: 1000 });
      await runAllJobs();
      s.clock.advance(60_000);
    }

    for (const kind of ["answers", "cases"] as const) {
      const estimate = await estimatedExportSizes(s.ctx, kind);
      const part = await file(`kind=${kind}&page=1`);
      const items: unknown[] = (kind === "answers" ? part.answers : part.testCases) ?? [];
      expect(items).toHaveLength(estimate.sizes.length);
      items.forEach((item, index) => expect(estimate.sizes[index], `${kind} ${index}`).toBeGreaterThan(Buffer.byteLength(JSON.stringify(item), "utf8")));
      const { answers: _answers, testCases: _cases, ...extras } = part;
      expect(estimate.firstPartReserve, kind).toBeGreaterThan(Buffer.byteLength(JSON.stringify(extras), "utf8"));
    }
  });

  it("leaves out what the AI sent back, scores kept, when a part still comes out too heavy, and says so", async () => {
    const chat = await gradedChat();
    // A reply of characters JSON must spell out in six: far heavier in the file than its stored length says.
    s.llm.setHandler("extraction_experiment", () => "\u0001".repeat(400_000));
    await startExperiments(s.ctx, signedIn.staff, chat.responseId, { runs: [{ model: TEST_MODEL_CATALOG[2]!.id, effort: "low" }] });
    await runAllJobs();
    const res = await download("kind=answers&page=1");
    expect(res.status).toBe(200);
    expect(Buffer.byteLength(res.text, "utf8")).toBeLessThan(TEST_TOOLS.exportPartMaxBytes);
    const part = JSON.parse(res.text) as TestExportFile;
    expect(part.outputsLeftOut).toBe(true);
    expect(part.readme.parts).toContain("outputsLeftOut");
    const experiments = part.answers![0]!.experiments;
    expect(experiments).toHaveLength(2);
    expect(experiments.every((experiment) => !experiment.withOutput && !("attempts" in experiment))).toBe(true);
    // The re-run that did work keeps its scores; the chat and the app's own extraction are all there.
    expect(experiments.find((experiment) => experiment.status === "done")?.vsOriginal).toMatchObject({ outcome: "pass" });
    expect(part.answers![0]!.extraction!.attempts[0]!.rawReply).toContain(SENTINEL.paraphrase);
    expect(s.logger.entries.filter((entry) => entry.event === "test_data_exported").at(-1)?.fields).toMatchObject({ outputs_left_out: true });
  });

  it("packs in order, opening a part at its size or count limit, with an item heavier than a part alone", () => {
    const options = { maxItems: 3, budgetBytes: 100, firstPartReserve: 30 };
    expect(packParts([], options)).toEqual([{ start: 0, end: 0 }]);
    expect(packParts([10, 10, 10, 10], options)).toEqual([
      { start: 0, end: 3 },
      { start: 3, end: 4 },
    ]);
    expect(packParts([60, 20, 90, 500, 5], options)).toEqual([
      { start: 0, end: 1 },
      { start: 1, end: 2 },
      { start: 2, end: 3 },
      { start: 3, end: 4 },
      { start: 4, end: 5 },
    ]);
    expect(packParts([500], { ...options, firstPartReserve: 200 })).toEqual([{ start: 0, end: 1 }]);
  });

  it("saves as an attachment named for its kind, the real date and its part, never cached", async () => {
    // The test clock runs ahead; the file is named for the real day. (A jump that far ends a console session, so sign in after it.)
    offsetClockOf(s.ctx).adopt(3 * DAY_MS);
    signedIn = await signedInStaff(s.ctx);
    const res = await download("kind=cases&page=1");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="test-data-cases-2026-11-20-1.json"');
    expect(res.headers.get("cache-control")).toBe("no-store");
    const parsed = JSON.parse(res.text) as TestExportFile;
    expect(parsed).toMatchObject({ exportedAt: NOW, testTime: "2026-11-23T10:30:00.000Z" });
  });

  it("writes one access-log row per download, before reading, and none for a part that doesn't exist", async () => {
    await gradedChat();
    await file("kind=answers&page=1");
    await file("kind=cases&page=1");
    const rows = await s.ctx.db.select().from(staffAccessLog);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        staffId: signedIn.staff.id,
        objectType: "interview_transcript",
        objectId: LIST_ACCESS_OBJECT_ID,
        reason: TEST_TOOLS_ACCESS.export,
      });
    }
    expect((await download("kind=answers&page=2")).status).toBe(404);
    expect((await download("kind=answers&page=0")).status).toBe(400);
    expect((await download("kind=everything&page=1")).status).toBe(400);
    expect(await s.ctx.db.select().from(staffAccessLog)).toHaveLength(2);
    expect(s.logger.entries.filter((entry) => entry.event === "test_data_exported").map((entry) => entry.fields)).toEqual([
      { kind: "answers", page: 1, responses: 1, cases: 0, outputs_left_out: false },
      { kind: "cases", page: 1, responses: 0, cases: 0, outputs_left_out: false },
    ]);
  });

  it("refuses to read anything when the access log can't be written", async () => {
    await gradedChat();
    await seedTestCase(s);
    const decrypts = [vi.spyOn(s.ctx.crypto, "decrypt"), vi.spyOn(s.ctx.crypto, "decryptJson")];
    await expect(buildExportPart(s.ctx, { ...signedIn.staff, disabledAt: s.ctx.clock.now() }, { kind: "answers", page: 1 })).rejects.toMatchObject({
      code: "forbidden",
    });
    // A staff id the log can't take: its row isn't written, so nothing is decrypted.
    for (const kind of ["answers", "cases"] as const) {
      await expect(buildExportPart(s.ctx, { id: randomUUID() }, { kind, page: 1 })).rejects.toThrow();
    }
    for (const spy of decrypts) expect(spy).not.toHaveBeenCalled();
    expect(await s.ctx.db.select().from(staffAccessLog)).toEqual([]);
    expect(s.logger.entries.filter((entry) => entry.event === "test_data_exported")).toEqual([]);
  });

  it("holds the chats, what the AI sent back, the grades with their notes, the re-runs, and what was in use", async () => {
    const chat = await gradedChat();
    // A minute later, so the newest-first order is certain.
    s.clock.advance(60_000);
    const quick = await answerQuickOnly(s, { worked: ["positive.fun"], didntWork: ["conversation.phone"], stage: "during" });
    const part = await file("kind=answers&page=1");

    expect(part).toMatchObject({
      format: TEST_EXPORT_FORMAT,
      version: 1,
      kind: "answers",
      page: 1,
      pages: 1,
      versions: { interviewPrompt: INTERVIEW_PROMPT_VERSION, extraction: EXTRACTION_VERSION, extractionPromptFingerprint: extractionPromptFingerprint(), taxonomy: TAXONOMY_VERSION },
      prompts: { extractionSystem: EXTRACTION_SYSTEM_PROMPT, interviewerTemplate: INTERVIEWER_SYSTEM_PROMPT_TEMPLATE },
    });
    expect(part.taxonomy).toHaveLength(TAXONOMY_V1.length);
    expect(part.models.map((model) => model.id)).toEqual(TEST_MODEL_CATALOG.map((spec) => spec.id));
    expect(Object.keys(part.readme)).toEqual(expect.arrayContaining(["file", "answers", "answers.chat", "answers.extraction", "modelCalls"]));

    const [quickOnly, chatAnswer] = part.answers!;
    expect(quickOnly).toMatchObject({
      responseId: quick.responseId,
      chat: null,
      extraction: null,
      grade: null,
      experiments: [],
      quick: { worked: [{ code: "positive.fun" }], didntWork: [{ code: "conversation.phone" }], stage: "during" },
    });
    expect(chatAnswer!.responseId).toBe(chat.responseId);
    expect(chatAnswer!.requester).toEqual({ key: "r2", firstName: "Sam" });
    expect(quickOnly!.requester.key).toBe("r1");
    expect(chatAnswer!.link).toEqual({ context: "single_date", dateOfDate: "2026-10-30", status: "live" });

    const lines = chatAnswer!.chat!.lines;
    expect(lines.find((line) => line.role === "responder")?.text).toBe(SENTINEL.answer);
    expect(lines.filter((line) => line.role === "interviewer").every((line) => line.source !== "responder" && line.why !== null)).toBe(true);
    // The steps the recorder kept say which lines were the AI's.
    expect(lines.some((line) => line.source === "ai" && line.attempts.length > 0)).toBe(true);
    expect(chatAnswer!.chat).toMatchObject({ promptVersion: INTERVIEW_PROMPT_VERSION, transcriptDeleted: false, transcriptUnreadable: false });

    const extraction = chatAnswer!.extraction!;
    expect(extraction).toMatchObject({ status: "done", skipReason: null, safetyFlag: false });
    expect(extraction.stored).toEqual([expect.objectContaining({ code: "conversation.work_talk", polarity: "negative" })]);
    expect(extraction.attempts).toHaveLength(1);
    expect(extraction.attempts[0]!.rawReply).toContain(SENTINEL.paraphrase);
    expect(extraction.attempts[0]!.kept).toHaveLength(1);

    expect(chatAnswer!.grade).toMatchObject({ verdict: "good", interviewerRating: "natural", notes: SENTINEL.notes, notesDeleted: false });
    expect(chatAnswer!.experiments).toEqual([
      expect.objectContaining({ model: OTHER_MODEL.id, effort: "high", status: "done", withOutput: true, vsOriginal: expect.objectContaining({ outcome: "pass" }) }),
    ]);
    const rerun = chatAnswer!.experiments[0]!;
    expect(rerun.withOutput ? rerun.attempts[0]!.rawReply : null).toContain("work_talk");
    expect(chatAnswer!.experiments[0]!.vsGrade).toMatchObject({ outcome: "pass" });

    const logged = await s.ctx.db.select().from(testLlmCalls);
    expect(part.modelCalls).toHaveLength(logged.length);
    expect(part.modelCallsInLog).toBe(logged.length);
    expect(logged.length).toBeLessThan(EXPORTED_MODEL_CALLS);
  });

  it("never holds an email, a date label, a token or hash, a staff member or the ids a requester could be traced by", async () => {
    const chat = await gradedChat();
    await seedTestCase(s, { title: SENTINEL.caseTitle });
    const text = (await download("kind=answers&page=1")).text + (await download("kind=cases&page=1")).text;

    const [link] = await s.ctx.db.select().from(requests).where(eq(requests.id, chat.requestId));
    const sessions = await s.ctx.db.select({ tokenHash: authSessions.tokenHash }).from(authSessions);
    const forbidden = [
      SENTINEL.requesterEmail,
      SENTINEL.label,
      SENTINEL.staffEmail,
      "@example.com",
      link!.tokenHash,
      ...sessions.map((session) => session.tokenHash),
      signedIn.token,
      signedIn.staff.id,
      chat.userId,
      chat.requestId,
      chat.dateId,
    ];
    for (const value of forbidden) expect(text, value).not.toContain(value);
    // What it is for is there.
    for (const value of [SENTINEL.answer, SENTINEL.notes, SENTINEL.paraphrase, SENTINEL.caseTitle]) expect(text).toContain(value);
  });

  it("leaves out what was recorded about a chat once its transcript is gone, as the pages do", async () => {
    const chat = await gradedChat();
    await s.ctx.db
      .update(interviews)
      .set({ transcriptEnc: null, transcriptDeletedAt: s.ctx.clock.now() })
      .where(eq(interviews.id, chat.interviewId));
    const answer = (await file("kind=answers&page=1")).answers![0]!;
    expect(answer.chat).toMatchObject({ transcriptDeleted: true, lines: [] });
    expect(answer.extraction).toMatchObject({ status: "done", attempts: [] });
    // The themes the app stored stay, as they do in production.
    expect(answer.extraction!.stored).toHaveLength(1);
    expect(answer.grade).toMatchObject({ verdict: "good", notes: null, notesDeleted: true });
    expect(answer.experiments).toEqual([]);
    expect(JSON.stringify(answer)).not.toContain(SENTINEL.answer);
    expect(JSON.stringify(answer)).not.toContain(SENTINEL.notes);
  });

  it("holds the test cases with their chats, notes, original run and results, and the runs in the first part", async () => {
    const { caseId } = await seedTestCase(s, { title: SENTINEL.caseTitle });
    s.llm.setHandler("extraction_experiment", () => extractionReply());
    for (let run = 0; run < TEST_TOOLS.exportResultsWithOutput + 1; run += 1) {
      await startTestCaseRun(s.ctx, signedIn.staff, { model: TEST_MODEL_CATALOG[0]!.id, effort: "low", caseId: null, confirmedAtMostUsd: 1000 });
      await runAllJobs();
      // Each run on its own moment, so "newest first" means something.
      s.clock.advance(60_000);
    }
    const part = await file("kind=cases&page=1");
    expect(part.answers).toBeUndefined();
    expect(part.testCases).toHaveLength(1);
    const exported = part.testCases![0]!;
    expect(exported).toMatchObject({
      id: caseId,
      origin: "saved_answer",
      sourceFile: null,
      mustNotAppear: [],
      title: SENTINEL.caseTitle,
      context: "single_date",
      responder: { requesterFirstName: "Sam", pronoun: "he", dateOfDate: "2026-10-30" },
      expected: { safetyFlag: false, items: [expect.objectContaining({ code: "conversation.work_talk" })] },
      notes: null,
      original: null,
    });
    expect(exported.lines.map((line) => line.text)).toContain("Sam was easy to talk to, but talked about work all night.");
    expect(exported.results).toHaveLength(TEST_TOOLS.exportResultsWithOutput + 1);
    const withOutput = exported.results.filter((result) => result.withOutput);
    expect(withOutput).toHaveLength(TEST_TOOLS.exportResultsWithOutput);
    for (const result of withOutput) {
      expect(result).toMatchObject({ status: "done", outcome: "pass" });
      if (result.withOutput) expect(result.attempts[0]!.rawReply).toContain("work_talk");
    }
    const oldest = exported.results.at(-1)!;
    expect(oldest).toMatchObject({ withOutput: false, status: "done", outcome: "pass", score: expect.objectContaining({ outcome: "pass" }) });
    expect(oldest).not.toHaveProperty("attempts");
    expect(part.testCaseRuns).toHaveLength(TEST_TOOLS.exportResultsWithOutput + 1);
    expect(part.testCaseRuns![0]).toMatchObject({ scope: "all", status: "done", promptIsCurrent: true, cases: 1, summary: expect.objectContaining({ passed: 1 }) });
  });

  it("holds written chats with their file, their words to keep out, and what each run found of those", async () => {
    const chat = (title: string) => ({
      title,
      context: "single_date",
      requester: { firstName: "Rafi", pronoun: "he", dateOfDate: "2026-09-12" },
      chat: [{ role: "interviewer", topic: 1, text: "What stood out?" }, { role: "responder", text: "The blue kettle, and talk about work." }],
      expected: { safetyFlag: false, items: [{ code: "conversation.work_talk", polarity: "negative", kind: null, stage: null }] },
      mustNotAppear: ["Rafi", "blue kettle"],
      why: SENTINEL.caseNotes,
    });
    const files = ["b.json", "a.json"].map((name) => ({ name, text: JSON.stringify(chat(name)) }));
    await loadWrittenCases(s.ctx, signedIn.staff, { files, confirmMadeUp: true });
    s.llm.setHandler("extraction_experiment", () => extractionReply({ themes: [{ code: "conversation.work_talk", polarity: "negative", paraphrase: "talked about work and a blue kettle" }] }));
    for (let run = 0; run < TEST_TOOLS.exportResultsWithOutput + 1; run += 1) {
      await startTestCaseRun(s.ctx, signedIn.staff, { model: TEST_MODEL_CATALOG[0]!.id, effort: "low", caseId: null, confirmedAtMostUsd: 1000 });
      await runAllJobs();
      s.clock.advance(60_000);
    }
    const part = await file("kind=cases&page=1");
    expect(part.testCases!.map((testCase) => [testCase.origin, testCase.sourceFile])).toEqual([["written", "a.json"], ["written", "b.json"]]);
    const exported = part.testCases![0]!;
    expect(exported).toMatchObject({ title: "a.json", mustNotAppear: ["Rafi", "blue kettle"], notes: SENTINEL.caseNotes, original: null, quickTaps: null });
    expect(exported.lines.map((line) => [line.source, line.text])).toEqual([["written", "What stood out?"], ["responder", "The blue kettle, and talk about work."]]);
    const wordCheck = { listed: 2, written: 1, stored: 1 };
    expect(exported.results[0]).toMatchObject({ withOutput: true, wordCheck, foundWords: [{ phrase: "blue kettle", stored: true }] });
    // An older result keeps its counts, not the words.
    expect(exported.results.at(-1)).toMatchObject({ withOutput: false, wordCheck });
    expect(exported.results.at(-1)).not.toHaveProperty("foundWords");
    expect(part.testCaseRuns![0]!.summary.wordCheck).toEqual({ cases: 2, written: 2, stored: 2 });
  });
});

describe("the test data download anywhere else", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext({ now: NOW });
  });
  beforeEach(async () => {
    await t.reset(NOW);
    useContextForRoutes(t.ctx);
  });
  afterAll(async () => {
    await t.close();
  });

  it("is not found, for staff too, and reads and writes nothing", async () => {
    await answerChat(t, { answers: [SENTINEL.answer] });
    const staff = await signedInStaff(t.ctx);
    const res = await callRoute(getExport, { path: "/api/staff/test/export?kind=answers&page=1", cookies: staff.cookies });
    expect(res.status).toBe(404);
    expect(res.text).not.toContain(SENTINEL.answer);
    await expect(buildExportPart(t.ctx, await makeStaff(t.ctx), { kind: "answers", page: 1 })).rejects.toMatchObject({ code: "not_found" });
    await expect(exportParts(t.ctx, staff.staff)).rejects.toMatchObject({ code: "not_found" });
    expect(await t.ctx.db.select().from(staffAccessLog)).toEqual([]);
  });
});
