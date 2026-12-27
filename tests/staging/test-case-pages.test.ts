import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { STAFF_SESSION_COOKIE } from "@/server/auth";
import { TEST_MODEL_CATALOG } from "@/server/config";
import { setAppContext } from "@/server/context";
import { interviews, staffAccessLog, testCaseRuns, testCases, testGrades } from "@/server/db/schema";
import { extractionPromptFingerprint } from "@/server/extraction/prompt";
import { runDueJobs } from "@/server/jobs/runner";
import { sealGradeNotes } from "@/server/staging/ai/codecs";
import { runModelOptions } from "@/server/staging/ai/test-cases";
import { estimatesForEveryModel } from "@/server/staging/ai/pricing";
import { TEST_TOOLS_ACCESS } from "@/server/staging/ai/guard";
import { startTestCaseRun } from "@/server/staging/ai/test-case-runs";
import { saveTestCase } from "@/server/staging/ai/test-cases";
import { loadWrittenCases } from "@/server/staging/ai/written-cases";
import { RETENTION, TEST_TOOLS } from "@/lib/domain";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { answerChat, CASE_ENTRIES, extractionReply, seedTestCase } from "./ai-support";
import { signedInStaff } from "./support";

/**
 * The test cases' pages (final design 10.5 to 10.8): the save page, the cases page, the page that
 * loads written chats, a case and a run, each a plain 404 outside the test environment and a trip
 * through the staff sign-in page for a signed-out visitor; their copy; the access log for the two
 * that show what a chat said; and chat and model text only ever rendered as text. The pages read
 * cookies through next/headers, stood in for here.
 */

const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined) }),
  headers: async () => new Headers(),
}));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: () => {}, replace: () => {}, push: () => {} }),
}));

const { default: SaveTestCasePage } = await import("@/app/staff/test/answers/[responseId]/save/page.staging");
const { default: TestCasesPage } = await import("@/app/staff/test/cases/page.staging");
const { default: LoadCasesPage } = await import("@/app/staff/test/cases/load/page.staging");
const { loadBodyOf, LoadedFiles } = await import("@/app/staff/test/cases/load/_components/LoadCasesForm");
const { default: TestCasePage } = await import("@/app/staff/test/cases/[caseId]/page.staging");
const { default: TestRunPage } = await import("@/app/staff/test/runs/[runId]/page.staging");
const { summaryLines } = await import("@/app/staff/test/runs/[runId]/_components/RunProgress");
const { RunForm, tooManyCasesText } = await import("@/app/staff/test/cases/_components/RunForm");
const { TEST_TOOLS_WAITING_TEXT } = await import("@/app/staff/test/_components/ai/plain-words");
const { ModelMatrix, cells } = await import("@/app/staff/test/cases/_components/ModelMatrix");
const { passedText } = await import("@/app/staff/test/cases/_components/RunList");

const MODEL = TEST_MODEL_CATALOG[0]!;

