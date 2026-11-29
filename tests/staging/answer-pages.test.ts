import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { eq } from "drizzle-orm";
import { STAFF_SESSION_COOKIE } from "@/server/auth";
import { TEST_MODEL_CATALOG } from "@/server/config";
import { setAppContext } from "@/server/context";
import { interviews, responses, staffAccessLog, themeItems } from "@/server/db/schema";
import { endInterview, startInterview, submitAnswer } from "@/server/interview/service";
import { runDueJobs } from "@/server/jobs/runner";
import type { FakeHandler } from "@/server/llm/fake";
import { startExperiments } from "@/server/staging/ai/experiments";
import { saveGrade } from "@/server/staging/ai/grades";
import type { TestChatLine, TestExperimentView, TestScore } from "@/lib/contracts";
import { KIND_WORDS, REJECTED_REPLIES_HEADING } from "@/app/staff/test/_components/ai/plain-words";
import type { Kind } from "@/lib/domain";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { answerChat, answerQuickOnly, extractionReply, interviewerReply, makeChatLink, scriptedInterviewer } from "./ai-support";
import { signedInStaff } from "./support";

/**
 * The answers inspector's pages (/staff/test/answers and /staff/test/answers/[responseId]): their
 * copy, every empty state, what the model and responder wrote rendered as text only, the access-log
 * row the answer page writes, the sign-in redirect that comes back, and a plain 404 anywhere but the
 * test environment. The pages read cookies through next/headers, stood in for here.
 */

const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined) }),
  headers: async () => new Headers(),
}));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: () => {}, replace: () => {} }),
}));

const { default: AnswersPage } = await import("@/app/staff/test/answers/page.staging");
const { default: AnswerPage } = await import("@/app/staff/test/answers/[responseId]/page.staging");
const { ChatLines } = await import("@/app/staff/test/answers/[responseId]/_components/ChatLines");
const { bodyOf, saveStateAfterChange, saveStateText } = await import("@/app/staff/test/answers/[responseId]/_components/GradeProvider");
const { agreementText, ComparisonTable } = await import("@/app/staff/test/answers/[responseId]/_components/ComparisonTable");
const { gradingSummaryText } = await import("@/app/staff/test/answers/_components/GradingSummary");

/** The HTML a server would send, with React's comment markers removed. */
function html(element: ReactElement): string {
  return renderToString(element).replace(/<!-- -->/g, "");
}

const list = async (query: Record<string, string> = {}) => html(await AnswersPage({ searchParams: Promise.resolve(query) }));
const answer = async (responseId: string) => html(await AnswerPage({ params: Promise.resolve({ responseId }) }));
const OTHER = TEST_MODEL_CATALOG.find((spec) => spec.id !== TEST_MODEL_CATALOG[0]!.id)!;
const HOSTILE = "<b>bold</b><script>alert(1)</script>";

