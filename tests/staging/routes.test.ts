import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createValidFileMatcher } from "next/dist/server/lib/find-page-file";
import nextConfig, { pageExtensions } from "../../next.config";
import { GET as getClock, POST as jumpClock } from "@/app/api/staff/test/clock/route.staging";
import { POST as runJobs } from "@/app/api/staff/test/jobs/route.staging";
import { GET as getOutbox } from "@/app/api/staff/test/outbox/route.staging";
import { POST as reset } from "@/app/api/staff/test/reset/route.staging";
import { createSession, getStaffForSession, SESSION_COOKIE, STAFF_SESSION_COOKIE } from "@/server/auth";
import { jobs, staffUsers, testSettings, users } from "@/server/db/schema";
import { createStagingTestContext, createTestContext, STAGING_PASSCODE, STAGING_URL, type StagingTestContext, type TestContext } from "../helpers/context";
import { callRoute, cookiesFrom, useContextForRoutes, type CallOptions } from "../helpers/http";
import { makeUser } from "../helpers/fixtures";
import { signedInStaff } from "./support";

/**
 * The test panel's API (/api/staff/test/*): 404 outside the test environment for everyone, before
 * any other check; in the test environment, staff only, with the Origin check on every change. The
 * last two groups read the test environment's folders as they are, so a page or route added there
 * is held to the same locks without this file changing: built only for the test environment, routes
 * stagingOnly and staff-only, pages behind requireTestStaffPage, links that never prefetch, and
 * nothing rendered as raw HTML.
 */

const NOW = "2026-11-20T10:00:00.000Z";
type Extra = Pick<CallOptions<Record<string, never>>, "cookies" | "origin">;

const ROUTES: [string, (extra: Extra) => ReturnType<typeof callRoute>][] = [
  ["GET /api/staff/test/clock", (extra) => callRoute(getClock, { path: "/api/staff/test/clock", ...extra })],
  [
    "POST /api/staff/test/clock",
    (extra) => callRoute(jumpClock, { path: "/api/staff/test/clock", body: { jump: "to", at: "2026-11-20T11:00:00.000Z" }, ...extra }),
  ],
  ["POST /api/staff/test/jobs", (extra) => callRoute(runJobs, { path: "/api/staff/test/jobs", method: "POST", body: {}, ...extra })],
  ["GET /api/staff/test/outbox", (extra) => callRoute(getOutbox, { path: "/api/staff/test/outbox", ...extra })],
  ["POST /api/staff/test/reset", (extra) => callRoute(reset, { path: "/api/staff/test/reset", body: { passcode: STAGING_PASSCODE }, ...extra })],
];

describe("the test panel's API outside the test environment", () => {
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

  it.each(ROUTES)("%s answers 404 to everyone, staff and cross-site callers included, and does nothing", async (_name, call) => {
    const user = await makeUser(t.ctx);
    const staff = await signedInStaff(t.ctx);
    const requesterSession = await createSession(t.ctx, { userId: user.id });
    for (const extra of [
      {},
      { cookies: staff.cookies },
      { cookies: { [SESSION_COOKIE]: requesterSession.token } },
      { cookies: staff.cookies, origin: "https://evil.example" },
      { cookies: staff.cookies, origin: null },
    ] satisfies Extra[]) {
      const res = await call(extra);
      expect(res.status).toBe(404);
      expect(res.json).toEqual({ error: { code: "not_found", message: "Not found." } });
    }
    expect(await t.ctx.db.select().from(jobs)).toEqual([]);
    expect(await t.ctx.db.select().from(testSettings)).toEqual([]);
    expect(await t.ctx.db.select().from(users)).toHaveLength(1);
  });
});