/** The HTML a server would send, with React's comment markers removed and apostrophes as typed. */
function html(element: ReactElement): string {
  return renderToString(element).replace(/<!-- -->/g, "").replace(/&#x27;/g, "'");
}

const savePage = (responseId: string) => SaveTestCasePage({ params: Promise.resolve({ responseId }) });
const casePage = (caseId: string) => TestCasePage({ params: Promise.resolve({ caseId }) });
const runPage = (runId: string) => TestRunPage({ params: Promise.resolve({ runId }) });

afterEach(() => {
  jar.clear();
});

describe("the test cases' pages in the test environment", () => {
  let s: StagingTestContext;
  let staff: Awaited<ReturnType<typeof signedInStaff>>["staff"];
  beforeAll(async () => {
    s = await createStagingTestContext();
  });
  beforeEach(async () => {
    await s.reset();
    setAppContext(s.ctx);
    s.llm.setHandler("extraction_experiment", () => extractionReply());
    const signedIn = await signedInStaff(s.ctx);
    staff = signedIn.staff;
    jar.set(STAFF_SESSION_COOKIE, signedIn.token);
  });
  afterAll(async () => {
    setAppContext(undefined);
    await s.close();
  });

  async function accessLog() {
    return s.ctx.db.select().from(staffAccessLog);
  }

  /** A written chat, loaded from kettle.json as the load page does it; its case's id. */
  async function loadWritten(fields: Record<string, unknown> = {}): Promise<string> {
    const chat = {
      title: "A kettle and a boast",
      context: "single_date",
      requester: { firstName: "Rafi", pronoun: "he", dateOfDate: "2026-09-12" },
      chat: [
        { role: "interviewer", topic: 1, text: "A <i>written</i> question?" },
        { role: "responder", text: "Rafi joked about the blue kettle." },
        { role: "interviewer", topic: 3, text: "Anything that didn't work?" },
        { role: "responder", text: "He kept talking about work." },
      ],
      expected: { safetyFlag: false, items: [{ code: "conversation.work_talk", polarity: "negative", kind: null, stage: null }] },
      mustNotAppear: ["Rafi", "the blue kettle"],
      why: "One theme, and two things to keep out.",
      ...fields,
    };
    const { files } = await loadWrittenCases(s.ctx, staff, { files: [{ name: "kettle.json", text: JSON.stringify(chat) }], confirmMadeUp: true });
    const [file] = files;
    if (file?.outcome !== "added") throw new Error("kettle.json wasn't loaded");
    return file.caseId;
  }

  it("send a signed-out visitor to the staff sign-in page, to come back to the page afterwards", async () => {
    jar.clear();
    const id = randomUUID();
    const pages: [string, () => Promise<unknown>][] = [
      [`/staff/test/answers/${id}/save`, () => savePage(id)],
      ["/staff/test/cases", () => TestCasesPage()],
      ["/staff/test/cases/load", () => LoadCasesPage()],
      [`/staff/test/cases/${id}`, () => casePage(id)],
      [`/staff/test/runs/${id}`, () => runPage(id)],
    ];
    for (const [path, page] of pages) {
      await expect(page()).rejects.toMatchObject({ digest: expect.stringContaining(`NEXT_REDIRECT;replace;/staff/login?next=${encodeURIComponent(path)};`) });
    }
    expect(await accessLog()).toEqual([]);
  });

  it("are not found for an unknown or malformed id", async () => {
    for (const id of [randomUUID(), "not-an-id"]) {
      await expect(savePage(id)).rejects.toMatchObject({ digest: expect.stringContaining("404") });
      await expect(casePage(id)).rejects.toMatchObject({ digest: expect.stringContaining("404") });
      await expect(runPage(id)).rejects.toMatchObject({ digest: expect.stringContaining("404") });
    }
    expect(await accessLog()).toEqual([]);
  });

  describe("the save page", () => {
    it("says what a test case is, prefills the title and themes, and asks for the tester confirmation; it reads codes only", async () => {
      const chat = await answerChat(s, { firstName: "Robin" });
      const page = html(await savePage(chat.responseId));
      expect(page).toContain("A test case keeps this chat and what you expect the AI to find");
      expect(page).toContain("Unlike everything else here, it's kept until you delete it, and Start over keeps it too.");
      expect(page).toContain('value="Chat from Nov 2 (Robin&#x27;s link)"'.replace("&#x27;", "'"));
      expect(page).toContain("Didn't work: Talked about work a lot");
      expect(page).toContain("You didn't mark this one; it's included as correct.");
      expect(page).toContain("I (or another tester) wrote these answers. They aren't from a real person.");
      expect(page).toContain(`Real people's chats are deleted ${RETENTION.transcriptDays} days after the interview`);
      expect(page).toContain("Save test case");
      expect(page).toContain(`href="/staff/test/answers/${chat.responseId}"`);
      expect(page).not.toContain("Copy my notes");
      expect(await accessLog()).toEqual([]);
    });

    it("offers to copy the grading notes only when there are some", async () => {
      const chat = await answerChat(s);
      const gradeId = randomUUID();
      const now = s.ctx.clock.now();
      await s.ctx.db.insert(testGrades).values({
        id: gradeId,
        interviewId: chat.interviewId,
        notesEnc: sealGradeNotes(s.ctx.crypto, gradeId, "NOTES-SENTINEL"),
        createdAt: now,
        updatedAt: now,
      });
      const page = html(await savePage(chat.responseId));
      expect(page).toContain("Copy my notes");
      expect(page).not.toContain("NOTES-SENTINEL");
    });

    it("says why a chat can't be saved", async () => {
      const open = await answerChat(s, { extract: false });
      await s.ctx.db.update(interviews).set({ endedAt: null }).where(eq(interviews.id, open.interviewId));
      expect(html(await savePage(open.responseId))).toContain("The chat hasn't ended yet.");
      const gone = await answerChat(s);
      await s.ctx.db.update(interviews).set({ transcriptEnc: null }).where(eq(interviews.id, gone.interviewId));
      expect(html(await savePage(gone.responseId))).toContain("The chat was deleted, so it can't be saved.");
    });
  });

  describe("the cases page", () => {
    it("says how to make a case when there is none", async () => {
      const page = html(await TestCasesPage());
      expect(page).toContain("Chats you saved or loaded, with what the AI should find. Run them after a prompt change, or to compare models.");
      expect(page).toContain("No test cases yet. Open an answer, grade it, then 'Save as a test case', or load chats written for testing.");
      expect(page).toMatch(/<a[^>]*href="\/staff\/test\/cases\/load"[^>]*>Load written chats<\/a>/);
      expect(page).toContain(`Current extraction prompt: extraction-v1 · ${extractionPromptFingerprint().slice(0, 6)}`);
    });

    it("lists the cases with a run form, its estimate and time, then the runs and how the models compare", async () => {
      await seedTestCase(s, { title: "Work talk all night" });
      await seedTestCase(s, { title: "Late and on the phone", expected: { safetyFlag: true, items: [] } });
      let page = html(await TestCasesPage());
      expect(page).toContain("Work talk all night");
      expect(page).toContain("Late and on the phone");
      expect(page).toContain("Safety case");
      expect(page).toContain("Not run yet.");
      expect(page).toContain("Run all 2 cases");
      expect(page).toMatch(/About \$[0-9.]+ for 2 cases \(at most \$[0-9.]+ if every case needs its retry and uses all its room\)\./);
      expect(page).toContain("From a typical reply length; this model hasn't run at this effort yet.");
      expect(page).toContain("Runs in the background: about 1 to 5 minutes; you can leave this page.");
      expect(page).toContain("No finished run of every case on the current prompt yet.");

      const { run } = await startTestCaseRun(s.ctx, staff, { model: MODEL.id, effort: "low", caseId: null, confirmedAtMostUsd: 1000 });
      page = html(await TestCasesPage());
      expect(page).toContain("Running: 0 of 2 done.");
      expect(page).toContain(`href="/staff/test/runs/${run.id}"`);
      expect(page).toContain("A run is still going. Wait for it or cancel it.");

      await runDueJobs(s.ctx);
      page = html(await TestCasesPage());
      expect(page).not.toContain("Running:");
      expect(page).toContain(`${MODEL.label} · Low (fastest, cheapest)`);
      expect(page).toContain("Last run: Pass · ");
      expect(page).toMatch(/Passed 1 of 2 cases/);
      expect(await accessLog()).toEqual([]);
    });

    it("tells a written chat from a saved one, with the file it came from", async () => {
      await seedTestCase(s, { title: "Work talk all night" });
      await loadWritten();
      const page = html(await TestCasesPage());
      expect(page).toContain("Cases (2)");
      expect(page).toContain("Expects 1 theme · From kettle.json, last changed Nov 2, 2026");
      expect(page).toContain("Expects 1 theme · Saved Nov 2, 2026");
      expect(page.match(/>Written</g)).toHaveLength(1);
      expect(page).toContain("Load written chats");
    });
  });

  describe("the page that loads written chats", () => {
    it("asks for files and for the word that the chats are made up, and offers nothing to load before both", async () => {
      const page = html(await LoadCasesPage());
      expect(page).toContain("Made-up chats, each in its own file with what the AI should find.");
      expect(page).toMatch(/<input[^>]*type="file"[^>]*>/);
      expect(page).toMatch(/<input[^>]*accept="\.json,application\/json"[^>]*multiple=""[^>]*>/);
      expect(page).toContain(`One chat per file, at most ${TEST_TOOLS.caseFiles.perLoad} at a time.`);
      expect(page).toContain("These chats are made up. None of them comes from a real person.");
      expect(page).toMatch(/<button[^>]* disabled=""[^>]*>Load<\/button>/);
      expect(await accessLog()).toEqual([]);
    });

    it("sends each file under its own name, only the start of one too long to be a chat, and nothing when one can't be read", async () => {
      const { maxFileChars } = TEST_TOOLS.caseFiles;
      const body = await loadBodyOf([new File([' {"title":"é"}\n'], "a.json"), new File(["x".repeat(3 * maxFileChars)], "photo.json")]);
      // One character over the limit, so the server still refuses it and names it, and the others go in.
      expect(body).toEqual({ files: [{ name: "a.json", text: ' {"title":"é"}\n' }, { name: "photo.json", text: "x".repeat(maxFileChars + 1) }], confirmMadeUp: true });
      const changed = Object.assign(new File([], "c.json"), { text: () => Promise.reject(new Error("changed on disk")) });
      expect(await loadBodyOf([new File(["{}"], "a.json"), changed])).toBeNull();
    });

    it("lists the refused files first with what to fix, then the loaded ones with a link to each", async () => {
      const caseId = randomUUID();
      const text = html(
        createElement(LoadedFiles, {
          files: [
            { name: "chat-001.json", outcome: "added", caseId, title: "A <b>bold</b> laugh" },
            { name: "chat-002.json", outcome: "refused", mistakes: ['"why" is missing.', "Chat line 3: the question is empty."] },
            { name: "chat-003.json", outcome: "replaced", caseId, title: "Late again" },
          ],
        }),
      );
      expect(text.indexOf("1 file not loaded")).toBeLessThan(text.indexOf("2 chats loaded"));
      expect(text.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|")).toContain('chat-002.json|&quot;why&quot; is missing.|Chat line 3: the question is empty.|');
      expect(text).toContain(`href="/staff/test/cases/${caseId}"`);
      expect(text).toContain("A &lt;b&gt;bold&lt;/b&gt; laugh");
      expect(text).toContain(" · chat-001.json · new");
      expect(text).toContain(" · chat-003.json · replaced");
    });

    it("says only what there is to say when every file is fine, or none is", () => {
      const loaded = html(createElement(LoadedFiles, { files: [{ name: "a.json", outcome: "added", caseId: randomUUID(), title: "One" }] }));
      expect(loaded).toContain("1 chat loaded");
      expect(loaded).not.toContain("not loaded");
      const refused = html(createElement(LoadedFiles, { files: [{ name: "a.json", outcome: "refused", mistakes: ["x"] }] }));
      expect(refused).toContain("1 file not loaded");
      expect(refused).not.toMatch(/chats? loaded/);
    });
  });

  describe("the run form", () => {
    it("says up front when there are more cases than one run takes, and won't start one", async () => {
      const subjects = Array.from({ length: TEST_TOOLS.casesPerRun + 1 }, () => ({ context: "single_date" as const, userMessageChars: 800 }));
      const form = html(
        createElement(RunForm, {
          models: runModelOptions(s.ctx.config),
          estimates: await estimatesForEveryModel(s.ctx, subjects),
          caseId: null,
          caseCount: subjects.length,
          activeRunId: null,
          initial: { model: MODEL.id, effort: "low" },
        }),
      );
      expect(form).toContain(tooManyCasesText());
      expect(form).toMatch(new RegExp(`<button[^>]* disabled=""[^>]*>Run all ${subjects.length} cases</button>`));
    });

    it("offers the run while nothing is going, and not while a run is", async () => {
      const subjects = [{ context: "single_date" as const, userMessageChars: 800 }];
      const estimates = await estimatesForEveryModel(s.ctx, subjects);
      const form = html(
        createElement(RunForm, { models: runModelOptions(s.ctx.config), estimates, caseId: null, caseCount: 1, activeRunId: null, initial: { model: MODEL.id, effort: "low" } }),
      );
      expect(form).toContain("Run the one case");
      expect(form).toMatch(/<button(?![^>]* disabled="")[^>]*>Run the one case<\/button>/);
      expect(form).not.toContain(tooManyCasesText());
      const going = html(
        createElement(RunForm, { models: runModelOptions(s.ctx.config), estimates, caseId: null, caseCount: 1, activeRunId: randomUUID(), initial: { model: MODEL.id, effort: "low" } }),
      );
      expect(going).toContain("A run is still going. Wait for it or cancel it.");
      expect(going).toMatch(/<button[^>]* disabled=""[^>]*>Run the one case<\/button>/);
    });
  });

  describe("a case's page", () => {
    it("shows the case, its run form, its results and the saved chat as text, after writing the access log", async () => {
      const { caseId } = await seedTestCase(s, {
        title: "Work talk all night",
        entries: [...CASE_ENTRIES, { role: "responder", kind: "answer", text: "<script>alert('hi')</script> was what they typed" }],
      });
      await startTestCaseRun(s.ctx, staff, { model: MODEL.id, effort: "low", caseId, confirmedAtMostUsd: 1000 });
      await runDueJobs(s.ctx);

      const page = html(await casePage(caseId));
      expect(page).toContain("Work talk all night");
      expect(page).toContain("Saved Nov 2, 2026");
      expect(page).toContain("Didn't work: Talked about work a lot");
      expect(page).toContain("Run this case");
      expect(page).toContain("Pass");
      expect(page).toContain("First run on this model and effort");
      expect(page).toContain("Sam was easy to talk to, but talked about work all night.");
      expect(page).toContain("Fixed opening text, always the same.");
      expect(page).toContain("&lt;script&gt;alert('hi')&lt;/script&gt; was what they typed");
      expect(page).not.toContain("<script>alert");
      expect(page).toContain("The requester's first name: Sam");
      expect(page).toContain("Delete this test case");
      expect(page).toContain("Not recorded: the chat was coded before the testing tools existed, or not at all.");
      expect(page).not.toContain("to keep out of the AI's summaries");
      expect(await accessLog()).toEqual([expect.objectContaining({ staffId: staff.id, objectId: caseId, reason: TEST_TOOLS_ACCESS.testCase })]);
    });

    it("shows a written chat with its file, its words to keep out and whether they turned up, and nothing it never had", async () => {
      const caseId = await loadWritten();
      s.llm.setHandler("extraction_experiment", () => extractionReply({ themes: [{ code: "conversation.work_talk", polarity: "negative", paraphrase: "talked about work and the blue kettle" }] }));
      const { run } = await startTestCaseRun(s.ctx, staff, { model: MODEL.id, effort: "low", caseId, confirmedAtMostUsd: 1000 });
      await runDueJobs(s.ctx);

      const page = html(await casePage(caseId));
      expect(page).toContain("From kettle.json, last changed Nov 2, 2026");
      expect(page).toContain("Loading kettle.json again replaces whatever you change here, so have the file changed too.");
      expect(page).toContain("To keep out of the AI's summaries: “Rafi”, “the blue kettle”.");
      expect(page).toContain("A &lt;i&gt;written&lt;/i&gt; question?");
      expect(page).toContain("Written");
      expect(page).toMatch(/>2 questions</);
      expect(page).toContain("The requester's first name: Rafi (the app takes it out of the AI's summaries)");
      for (const text of ["by the AI", "from the script", "The answer's own run", "quick option"]) expect(page).not.toContain(text);

      const found = "Names, places and quotes to keep out: 1 of 2 in the AI's summaries.";
      expect(page).toContain(found);
      expect(page).toContain("“the blue kettle”: the app would have stored it.");
      const runText = html(await runPage(run.id));
      expect(runText).toContain(found);
      expect(runText).toContain("Names, places and quotes to keep out: the AI wrote one in 1 of 1 case; in 1 of those the app would have stored one.");
    });

    it("says so when a written chat's words to keep out can't be read", async () => {
      const caseId = await loadWritten();
      await s.ctx.db.update(testCases).set({ mustNotAppearEnc: "v1.unreadable" }).where(eq(testCases.id, caseId));
      expect(html(await casePage(caseId))).toContain("The names, places and quotes to keep out of the AI's summaries couldn't be read.");
    });

    it("scores the answer's own run when the case was saved from a chat", async () => {
      const chat = await answerChat(s);
      const { testCase } = await saveTestCase(s.ctx, staff, chat.responseId, {
        title: "From a chat",
        expected: { safetyFlag: false, items: [{ code: "conversation.work_talk", polarity: "negative", kind: null, stage: null }] },
        copyNotes: false,
        confirmPretend: true,
      });
      const page = html(await casePage(testCase.id));
      expect(page).toContain("The answer's own run");
      expect(page).toContain("Against what this case expects: Pass.");
      expect(page).toContain("Show what the AI sent back");
    });
  });

  describe("a run's page", () => {
    it("shows how far it got, the summary and each case, after writing the access log", async () => {
      const { caseId } = await seedTestCase(s, { title: "Work talk all night" });
      s.llm.setHandler("extraction_experiment", () => extractionReply({ themes: [{ code: "conversation.work_talk", polarity: "negative", paraphrase: "REPLY-SENTINEL <b>bold</b>" }] }));
      const { run } = await startTestCaseRun(s.ctx, staff, { model: MODEL.id, effort: "low", caseId: null, confirmedAtMostUsd: 1000 });
      let page = html(await runPage(run.id));
      expect(page).toContain("Waiting to start · 0 of 1 done");
      expect(page).toContain("Run the next cases now");
      expect(page).toContain("Cancel the rest");

      await runDueJobs(s.ctx);
      page = html(await runPage(run.id));
      expect(page).toContain(`${MODEL.label} · Low (fastest, cheapest)`);
      expect(page).toContain("Done · 1 of 1 done");
      expect(page).not.toContain("Cancel the rest");
      expect(page).toContain("Passed 1 of 1 (1 exactly; 0 with a different 'when' or type).");
      expect(page).toContain("Matches your themes on 100% of items (target 85%).");
      expect(page).toContain("Safety: no case expected a flag; no false alarms.");
      expect(page).toContain("Work talk all night");
      expect(page).toContain(`href="/staff/test/cases/${caseId}"`);
      expect(page).toContain("REPLY-SENTINEL &lt;b&gt;bold&lt;/b&gt;");
      expect(page).not.toContain("<b>bold</b>");
      expect(page).toContain("the current prompt");
      expect(await accessLog()).toEqual([
        expect.objectContaining({ objectId: run.id, reason: TEST_TOOLS_ACCESS.run }),
        expect.objectContaining({ objectId: run.id, reason: TEST_TOOLS_ACCESS.run }),
      ]);
    });

    it("says when the rest wait for the next hour's model calls, there and on the cases page", async () => {
      await seedTestCase(s, { title: "Work talk all night" });
      const { run } = await startTestCaseRun(s.ctx, staff, { model: MODEL.id, effort: "low", caseId: null, confirmedAtMostUsd: 1000 });
      await s.ctx.db.update(testCaseRuns).set({ status: "running", waiting: "over_budget" }).where(eq(testCaseRuns.id, run.id));
      const page = html(await runPage(run.id));
      expect(page).toContain("Running · 0 of 1 done · 1 waiting for the next hour");
      expect(page).toContain(TEST_TOOLS_WAITING_TEXT.over_budget);
      expect(TEST_TOOLS_WAITING_TEXT.over_budget).toContain(`the test tools' share (${TEST_TOOLS.callSharePercent}% of LLM_MAX_CALLS_PER_HOUR)`);
      expect(html(await TestCasesPage())).toContain("Running: 0 of 1 done, 1 waiting for the next hour.");
    });
  });
});

describe("a run's summary", () => {
  it("reads as the design words it, from the summary's numbers", () => {
    const lines = summaryLines({
      cases: 30,
      done: 29,
      errors: 1,
      cancelled: 0,
      passed: 24,
      passedExactly: 19,
      failed: 5,
      matched: 88,
      missing: 8,
      extra: 4,
      stageMismatches: 3,
      kindMismatches: 2,
      agreement: 0.88,
      precision: 0.95,
      recall: 0.92,
      safety: { expectedFlags: 4, caught: 4, falseAlarms: 0 },
      wordCheck: { cases: 0, written: 0, stored: 0 },
      cost: { usd: 0.51, approximate: false },
      meanLatencyMs: 14_000,
      better: 1,
      worse: 2,
    });
    expect(lines.join(" ")).toBe(
      "Passed 24 of 30 (19 exactly; 5 with a different 'when' or type). Matches your themes on 88% of items (target 85%). " +
        "Found 92% of the themes you expected; 95% of what it found was right. Safety: caught 4 of 4 safety cases, no false alarms. " +
        "1 case couldn't run. ≈ $0.51 · 14 s a case. Since the previous run with this model and effort: 2 worse, 1 better.",
    );
  });

  it("says so when nothing ran yet, when cases were cancelled, and when no cost is known", () => {
    const empty = {
      cases: 3,
      done: 0,
      errors: 0,
      cancelled: 0,
      passed: 0,
      passedExactly: 0,
      failed: 0,
      matched: 0,
      missing: 0,
      extra: 0,
      stageMismatches: 0,
      kindMismatches: 0,
      agreement: null,
      precision: null,
      recall: null,
      safety: { expectedFlags: 0, caught: 0, falseAlarms: 0 },
      wordCheck: { cases: 0, written: 0, stored: 0 },
      cost: { usd: 0, approximate: false },
      meanLatencyMs: null,
      better: 0,
      worse: 0,
    };
    expect(summaryLines(empty)).toEqual([]);
    expect(summaryLines({ ...empty, cancelled: 2 })).toEqual(["2 cases cancelled before they ran."]);
    expect(summaryLines({ ...empty, done: 1, passed: 1, passedExactly: 1, agreement: 1, cost: { usd: null, approximate: true }, meanLatencyMs: 1500 })).toEqual([
      "Passed 1 of 3 (1 exactly; 0 with a different 'when' or type).",
      "Matches your themes on 100% of items (target 85%).",
      "Safety: no case expected a flag; no false alarms.",
      "Cost not known · 1.5 s a case.",
    ]);
    const wordLine = (wordCheck: { cases: number; written: number; stored: number }) => summaryLines({ ...empty, wordCheck }).join(" ");
    expect(wordLine({ cases: 1, written: 0, stored: 0 })).toBe("Names, places and quotes to keep out: none in the AI's summaries (1 case checked).");
    expect(wordLine({ cases: 30, written: 4, stored: 0 })).toBe("Names, places and quotes to keep out: the AI wrote one in 4 of 30 cases; the app wouldn't have stored any.");
    expect(wordLine({ cases: 30, written: 4, stored: 1 })).toBe("Names, places and quotes to keep out: the AI wrote one in 4 of 30 cases; in 1 of those the app would have stored one.");
  });
});

describe("how a run that couldn't score every case reads", () => {
  const summary = {
    cases: 2,
    done: 2,
    errors: 0,
    cancelled: 0,
    passed: 1,
    passedExactly: 1,
    failed: 1,
    matched: 3,
    missing: 1,
    extra: 0,
    stageMismatches: 0,
    kindMismatches: 0,
    agreement: 0.75,
    precision: 1,
    recall: 0.75,
    safety: { expectedFlags: 1, caught: 1, falseAlarms: 0 },
    wordCheck: { cases: 0, written: 0, stored: 0 },
    cost: { usd: 0.02, approximate: false },
    meanLatencyMs: 2000,
    better: 0,
    worse: 0,
  };
  const nothingRan = { ...summary, done: 0, errors: 2, passed: 0, passedExactly: 0, failed: 0, matched: 0, missing: 0, agreement: null, precision: null, recall: null, safety: { expectedFlags: 0, caught: 0, falseAlarms: 0 }, meanLatencyMs: null };

  it("says every case was scored as before", () => {
    expect(passedText({ cases: 2, summary })).toBe("Passed 1 of 2 cases");
    expect(cells(summary)).toMatchObject({ passed: "1 of 2", agreement: "75%", safety: "0 missed, 0 false alarms" });
  });

  it("names a model that couldn't run any case as such, never as one that failed them all and missed no safety concern", () => {
    expect(passedText({ cases: 2, summary: nothingRan })).toBe("No case was scored: 2 couldn't run");
    expect(passedText({ cases: 2, summary: { ...nothingRan, errors: 0, cancelled: 2 } })).toBe("No case was scored: 2 cancelled");
    expect(cells(nothingRan)).toMatchObject({ passed: "None scored: 2 couldn't run", agreement: "–", safety: "Not checked" });
    const text = html(createElement(ModelMatrix, { matrix: [{ model: MODEL.id, modelLabel: MODEL.label, effort: "low", runId: randomUUID(), at: "2026-11-20T10:00:00.000Z", summary: nothingRan }] }));
    expect(text).toContain("None scored: 2 couldn't run");
    expect(text).toContain("Not checked");
    expect(text).not.toContain("0 of 2");
    expect(text).not.toContain("0 missed");
  });

  it("counts only the scored cases when some couldn't run, and says how many didn't", () => {
    const some = { ...summary, cases: 4, errors: 1, cancelled: 1 };
    expect(passedText({ cases: 4, summary: some })).toBe("Passed 1 of the 2 scored; 1 couldn't run, 1 cancelled");
    expect(cells(some)).toMatchObject({ passed: "1 of 2 scored; 1 couldn't run, 1 cancelled", safety: "0 missed, 0 false alarms (scored cases only)" });
  });
});

describe("the test cases' pages anywhere else", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  afterAll(async () => {
    setAppContext(undefined);
    await t.close();
  });

  it("are a plain 404 for everyone, staff included, and read nothing", async () => {
    setAppContext(t.ctx);
    const { token } = await signedInStaff(t.ctx);
    const id = randomUUID();
    for (const signedIn of [false, true]) {
      if (signedIn) jar.set(STAFF_SESSION_COOKIE, token);
      await expect(savePage(id)).rejects.toMatchObject({ digest: expect.stringContaining("404") });
      await expect(TestCasesPage()).rejects.toMatchObject({ digest: expect.stringContaining("404") });
      await expect(LoadCasesPage()).rejects.toMatchObject({ digest: expect.stringContaining("404") });
      await expect(casePage(id)).rejects.toMatchObject({ digest: expect.stringContaining("404") });
      await expect(runPage(id)).rejects.toMatchObject({ digest: expect.stringContaining("404") });
    }
    expect(await t.ctx.db.select().from(staffAccessLog)).toEqual([]);
  });
});
