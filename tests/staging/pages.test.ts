import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { STAFF_SESSION_COOKIE } from "@/server/auth";
import { setAppContext } from "@/server/context";
import { TEST_ENVIRONMENT_BANNER } from "@/lib/copy";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { signedInStaff } from "./support";

/**
 * What the test environment adds to the pages: a banner on every page, the passcode field on both
 * sign-in pages, the test panel in the console's nav, and the panel itself, which is a plain 404
 * everywhere else. The pages read cookies through next/headers, stood in for here.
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

describe("the test environment's banner", () => {
  it("tops every page in the test environment", () => {
    vi.stubEnv("APP_ENV", "staging");
    const banner = `<p role="note"[^>]*>${TEST_ENVIRONMENT_BANNER.replace("'", "&#x27;").replace(".", "\\.")}</p>`;
    for (const [name, page] of PAGES) {
      expect(inRootLayout(page()), name).toMatch(new RegExp(`<body[^>]*>${banner}`));
    }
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
    // Nothing in the console shows transcripts or paraphrases, so the panel promises no tool for them.
    expect(page).not.toContain("inspection");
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
