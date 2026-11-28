import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { GET as getClock, POST as jumpClock } from "@/app/api/staff/test/clock/route";
import { POST as runJobs } from "@/app/api/staff/test/jobs/route";
import { GET as getOutbox } from "@/app/api/staff/test/outbox/route";
import { POST as reset } from "@/app/api/staff/test/reset/route";
import { createSession, getStaffForSession, SESSION_COOKIE, STAFF_SESSION_COOKIE } from "@/server/auth";
import { jobs, staffUsers, testSettings, users } from "@/server/db/schema";
import { createStagingTestContext, createTestContext, STAGING_PASSCODE, STAGING_URL, type StagingTestContext, type TestContext } from "../helpers/context";
import { callRoute, cookiesFrom, useContextForRoutes, type CallOptions } from "../helpers/http";
import { makeUser } from "../helpers/fixtures";
import { signedInStaff } from "./support";

/**
 * The test panel's API (/api/staff/test/*): 404 outside the test environment for everyone, before
 * any other check; in the test environment, staff only, with the Origin check on every change.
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

    expect((await ROUTES[2]![1](extra)).json).toEqual({ ran: { scheduled: 0, claimed: 0, done: 0, retried: 0, failed: 0, deferred: 0 } });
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
