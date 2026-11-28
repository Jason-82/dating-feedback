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
const { default: TestPanelNotFound } = await import("@/app/staff/test/not-found");
const { default: LoginPage } = await import("@/app/login/page");
const { default: StaffLoginPage } = await import("@/app/staff/login/page");
const { default: TestPanelPage } = await import("@/app/staff/test/page");
const { StaffShell } = await import("@/app/staff/_components/StaffShell");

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
    expect(page).toContain('href="https://date-feedback-test.vercel.app/auth/verify#t=abc"');
    expect(page).not.toContain('href="https://elsewhere.example/phish"');
    expect(page).toContain("pretend@example.com");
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