describe("a re-run beside the original", () => {
  const theme = (code: string) => ({ code, polarity: "negative" as const, kind: "fixable" as const, stage: "during" as const });
  const score = (fields: Partial<TestScore>): TestScore => ({
    outcome: "fail",
    matched: 0,
    missing: 0,
    extra: 0,
    stageMismatches: 0,
    kindMismatches: 0,
    agreement: 1,
    precision: null,
    recall: null,
    itemsScored: true,
    safety: { expected: false, actual: false, result: "correct" },
    detail: { matched: [], missing: [], extra: [] },
    ...fields,
  });
  const experiment = (vsOriginal: TestScore): TestExperimentView => ({
    id: randomUUID(),
    batchId: randomUUID(),
    model: OTHER.id,
    modelLabel: OTHER.label,
    effort: "low",
    status: "done",
    waiting: null,
    failure: null,
    configProblem: null,
    createdAt: "2026-11-20T10:00:00.000Z",
    finishedAt: "2026-11-20T10:01:00.000Z",
    attempts: [],
    vsOriginal,
    vsGrade: null,
    cost: { usd: 0.01, approximate: false },
    latencyMs: 900,
  });
  const original = { label: "This answer", usable: null, cost: null, latencyMs: null };
  const table = (vsOriginal: TestScore) => html(createElement(ComparisonTable, { original, experiment: experiment(vsOriginal), originalVsGrade: null }));

  it("lists no themes when a safety flag meant they weren't compared, so the table can't say otherwise", () => {
    const flagged = score({
      itemsScored: false,
      missing: 2,
      agreement: 0,
      safety: { expected: false, actual: true, result: "false_alarm" },
      detail: { matched: [], missing: [theme("conversation.work_talk"), theme("conversation.phone")], extra: [] },
    });
    const page = table(flagged);
    expect(page).toContain("The re-run flagged a safety concern, so nothing from it would be kept: the themes weren&#x27;t compared.");
    expect(page).not.toContain("Only the original");
    expect(page).not.toContain("Not found");
    expect(page).not.toContain("Talked about work a lot");
  });

  it("says neither run kept a theme rather than agreeing on 0 of 0", () => {
    expect(agreementText(score({}))).toBe("Neither run kept any theme.");
    expect(table(score({}))).not.toContain("0 of 0");
    expect(agreementText(score({ matched: 1, missing: 1, agreement: 0.5 }))).toBe("Agrees on 1 of 2 themes (50%).");
  });
});

describe("the grading's save status", () => {
  it("says a change waiting for the notes' pause isn't saved yet, until its save starts", () => {
    // Typing in the notes after a save: not saved yet, until the pause sends it.
    expect(saveStateAfterChange({ kind: "saved" }, true)).toEqual({ kind: "unsaved" });
    expect(saveStateAfterChange({ kind: "idle" }, true)).toEqual({ kind: "unsaved" });
    expect(saveStateAfterChange({ kind: "error", message: "Offline." }, true)).toEqual({ kind: "unsaved" });
    // A save under way sends it too, so it stays "Saving…".
    expect(saveStateAfterChange({ kind: "saving" }, true)).toEqual({ kind: "saving" });
    // A mark is sent at once: its save says "Saving…" itself.
    expect(saveStateAfterChange({ kind: "saved" }, false)).toEqual({ kind: "saved" });
    expect(saveStateText({ kind: "unsaved" })).toBe("Not saved yet…");
    expect(saveStateText({ kind: "saved" })).toBe("Saved");
    expect(saveStateText({ kind: "saving" })).toBe("Saving…");
    expect(saveStateText({ kind: "idle" })).toBe("Everything you mark here is saved as you go.");
  });
});

