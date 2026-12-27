import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Link from "next/link";
import { createElement, isValidElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { STAFF_SESSION_COOKIE } from "@/server/auth";
import { TEST_MODEL_CATALOG } from "@/server/config";
import { setAppContext } from "@/server/context";
import { eq } from "drizzle-orm";
import { interviews, staffAccessLog, testLlmCalls } from "@/server/db/schema";
import { callLimitFor } from "@/server/llm/ceiling";
import { listAnswers } from "@/server/staging/ai/answers";
import { saveGrade } from "@/server/staging/ai/grades";
import { testToolsOverview } from "@/server/staging/ai/overview";
import { startTestCaseRun } from "@/server/staging/ai/test-case-runs";
import { PageShell } from "@/components/ui";
import { TEST_ENVIRONMENT_BANNER } from "@/lib/copy";
import type { TestCallView, TestModelOption } from "@/lib/contracts";
import { TEST_TOOLS } from "@/lib/domain";
import { configProblemText, DATA_RETENTION_TEXT, RESPONDERS_TEXT } from "@/app/staff/test/_components/ai/plain-words";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { answerChat, answerQuickOnly, seedTestCase } from "./ai-support";
import { signedInStaff } from "./support";

/**
 * What the test environment adds to the pages: a banner on every page, the passcode field on both
 * sign-in pages, the test panel in the console's nav, and the panel itself, which is a plain 404
 * everywhere else: whether the AI is answering, the way into the AI testing tools and the download,
 * the clock, run-now, the outbox and the reset. The pages read cookies through next/headers, stood in
 * for here.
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

const { default: RootLayout } = await import("@/app/layout");
const { default: NotFound } = await import("@/app/not-found");
const { default: AppError } = await import("@/app/error");
const { default: StaffError } = await import("@/app/staff/error");
const { default: StaffNotFound } = await import("@/app/staff/not-found");
const { default: TestPanelNotFound } = await import("@/app/staff/test/not-found.staging");
const { default: LoginPage } = await import("@/app/login/page");
const { default: StaffLoginPage } = await import("@/app/staff/login/page");
const { default: TestPanelPage } = await import("@/app/staff/test/page.staging");
const { StaffShell } = await import("@/app/staff/_components/StaffShell");
const { EmailSignInForm } = await import("@/app/login/_components/EmailSignInForm");
const { LoginForm } = await import("@/app/staff/_components/LoginForm");
const { CALL_LOG_TEXT, callOutcomeText, recentCallText } = await import("@/app/staff/test/_components/ModelStatus");
const { CHECK_MODEL_HINT, checkResultText, modelOptionText, UNUSED_MODEL_TEXT } = await import("@/app/staff/test/_components/CheckModel");
const { answersLinkText, casesLinkText } = await import("@/app/staff/test/_components/AiTestingLinks");
const { EXPORT_HINT, EXPORT_LOGGED } = await import("@/app/staff/test/_components/ExportLinks");
const { RESET_DONE_TEXT } = await import("@/app/staff/test/_components/ResetForm");

/** The HTML a server would send, with React's comment markers removed. */
function html(element: ReactElement): string {
  return renderToString(element).replace(/<!-- -->/g, "");
}

function inRootLayout(child: ReactElement): string {
  return html(RootLayout({ children: child, params: Promise.resolve({}) }) as ReactElement);
}

const retry = () => {};
const PAGES: [string, () => ReactElement][] = [
  ["a page", () => createElement("main", null, "A page")],
  ["the not-found page", () => createElement(NotFound)],
  ["the error page", () => createElement(AppError, { error: new Error("x"), retry })],
  ["the console's error page", () => createElement(StaffError, { error: new Error("x"), retry })],
  ["the console's not-found page", () => createElement(StaffNotFound)],
];

afterEach(() => {
  vi.unstubAllEnvs();
  jar.clear();
});

/** The elements under `node` (components left unrendered) that `match`. */
function elementsIn(node: unknown, match: (element: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap((child) => elementsIn(child, match));
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [...(match(node) ? [node] : []), ...elementsIn(node.props.children, match)];
}

describe("the console's back link", () => {
  it("never prefetches, like the console's other links: opening one of its pages can write the access log", () => {
    const shell = StaffShell({ current: "test", title: "A page", back: { href: "/staff/test", label: "Test panel" }, children: null });
    const [page] = elementsIn(shell, (element) => element.type === PageShell);
    expect(page?.props.back).toEqual({ href: "/staff/test", label: "Test panel", prefetch: false });
    const links = elementsIn(PageShell({ back: { href: "/staff/test", label: "Test panel", prefetch: false }, children: null }), (element) => element.type === Link);
    expect(links.map((link) => link.props.prefetch)).toEqual([false]);
    // A requester page's back link is as it was.
    const requester = elementsIn(PageShell({ back: { href: "/dashboard", label: "Home" }, children: null }), (element) => element.type === Link);
    expect(requester.map((link) => link.props.prefetch)).toEqual([undefined]);
  });
});

describe("the test environment's banner", () => {
  it("tops every page in the test environment", () => {
    vi.stubEnv("APP_ENV", "staging");
    const banner = `<p role="note"[^>]*>${TEST_ENVIRONMENT_BANNER.replace("'", "&#x27;").replaceAll(".", "\\.")}</p>`;
    for (const [name, page] of PAGES) {
      expect(inRootLayout(page()), name).toMatch(new RegExp(`<body[^>]*>${banner}`));
    }
    // The responder's own copy is production's word for word, so the banner says what is different here.
    expect(TEST_ENVIRONMENT_BANNER).toContain("The test team reads every chat here and may keep some as test cases.");
  });

  it("is the same whoever is looking: it depends on nothing but the environment", () => {
    vi.stubEnv("APP_ENV", "staging");
    jar.set("sid", "a-requester-session");
    const one = inRootLayout(createElement("main", null, "x"));
    jar.clear();
    jar.set("rb", "another-browser");
    expect(inRootLayout(createElement("main", null, "x"))).toBe(one);
  });

  it("is on no page anywhere else", () => {
    for (const env of ["production", "development", "test"]) {
      vi.stubEnv("APP_ENV", env);
      for (const [, page] of PAGES) expect(inRootLayout(page())).not.toContain("Test environment");
    }
  });

  it("is on the root layout even when the rest of the config is broken", () => {
    vi.stubEnv("APP_ENV", "staging");
    vi.stubEnv("FIELD_ENCRYPTION_KEYS", "");
    expect(inRootLayout(createElement("main", null, "x"))).toContain("Test environment:");
  });
});

describe("the console's nav", () => {
  const shell = () => html(StaffShell({ current: "queue", title: "Safety queue", children: null }) as ReactElement);

  it("links to the test panel in the test environment only", () => {
    vi.stubEnv("APP_ENV", "staging");
    expect(shell()).toContain('href="/staff/test"');
    vi.stubEnv("APP_ENV", "production");
    expect(shell()).not.toContain("/staff/test");
    expect(shell()).not.toContain("Test panel");
  });
});

describe("the sign-in pages and the test panel in the test environment", () => {
  let t: StagingTestContext;
  beforeAll(async () => {
    t = await createStagingTestContext();
  });
  beforeEach(async () => {
    await t.reset();
    setAppContext(t.ctx);
  });
  afterAll(async () => {
    setAppContext(undefined);
    await t.close();
  });

  it("ask for the test passcode on both sign-in pages", async () => {
    expect(html(await LoginPage({ searchParams: Promise.resolve({}) }))).toContain("Test passcode");
    expect(html(await StaffLoginPage())).toContain("Test passcode");
  });

  it("never put the passcode in a URL: before the script runs, the forms post, and the passcode field has no name to send", async () => {
    for (const [name, page] of [
      ["requester sign-in", await LoginPage({ searchParams: Promise.resolve({}) })],
      ["staff sign-in", await StaffLoginPage()],
      ["requester form", createElement(EmailSignInForm, { minutesValid: 15, testPasscode: true })],
      ["staff form", createElement(LoginForm, { minutesValid: 15, testPasscode: true })],
    ] as const) {
      const markup = html(page);
      const forms = markup.match(/<form[^>]*>/g) ?? [];
      expect(forms, name).toHaveLength(1);
      expect(forms[0], name).toMatch(/\smethod="post"/);
      expect(forms[0], name).not.toMatch(/\saction=/);
      const passcodeInputs = markup.match(/<input[^>]*type="password"[^>]*>/g) ?? [];
      expect(passcodeInputs, name).toHaveLength(1);
      expect(passcodeInputs[0], name).not.toMatch(/\sname=/);
      // The email field keeps its name (autofill), and a native post sends it in the body, not the URL.
      expect(markup, name).toMatch(/<input[^>]*name="email"/);
    }
  });

  it("tell the founder plainly who counts as one person, and to answer away from the requester's signed-in window", async () => {
    const { cookies } = await signedInStaff(t.ctx);
    jar.set(STAFF_SESSION_COOKIE, cookies[STAFF_SESSION_COOKIE]);
    expect(t.ctx.config.selfAnswerCheck).toBe("off");
    const page = html(await TestPanelPage());
    expect(page).toContain("Here every answer counts as a different person, even when they all come from one window.");
    expect(page).toContain("Answer from a window where the link&#x27;s pretend requester isn&#x27;t signed in (a private window is easiest)");
    expect(page).toContain("their own signed-in window only gets a preview, where nothing is saved.");
    expect(page).not.toContain("each private window counts as one person");
  });

  it("show the panel to staff: the test time, the jumps, the outbox with its sign-in links, the reset", async () => {
    const { cookies } = await signedInStaff(t.ctx);
    jar.set(STAFF_SESSION_COOKIE, cookies[STAFF_SESSION_COOKIE]);
    await t.ctx.email.send({
      to: "pretend@example.com",
      subject: "Your sign-in link for Date Feedback",
      text: "Tap this link:\n\nhttps://date-feedback-test.vercel.app/auth/verify#t=abc\n\nOr https://elsewhere.example/phish",
      tag: "magic_link",
    });
    const page = html(await TestPanelPage());
    for (const text of ["Test panel", "Test time", "+1 day", "+7 days", "To the next report release", "Run background jobs now", "Delete all test data"]) {
      expect(page).toContain(text);
    }
    expect(page).toContain("Jumping ahead never deletes them");
    // The AI testing tools come first: whether the AI is answering, then the way into what it did with each answer.
    for (const text of ["Is the AI answering?", "Check the model now", "AI testing", "Download test data (JSON)"]) expect(page).toContain(text);
    expect(page.indexOf("Is the AI answering?")).toBeLessThan(page.indexOf("AI testing"));
    expect(page.indexOf("AI testing")).toBeLessThan(page.indexOf("Test time"));
    expect(page).toContain('href="https://date-feedback-test.vercel.app/auth/verify#t=abc"');
    expect(page).not.toContain('href="https://elsewhere.example/phish"');
    expect(page).toContain("pretend@example.com");
  });

  it("send signed-in staff from the sign-in page back to the console page that asked, and only to one", async () => {
    const { cookies } = await signedInStaff(t.ctx);
    jar.set(STAFF_SESSION_COOKIE, cookies[STAFF_SESSION_COOKIE]);
    const back = (next: string) => StaffLoginPage({ searchParams: Promise.resolve({ next }) });
    await expect(back("/staff/test")).rejects.toMatchObject({ digest: expect.stringMatching(/NEXT_REDIRECT;replace;\/staff\/test;/) });
    for (const crafted of ["https://evil.example/", "//evil.example", "/dashboard"]) {
      await expect(back(crafted)).rejects.toMatchObject({ digest: expect.stringMatching(/NEXT_REDIRECT;replace;\/staff;/) });
    }
  });

  it("send someone without a staff session to the staff sign-in page", async () => {
    await expect(TestPanelPage()).rejects.toMatchObject({ digest: expect.stringContaining("NEXT_REDIRECT") });
    await expect(TestPanelPage()).rejects.toMatchObject({ digest: expect.stringContaining("/staff/login") });
  });
});

/** Text as React writes it into HTML. */
function escaped(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
}

describe("the test panel's AI testing sections", () => {
  const MAX_CALLS = 20;
  const DEFAULT = TEST_MODEL_CATALOG[0]!;
  let t: StagingTestContext;
  beforeAll(async () => {
    t = await createStagingTestContext({ env: { LLM_MAX_CALLS_PER_HOUR: String(MAX_CALLS) } });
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

  async function panel() {
    const signedIn = await signedInStaff(t.ctx);
    jar.set(STAFF_SESSION_COOKIE, signedIn.token);
    return { page: html(await TestPanelPage()), staff: signedIn.staff };
  }

  it("says plainly that nothing has called the model yet, offers the check, and has the tools' way in and download", async () => {
    const { page } = await panel();
    for (const text of [
      `No chat, theme extraction or check of the app's models in the last ${TEST_TOOLS.callLogDays} days. Start a chat on a test link, or check the model now.`,
      RESPONDERS_TEXT.unknown,
      `This hour (test time): 0 of ${MAX_CALLS} model calls; chats may use ${callLimitFor("interview_turn", MAX_CALLS)}, ` +
        `the test tools ${callLimitFor("model_check", MAX_CALLS, { testToolsAllowed: true })}.`,
      `Chats use ${DEFAULT.label} at low effort; theme extraction uses ${DEFAULT.label} at medium effort.`,
      "Interview questions: ",
      "Theme extraction: ",
      "Re-runs and test cases: ",
      "Checks: ",
      `no calls in the last ${TEST_TOOLS.callLogDays} days.`,
      "The latest calls",
      CALL_LOG_TEXT,
      "Check the model now",
      CHECK_MODEL_HINT,
      `${DEFAULT.label} (chats and extraction)`,
      "Answers (none yet)",
      "Test cases (none yet)",
      "Download test data (JSON)",
      EXPORT_HINT,
      EXPORT_LOGGED,
      "What the AI testing tools record about a chat (raw replies, dropped themes, re-runs, your notes) goes with its transcript. Test cases are copies you save on purpose, or chats written for testing: they stay until you delete them, even through Start over.",
      "Deletes every account, date, link, answer, report, safety case and email, what the AI testing tools recorded about them, and the staff access log, and puts the clock back on real time. Staff accounts, the taxonomy and your test cases stay.",
    ]) {
      expect(page, text).toContain(escaped(text));
    }
    // Each part is a plain download link, never a prefetching one: a download writes the access log.
    expect(page).toMatch(/<a href="\/api\/staff\/test\/export\?kind=answers&amp;page=1" download=""[^>]*>Answers \(none yet\)<\/a>/);
    expect(page).toMatch(/<a href="\/api\/staff\/test\/export\?kind=cases&amp;page=1" download=""[^>]*>Test cases \(none yet\)<\/a>/);
    expect(page).toContain('href="/staff/test/answers"');
    expect(page).toContain('href="/staff/test/cases"');
    expect(page).not.toContain("A test-case run is going");
    expect(page).not.toContain("Deletes every account, date, link, answer, report, safety case and email, and puts the clock back");
    // Once the reset is done, it says what stayed: not "everything is deleted", since test cases aren't.
    expect(RESET_DONE_TEXT).toBe(
      "Done: everything except staff accounts, the taxonomy and your test cases is deleted, the staff access log included, and the clock is back on real time. You're still signed in here.",
    );
  });

  it("says the AI is answering after a chat, with how many answers are still to grade, the cases and the run going", async () => {
    await answerChat(t);
    await seedTestCase(t);
    const { page, staff } = await panel();
    expect(page).toContain(escaped(`The AI is answering. Last reply just now from ${DEFAULT.label}, in 0.0 s.`));
    expect(page).toContain(escaped(RESPONDERS_TEXT.ai));
    expect(page).toContain("Answers (1 to grade)");
    expect(page).toContain("Test cases (1)");
    expect(page).toContain("Answers 1–1");
    expect(page).toContain("Test cases 1–1");
    expect(page).toMatch(/The latest \d+ calls/);
    // The panel reads no chat: nobody's words, and no access-log row.
    expect(page).not.toContain("river");
    expect(await t.ctx.db.select().from(staffAccessLog)).toEqual([]);

    t.llm.setHandler("extraction_experiment", () => "{}");
    const { run } = await startTestCaseRun(t.ctx, staff, { model: DEFAULT.id, effort: "low", caseId: null, confirmedAtMostUsd: 1000 });
    jar.clear();
    const again = (await panel()).page;
    expect(again).toContain(`href="/staff/test/runs/${run.id}"`);
    expect(again).toContain("A test-case run is going");
  });

  it("counts the answers to grade by the Answers page's own rule, so the number matches its filter", async () => {
    const { staff } = await panel();
    const graded = await answerChat(t);
    await saveGrade(t.ctx, staff, graded.responseId, { marks: [], missed: [], expectedSafetyFlag: null, verdict: "good", interviewerRating: null, badQuestions: [], notes: null });
    const notesOnly = await answerChat(t);
    await saveGrade(t.ctx, staff, notesOnly.responseId, { marks: [], missed: [], expectedSafetyFlag: null, verdict: null, interviewerRating: "okay", badQuestions: [], notes: null });
    const deleted = await answerChat(t);
    await t.ctx.db.update(interviews).set({ transcriptEnc: null, transcriptDeletedAt: t.ctx.clock.now() }).where(eq(interviews.id, deleted.interviewId));
    await answerChat(t, { extract: false });
    await answerChat(t);
    await answerQuickOnly(t);
    const overview = await testToolsOverview(t.ctx, staff);
    const toGrade = await listAnswers(t.ctx, staff, { filter: "to_grade" });
    const all = await listAnswers(t.ctx, staff, {});
    // The rated-only chat and the untouched one are still to grade; the graded, deleted and still-queued ones aren't.
    expect(overview).toMatchObject({ answers: 6, toGrade: 2, testCases: 0, activeRunId: null });
    expect(overview.toGrade).toBe(toGrade.answers.length);
    expect(overview.answers).toBe(all.answers.length);
    expect(overview.exportParts.map((part) => part.label)).toEqual(["Answers 1–6", "Test cases (none yet)"]);
  });

  it("names a refused setup in the provider's terms, and what to fix", async () => {
    await t.ctx.db.insert(testLlmCalls).values({
      id: randomUUID(),
      calledAt: t.clock.now(),
      purpose: "extraction",
      model: DEFAULT.id,
      effort: "medium",
      outcome: "config_error",
      configProblem: "billing",
      httpStatus: 402,
      latencyMs: 300,
    });
    const { page } = await panel();
    expect(page).toContain(escaped(configProblemText("billing", DEFAULT.label)));
    expect(page).toContain("refused: billing");
  });
});

describe("the test panel's words for a check and a call", () => {
  const DEFAULT = TEST_MODEL_CATALOG[0]!;
  const RETAINING = TEST_MODEL_CATALOG.find((spec) => spec.needsDataRetention)!;
  // The app uses the default model for chats and extraction, as the test config does.
  const models: Pick<TestModelOption, "id" | "needsDataRetention" | "usedFor">[] = TEST_MODEL_CATALOG.map((spec) => ({
    id: spec.id,
    needsDataRetention: spec.needsDataRetention,
    usedFor: { interview: spec.id === DEFAULT.id, extraction: spec.id === DEFAULT.id },
  }));
  const call = (fields: Partial<TestCallView>): TestCallView => ({
    id: randomUUID(),
    at: "2026-11-20T10:00:00.000Z",
    purpose: "model_check",
    model: DEFAULT.id,
    modelLabel: DEFAULT.label,
    servedModel: null,
    effort: "low",
    outcome: "ok",
    configProblem: null,
    errorClass: null,
    httpStatus: null,
    fallbackUsed: false,
    latencyMs: 900,
    usage: null,
    cost: { usd: null, approximate: false },
    ...fields,
  });

  it("says how a check went in one sentence or two", () => {
    expect(checkResultText(call({}), models)).toBe(`Checked ${DEFAULT.label} just now: it answered in 0.9 s.`);
    expect(checkResultText(call({ outcome: "config_error", configProblem: "authentication" }), models)).toBe(
      `Checked ${DEFAULT.label} just now. ${configProblemText("authentication", DEFAULT.label)}`,
    );
    // The app doesn't use this model, so the check says the status doesn't go by it.
    expect(checkResultText(call({ model: RETAINING.id, modelLabel: RETAINING.label, outcome: "provider_error", httpStatus: 400 }), models)).toBe(
      `Checked ${RETAINING.label} just now. ${DATA_RETENTION_TEXT} ${UNUSED_MODEL_TEXT}`,
    );
    expect(checkResultText(call({ model: RETAINING.id, modelLabel: RETAINING.label }), models)).toBe(
      `Checked ${RETAINING.label} just now: it answered in 0.9 s. The app doesn't use this model, so the status above doesn't go by this check.`,
    );
    expect(checkResultText(call({ outcome: "provider_error", httpStatus: 400 }), models)).toBe(
      `Checked ${DEFAULT.label} just now. The model provider had an error (400).`,
    );
    expect(checkResultText(call({ outcome: "timeout" }), models)).toBe(
      `Checked ${DEFAULT.label} just now. It didn't answer within ${TEST_TOOLS.modelCheckTimeoutMs / 1000} s.`,
    );
    expect(checkResultText(call({ outcome: "over_budget", latencyMs: 0 }), models)).toContain("the test tools' share of this hour's model calls is used up");
  });

  it("says how each call went in a few words, and lists one with its tokens and cost", () => {
    expect(callOutcomeText(call({}))).toBe("worked");
    expect(callOutcomeText(call({ outcome: "provider_error", httpStatus: 529 }))).toBe("provider error 529");
    expect(callOutcomeText(call({ outcome: "config_error", configProblem: "spend_limit" }))).toBe("refused: the spend limit was reached");
    expect(callOutcomeText(call({ outcome: "over_budget" }))).toBe("not sent: this hour's limit on model calls was used up");
    expect(
      recentCallText(
        call({ purpose: "interview_turn", fallbackUsed: true, usage: { inputTokens: 3412, outputTokens: 812, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: { usd: 0.0123, approximate: true } }),
      ),
    ).toBe(`Nov 20, 2026, 10:00 AM UTC · Interview questions · ${DEFAULT.label} at low effort (a fallback model answered) · worked · 0.9 s · 3,412 in · 812 out · ≈ $0.0123`);
  });

  it("names the models a check can call, and the tools' counts", () => {
    expect(modelOptionText({ label: "A model", usedFor: { interview: true, extraction: false } })).toBe("A model (chats)");
    expect(modelOptionText({ label: "A model", usedFor: { interview: false, extraction: false } })).toBe("A model");
    expect(answersLinkText(0, 0)).toBe("Answers (none yet)");
    expect(answersLinkText(4, 0)).toBe("Answers (4 answers, none to grade)");
    expect(answersLinkText(4, 3)).toBe("Answers (3 to grade)");
    expect(casesLinkText(12)).toBe("Test cases (12)");
  });
});

describe("the sign-in pages and the test panel anywhere else", () => {
  let other: TestContext;
  beforeAll(async () => {
    other = await createTestContext();
  });
  beforeEach(async () => {
    await other.reset();
    setAppContext(other.ctx);
  });
  afterAll(async () => {
    setAppContext(undefined);
    await other.close();
  });

  it("have no passcode field", async () => {
    expect(html(await LoginPage({ searchParams: Promise.resolve({}) }))).not.toContain("passcode");
    expect(html(await StaffLoginPage())).not.toContain("passcode");
  });

  it("have no test panel: a plain 404 for everyone, staff included, which looks like any unknown page", async () => {
    await expect(TestPanelPage()).rejects.toMatchObject({ digest: expect.stringContaining("404") });
    const { cookies } = await signedInStaff(other.ctx);
    jar.set(STAFF_SESSION_COOKIE, cookies[STAFF_SESSION_COOKIE]);
    await expect(TestPanelPage()).rejects.toMatchObject({ digest: expect.stringContaining("404") });
    expect(html(createElement(TestPanelNotFound))).toBe(html(createElement(NotFound)));
  });
});