describe("the test panel's API in the test environment", () => {
  let t: StagingTestContext;
  beforeAll(async () => {
    t = await createStagingTestContext({ now: NOW });
  });
  beforeEach(async () => {
    await t.reset(NOW);
    useContextForRoutes(t.ctx);
  });
  afterAll(async () => {
    await t.close();
  });

  it.each(ROUTES)("%s refuses anyone but signed-in, active staff", async (_name, call) => {
    const user = await makeUser(t.ctx);
    const requesterSession = await createSession(t.ctx, { userId: user.id });
    const disabled = await signedInStaff(t.ctx);
    await t.ctx.db.update(staffUsers).set({ disabledAt: t.ctx.clock.now() }).where(eq(staffUsers.id, disabled.staff.id));
    for (const cookies of [undefined, { [SESSION_COOKIE]: requesterSession.token }, disabled.cookies, { [STAFF_SESSION_COOKIE]: "not-a-session" }]) {
      const res = await call({ cookies, origin: STAGING_URL });
      expect(res.status).toBe(401);
    }
    expect(await t.ctx.db.select().from(testSettings)).toEqual([]);
    expect(await t.ctx.db.select().from(users)).toHaveLength(1);
  });

  it.each(ROUTES.filter(([name]) => name.startsWith("POST")))("%s refuses a cross-site request, even from staff", async (_name, call) => {
    const { cookies } = await signedInStaff(t.ctx);
    for (const origin of ["https://evil.example", null]) {
      const res = await call({ cookies, origin });
      expect(res.status).toBe(403);
    }
    expect(await t.ctx.db.select().from(testSettings)).toEqual([]);
  });

  it("serves staff: the clock, a jump with its run, a run of jobs, the outbox", async () => {
    const { cookies } = await signedInStaff(t.ctx);
    const extra = { cookies, origin: STAGING_URL };
    expect((await ROUTES[0]![1](extra)).json).toEqual({ clock: { now: NOW, offsetMs: 0, nextReleaseAt: "2026-12-01T15:00:00.000Z" } });

    const jumped = await ROUTES[1]![1](extra);
    expect(jumped.status).toBe(200);
    expect(jumped.json).toMatchObject({ clock: { now: "2026-11-20T11:00:00.000Z", offsetMs: 3_600_000 }, signedOut: false });
    expect(jumped.json.ran).toMatchObject({ scheduled: 3, claimed: 3, done: 3, failed: 0 });

    expect((await ROUTES[2]![1](extra)).json).toEqual({ ran: { scheduled: 0, claimed: 0, done: 0, retried: 0, failed: 0, deferred: 0, releases: [], extractionsPending: 0 } });
    expect((await ROUTES[3]![1](extra)).json).toEqual({ emails: [] });
  });

  it("says when a jump ended the staff session, which lasts 12 hours of test time", async () => {
    const { cookies } = await signedInStaff(t.ctx);
    const res = await callRoute(jumpClock, { path: "/api/staff/test/clock", body: { jump: "one_day" }, cookies, origin: STAGING_URL });
    expect(res.json).toMatchObject({ clock: { now: "2026-11-21T10:00:00.000Z" }, signedOut: true });
  });

  it("refuses a malformed jump, and a jump into the past", async () => {
    const { cookies } = await signedInStaff(t.ctx);
    for (const body of [{ jump: "backwards" }, { jump: "to" }, { jump: "to", at: "tomorrow" }, { jump: "to", at: "2026-11-19T10:00:00.000Z" }]) {
      const res = await callRoute(jumpClock, { path: "/api/staff/test/clock", body, cookies, origin: STAGING_URL });
      expect(res.status).toBe(400);
    }
    expect(await t.ctx.db.select().from(jobs)).toEqual([]);
  });

  it("resets with the passcode and signs the staff member straight back in; a wrong passcode changes nothing", async () => {
    const { staff, cookies } = await signedInStaff(t.ctx);
    await makeUser(t.ctx);
    const wrong = await callRoute(reset, { path: "/api/staff/test/reset", body: { passcode: "not it" }, cookies, origin: STAGING_URL });
    expect(wrong.status).toBe(403);
    expect(await t.ctx.db.select().from(users)).toHaveLength(1);

    const res = await ROUTES[4]![1]({ cookies, origin: STAGING_URL });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, clock: { now: NOW, offsetMs: 0, nextReleaseAt: "2026-12-01T15:00:00.000Z" } });
    expect(await t.ctx.db.select().from(users)).toEqual([]);
    expect(await getStaffForSession(t.ctx, cookies[STAFF_SESSION_COOKIE])).toBeNull();
    const fresh = cookiesFrom(res.headers);
    expect(fresh.raw[0]).toMatch(/; HttpOnly; SameSite=Lax; Secure; Max-Age=43200$/);
    expect((await getStaffForSession(t.ctx, fresh.values[STAFF_SESSION_COOKIE]))?.id).toBe(staff.id);
  });
});

/** Every file under the test panel's folders, relative to the repository. */
const TEST_ENVIRONMENT_FILES = ["src/app/staff/test", "src/app/api/staff/test"].flatMap((dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name)),
);
/** Names Next gives a meaning to inside the app folder. */
const SPECIAL_FILE = /^(page|route|layout|template|default|loading|error|not-found|forbidden|unauthorized)\./;
const SPECIAL_FILES = TEST_ENVIRONMENT_FILES.filter((file) => SPECIAL_FILE.test(basename(file))).sort();