describe("the answers inspector's pages in the test environment", () => {
  let s: StagingTestContext;
  beforeAll(async () => {
    s = await createStagingTestContext();
  });
  beforeEach(async () => {
    await s.reset();
    setAppContext(s.ctx);
    jar.clear();
  });
  afterEach(() => {
    jar.clear();
  });
  afterAll(async () => {
    setAppContext(undefined);
    await s.close();
  });

  async function signIn() {
    const signedIn = await signedInStaff(s.ctx);
    jar.set(STAFF_SESSION_COOKIE, signedIn.token);
    return signedIn.staff;
  }

  it("lists the answers with the grading so far, the filters and the test environment's sections", async () => {
    await signIn();
    const chat = await answerChat(s);
    await answerQuickOnly(s);
    const page = await list();
    for (const text of [
      "Answers",
      "Every answer to a test link, newest first: what was tapped, the chat, and what the AI made of it.",
      "Graded 0 of 1 chat.",
      "All",
      "With a chat",
      "To grade",
      "Needs a look",
      "Sam&#x27;s link · date on Oct 30, 2026",
      "Chat, 3 answers · 1 theme kept",
      "Quick option only: 2 taps",
      "Not graded",
      "Chat deletes in 14 days",
      "Test panel",
      "Test cases",
    ]) {
      expect(page, text).toContain(text);
    }
    expect(page).toContain(`href="/staff/test/answers/${chat.responseId}"`);
    expect(page).toContain('href="/staff/test/answers?filter=to_grade"');
    expect(page).not.toContain("Older answers");
    // The list reads no chat: nothing anyone wrote, and no access-log row.
    expect(page).not.toContain("river");
    expect(await s.ctx.db.select().from(staffAccessLog)).toEqual([]);
  });

  it("says when there are no answers yet, or none that match, and pages back to the newest", async () => {
    await signIn();
    expect(await list()).toContain(
      "No answers yet. As a pretend requester, make a link, then answer it from a private window. Answers show up here as soon as they&#x27;re sent.",
    );
    expect(await list()).toContain("No chats yet, so nothing to grade.");
    await answerQuickOnly(s);
    expect(await list({ filter: "to_grade" })).toContain("No answers match this filter.");
    for (let i = 0; i < 25; i += 1) await answerQuickOnly(s);
    const first = await list();
    expect(first).toContain("Older answers");
    const next = /href="\/staff\/test\/answers\?before=([^"]+)"/.exec(first)?.[1];
    expect(next).toBeTruthy();
    expect(await list({ before: next! })).toContain("Back to the newest");
  });

  it("shows an answer in full, writing the access-log row first", async () => {
    const staff = await signIn();
    let calls = 0;
    const interviewer: FakeHandler = (request, index) =>
      ++calls === 1 ? interviewerReply({ message: "Was it fun? Did you laugh?", topic: 2 }) : scriptedInterviewer(request, index);
    const chat = await answerChat(s, {
      interviewer,
      answers: ["The walk by the river was lovely.", "Then they talked about work.", "That was it."],
      extraction: extractionReply({ themes: [{ code: "conversation.work_talk", polarity: "negative" }, { code: "made.up_code", polarity: "negative" }] }),
    });
    s.llm.setHandler("extraction_experiment", () => extractionReply({ themes: [{ code: "conversation.work_talk", polarity: "negative", stage: "goodbye" }] }));
    await startExperiments(s.ctx, staff, chat.responseId, { runs: [{ model: OTHER.id, effort: "high" }] });
    await runDueJobs(s.ctx);

    const page = await answer(chat.responseId);
    for (const text of [
      "Answer to Sam&#x27;s link · date on Oct 30, 2026",
      "One date, no second date",
      "(test time)",
      "This chat is deleted in about 14 days (14 days of real time after it ended). Save it as a test case to keep it.",
      "Save as a test case →",
      "Try another model ↓",
      "What they tapped",
      "They didn&#x27;t use the quick option.",
      "The chat",
      "4 questions: 3 by the AI, 1 from the script",
      "The first question always comes from the script.",
      "Written by the AI.",
      REJECTED_REPLIES_HEADING,
      "Was it fun? Did you laugh?",
      "Not used: it asked more than one question.",
      "Bad question",
      "What the AI pulled out",
      "Done: 1 theme kept, 1 dropped. Attempt 1 of 2",
      "No safety concern flagged.",
      "Kept themes",
      "Talked about work a lot",
      "The AI&#x27;s summary (internal only): Talked about work for much of the date",
      "Correct",
      "Partly",
      "Dropped themes",
      "Not a theme in the list.",
      "It should have been kept as…",
      "Did the AI miss anything?",
      "+ Add a theme it missed",
      "Should this chat have been flagged as a safety concern?",
      "How good was what the AI pulled out?",
      "How did the interviewer come across?",
      "Notes for yourself (encrypted; deleted with the chat unless you copy them into a test case)",
      "How the AI got there",
      "Latest run:",
      "current prompt",
      "Show what the AI sent back",
      "Try another model",
      "Never changes this answer&#x27;s themes or any report.",
      `Compare all ${TEST_MODEL_CATALOG.length} models at this effort`,
      `${OTHER.label} · High (most thorough)`,
      "Same in both",
    ]) {
      expect(page, text).toContain(text);
    }
    expect(page).toContain(`href="/staff/test/answers/${chat.responseId}/save"`);
    expect(page).toContain('id="try-another-model"');
    expect(page).toContain("Agrees on 1 of 1 theme (100%).");
    expect(page).toContain("Another “when”");
    expect(await s.ctx.db.select().from(staffAccessLog)).toEqual([expect.objectContaining({ objectId: chat.interviewId, staffId: staff.id })]);
  });

  it("shows a saved correction's type and 'when', which the theme's own name doesn't say", async () => {
    const staff = await signIn();
    const chat = await answerChat(s, {
      extraction: extractionReply({ themes: [{ code: "energy.level", polarity: "negative", stage: "during" }, { code: "conversation.work_talk", polarity: "negative" }] }),
    });
    const items = await s.ctx.db.select().from(themeItems).where(eq(themeItems.interviewId, chat.interviewId));
    const low = items.find((item) => item.code === "energy.level")!;
    const work = items.find((item) => item.code === "conversation.work_talk")!;
    await saveGrade(s.ctx, staff, chat.responseId, {
      marks: [
        // The usual Partly: the right theme at another moment; the type is left to what was stored.
        { themeItemId: low.id, mark: "partly", shouldBe: { code: "energy.level", polarity: "negative", stage: "first_impression" } },
        { themeItemId: work.id, mark: "wrong", shouldBe: { code: "conversation.phone", polarity: "negative" } },
      ],
      missed: [],
      expectedSafetyFlag: null,
      verdict: null,
      interviewerRating: null,
      badQuestions: [],
      notes: null,
    });
    const page = await answer(chat.responseId);
    expect(page).toContain(`Type: ${KIND_WORDS[low.kind as Kind]} (as stored) · When: First impression`);
    expect(page).toContain("Type: Don&#x27;t check · When: Don&#x27;t check");
  });

  it("renders what the responder and the model wrote as text, never as HTML", async () => {
    const staff = await signIn();
    const chat = await answerChat(s, {
      answers: [`My answer ${HOSTILE}`],
      extraction: extractionReply({ themes: [{ code: "conversation.work_talk", polarity: "negative", paraphrase: `Summary ${HOSTILE}` }] }),
    });
    await saveGrade(s.ctx, staff, chat.responseId, {
      marks: [],
      missed: [],
      expectedSafetyFlag: null,
      verdict: null,
      interviewerRating: null,
      badQuestions: [],
      notes: `Notes ${HOSTILE}`,
    });
    const page = await answer(chat.responseId);
    expect(page).not.toContain("<script>alert(1)</script>");
    expect(page).not.toContain("<b>bold</b>");
    expect(page).toContain("&lt;b&gt;bold&lt;/b&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("says what there is for a quick-only answer, a chat still going and a deleted chat", async () => {
    await signIn();
    const quick = await answerQuickOnly(s, { worked: ["positive.fun"], didntWork: [], stage: "during" });
    const quickPage = await answer(quick.responseId);
    for (const text of [
      "Fun to be with",
      "When: During the date",
      "Taps go straight in as themes; no AI is involved.",
      "No chat: they used the quick option only.",
      "No chat, so the AI had nothing to read.",
      "No chat to save as a test case: they used the quick option only.",
    ]) {
      expect(quickPage, text).toContain(text);
    }
    expect(quickPage).not.toContain("Try another model");
    expect(quickPage).not.toContain("Grade the chat once it has ended.");

    const link = await makeChatLink(s);
    s.llm.setHandler("interview_turn", scriptedInterviewer);
    await startInterview(s.ctx, link.participants);
    await submitAnswer(s.ctx, link.participants, "Still answering.");
    const [open] = await s.ctx.db.select().from(interviews).where(eq(interviews.requestId, link.requestId));
    const openPage = await answer(open!.responseId);
    for (const text of [
      "Chat in progress.",
      "The chat is still going: its themes are read once it ends.",
      "Grade the chat once it has ended.",
      "The chat hasn&#x27;t ended yet, so it can&#x27;t be saved as a test case.",
      "This chat can be re-run once it has ended.",
    ]) {
      expect(openPage, text).toContain(text);
    }
    expect(openPage).not.toContain("Did the AI miss anything?");

    const chat = await answerChat(s);
    await s.ctx.db.update(interviews).set({ transcriptEnc: null, transcriptDeletedAt: s.ctx.clock.now(), transcriptPurgeAfter: null }).where(eq(interviews.id, chat.interviewId));
    const gonePage = await answer(chat.responseId);
    for (const text of [
      "only its themes are left.",
      "Its themes stay; the AI&#x27;s raw replies and dropped themes went with it.",
      "Deleted with the chat: what the AI sent back goes with the transcript.",
      "This chat&#x27;s transcript is gone, so it can&#x27;t be re-run. Save chats you want to keep as test cases.",
      "This chat was deleted, so notes can&#x27;t be kept for it.",
    ]) {
      expect(gonePage, text).toContain(text);
    }
  });

  it("says why an answer doesn't count: a second device, or a safety concern raised on its link", async () => {
    await signIn();
    const chat = await answerChat(s);
    const shadowId = randomUUID();
    await s.ctx.db.insert(responses).values({ id: shadowId, requestId: chat.requestId, userId: chat.userId, isShadow: true, createdAt: s.ctx.clock.now() });
    const participants = { ...chat.participants, responseId: shadowId };
    s.llm.setHandler("interview_turn", scriptedInterviewer);
    await startInterview(s.ctx, participants);
    await submitAnswer(s.ctx, participants, "From another phone.");
    await endInterview(s.ctx, participants);

    const shadowPage = await answer(shadowId);
    for (const text of [
      "Second device: never counted",
      "Not counted: answered from a second device; its chat is deleted when it ends.",
      "The chat was deleted when it ended, as a second device&#x27;s chat always is.",
      "Answered from a second device: never pooled, so never coded.",
    ]) {
      expect(shadowPage, text).toContain(text);
    }
    // Nothing read the chat, so nothing says what a reading found.
    expect(shadowPage).not.toContain("No safety concern flagged.");

    // A safety report through the link keeps the pooled answer out too, though its own chat raised nothing.
    await s.ctx.db.update(responses).set({ excludedReason: "safety" }).where(eq(responses.id, chat.responseId));
    const reported = await answer(chat.responseId);
    expect(reported).toContain("Kept out of reports: a safety concern was raised on this link; it&#x27;s with moderation.");
    expect(reported).not.toContain("Counted:");
  });

  it("is a 404 for an answer that doesn't exist, or an id that isn't one", async () => {
    await signIn();
    for (const responseId of [randomUUID(), "not-an-id"]) {
      await expect(answer(responseId)).rejects.toMatchObject({ digest: expect.stringContaining("404") });
    }
  });

  it("sends a signed-out visitor to the staff sign-in page, to come back to the same page afterwards", async () => {
    const chat = await answerChat(s);
    await expect(list()).rejects.toMatchObject({ digest: expect.stringMatching(/^NEXT_REDIRECT;replace;\/staff\/login\?next=%2Fstaff%2Ftest%2Fanswers;/) });
    await expect(answer(chat.responseId)).rejects.toMatchObject({
      digest: expect.stringMatching(new RegExp(`^NEXT_REDIRECT;replace;/staff/login\\?next=%2Fstaff%2Ftest%2Fanswers%2F${chat.responseId};`)),
    });
    expect(await s.ctx.db.select().from(staffAccessLog)).toEqual([]);
  });
});

describe("the answers inspector's pages anywhere else", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset();
    setAppContext(t.ctx);
    jar.clear();
  });
  afterAll(async () => {
    setAppContext(undefined);
    await t.close();
  });

  it("are a plain 404 for everyone, staff included, and read nothing", async () => {
    const chat = await answerChat(t);
    await expect(list()).rejects.toMatchObject({ digest: expect.stringContaining("404") });
    await expect(answer(chat.responseId)).rejects.toMatchObject({ digest: expect.stringContaining("404") });
    const { token } = await signedInStaff(t.ctx);
    jar.set(STAFF_SESSION_COOKIE, token);
    await expect(list()).rejects.toMatchObject({ digest: expect.stringContaining("404") });
    await expect(answer(chat.responseId)).rejects.toMatchObject({ digest: expect.stringContaining("404") });
    expect(await t.ctx.db.select().from(staffAccessLog)).toEqual([]);
  });
});

describe("the answers inspector's page files", () => {
  const files = ["src/app/staff/test/answers"].flatMap((dir) =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.parentPath.includes(`${join("[responseId]", "save")}`))
      .map((entry) => join(entry.parentPath, entry.name)),
  );

  it("put model and responder text on the page as text only, and keep model ids out", () => {
    expect(files.length).toBeGreaterThanOrEqual(13);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toContain("dangerouslySetInnerHTML");
      expect(text, file).not.toMatch(/claude-(opus|sonnet|haiku|fable|mythos)-\d/);
    }
  });
});