describe("the test environment's paths in every other build", () => {
  const STANDARD = ["tsx", "ts", "jsx", "js"];

  it("are page.staging.tsx and route.staging.ts files, every special file in their folders, the panel's first six among them", () => {
    expect(SPECIAL_FILES.filter((file) => !/\.staging\.tsx?$/.test(file))).toEqual([]);
    expect(SPECIAL_FILES).toEqual(
      expect.arrayContaining([
        "src/app/api/staff/test/clock/route.staging.ts",
        "src/app/api/staff/test/jobs/route.staging.ts",
        "src/app/api/staff/test/outbox/route.staging.ts",
        "src/app/api/staff/test/reset/route.staging.ts",
        "src/app/staff/test/not-found.staging.tsx",
        "src/app/staff/test/page.staging.tsx",
      ]),
    );
  });

  it("are left out of every other build: no page or route there, so each is an unknown URL whatever the request", () => {
    for (const env of [{}, { APP_ENV: "production" }, { APP_ENV: "development" }, { APP_ENV: "test" }, { NODE_ENV: "production" }, { APP_ENV: " " }, { VERCEL: "1" }]) {
      expect(pageExtensions(env), JSON.stringify(env)).toEqual(STANDARD);
      const matcher = createValidFileMatcher(pageExtensions(env), undefined);
      for (const file of TEST_ENVIRONMENT_FILES) expect(matcher.isAppRouterPage(file), file).toBe(false);
      // The rest of the app is untouched.
      expect(matcher.isAppRouterPage("src/app/staff/page.tsx")).toBe(true);
      expect(matcher.isAppRouterRoute("src/app/api/admin/metrics/route.ts")).toBe(true);
    }
    // The next.config.ts the build reads is the one the tests run under (APP_ENV=test).
    expect(nextConfig.pageExtensions).toEqual(STANDARD);
  });

  it("are pages and routes in the test environment's own build", () => {
    for (const env of [{ APP_ENV: "staging" }, { APP_ENV: " staging " }, { NODE_ENV: "staging" }]) {
      const matcher = createValidFileMatcher(pageExtensions(env), undefined);
      expect(matcher.isAppRouterPage("src/app/staff/test/page.staging.tsx"), JSON.stringify(env)).toBe(true);
      for (const name of ["clock", "jobs", "outbox", "reset"]) {
        expect(matcher.isAppRouterRoute(`src/app/api/staff/test/${name}/route.staging.ts`), name).toBe(true);
      }
      for (const file of SPECIAL_FILES.filter((f) => /^(page|route)\./.test(basename(f)))) {
        expect(matcher.isAppRouterPage(file), file).toBe(true);
      }
      expect(matcher.isAppRouterPage("src/app/staff/page.tsx")).toBe(true);
    }
  });
});

describe("every entry point of the test environment", () => {
  const read = (file: string) => readFileSync(file, "utf8");
  const ROUTE_FILES = SPECIAL_FILES.filter((file) => basename(file) === "route.staging.ts");
  const PAGE_FILES = SPECIAL_FILES.filter((file) => basename(file) === "page.staging.tsx");
  const HANDLER = /export\s+(?:const|(?:async\s+)?function)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g;

  it("is a route() handler that is stagingOnly and asks for signed-in staff, for every method of every route", () => {
    expect(ROUTE_FILES.length).toBeGreaterThanOrEqual(4);
    for (const file of ROUTE_FILES) {
      const text = read(file);
      const handlers = [...text.matchAll(HANDLER)];
      expect(handlers.length, file).toBeGreaterThan(0);
      handlers.forEach((handler, i) => {
        const block = text.slice(handler.index, handlers[i + 1]?.index ?? text.length);
        const name = `${file} ${handler[1]}`;
        expect(block, name).toMatch(/^export\s+const\s+\w+\s*=\s*route\(/);
        expect(block, name).toContain("stagingOnly: true");
        expect(block, name).toContain("requireStaff(");
      });
    }
  });

  it("is a page that starts with requireTestStaffPage(, or checks isStaging( and then requireStaffPage(", () => {
    expect(PAGE_FILES.length).toBeGreaterThanOrEqual(1);
    for (const file of PAGE_FILES) {
      const text = read(file);
      expect(text.includes("requireTestStaffPage(") || (text.includes("isStaging(") && text.includes("requireStaffPage(")), file).toBe(true);
    }
  });

  it("renders no raw HTML, and links without prefetching (opening a page can write the access log)", () => {
    const pages = TEST_ENVIRONMENT_FILES.filter((file) => file.startsWith(join("src", "app", "staff", "test")) && /\.tsx?$/.test(file));
    expect(pages.filter((file) => read(file).includes("dangerouslySetInnerHTML"))).toEqual([]);
    const prefetching: string[] = [];
    for (const file of pages.filter((f) => f.endsWith(".tsx"))) {
      const text = read(file);
      for (const match of text.matchAll(/<Link(?:Button)?\b/g)) {
        const tag = openingTag(text, match.index);
        if (!tag.includes("prefetch={false}")) prefetching.push(`${file}: ${tag.slice(0, 60)}`);
      }
    }
    expect(prefetching).toEqual([]);
  });
});

/** The opening JSX tag starting at `start`: up to its ">", skipping any inside {...}. */
function openingTag(text: string, start: number): string {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (char === "{") depth += 1;
    else if (char === "}") depth -= 1;
    else if (char === ">" && depth === 0) return text.slice(start, i + 1);
  }
  return text.slice(start);
}