describe("the answers inspector's copy and saving", () => {
  it("sums up the grading in the design's words", () => {
    expect(
      gradingSummaryText({
        chats: 41,
        graded: 23,
        verdicts: { good: 15, needsWork: 6, wrong: 2 },
        marks: { correct: 81, partly: 12, wrong: 7 },
        missed: 9,
        ratings: { natural: 18, okay: 4, awkward: 1 },
        interviewerQuestions: 100,
        scriptQuestions: 6,
        badQuestions: 0,
      }),
    ).toBe(
      "Graded 23 of 41 chats: 15 good, 6 need work, 2 wrong. Themes you checked: 81% correct, 12% partly, 7% wrong; you added 9 it missed. " +
        "Interviewer: 18 natural, 4 okay, 1 awkward; 6% of its questions were the script's.",
    );
  });

  it("saves the whole grade, with notes only while the chat's transcript exists", () => {
    const draft = { marks: [], missed: [], expectedSafetyFlag: true, verdict: "good" as const, interviewerRating: null, badQuestions: [3], notes: "  keep this  " };
    expect(bodyOf(draft, true)).toEqual({ marks: [], missed: [], expectedSafetyFlag: true, verdict: "good", interviewerRating: null, badQuestions: [3], notes: "keep this" });
    expect(bodyOf({ ...draft, notes: "   " }, true).notes).toBeNull();
    expect(bodyOf(draft, false).notes).toBeNull();
  });

  it("shows a chat read-only outside an answer's grading, as a saved test case does", () => {
    const line = (fields: Partial<TestChatLine>): TestChatLine => ({
      index: 0,
      role: "interviewer",
      kind: "question",
      text: "What was the best part?",
      topic: 1,
      isProbe: false,
      source: "script",
      why: "first_question",
      attempts: [],
      rejected: [],
      canFlagBadQuestion: true,
      markedBad: false,
      ...fields,
    });
    const markup = html(
      createElement(ChatLines, {
        lines: [
          line({ markedBad: true }),
          line({ index: 1, role: "responder", kind: "answer", text: "The walk.", topic: null, source: "responder", why: null, canFlagBadQuestion: false }),
          line({ index: 2, source: "ai", why: "ai_question", topic: 2, rejected: [{ text: "Two? Questions?", reason: "more_than_one_question" }] }),
        ],
        limits: { interviewTimeoutSeconds: 15 },
      }),
    );
    expect(markup).toContain("2 questions: 1 by the AI, 1 from the script");
    expect(markup).toContain("Bad question");
    expect(markup).not.toContain("aria-pressed");
    expect(markup).toContain(REJECTED_REPLIES_HEADING);
    expect(markup).toContain("Not used: it asked more than one question.");
  });
});
