import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { POST as resolveFlagRoute } from "@/app/api/admin/flags/[id]/resolve/route";
import { GET as metricsRoute } from "@/app/api/admin/metrics/route";
import { POST as closeCaseRoute } from "@/app/api/admin/safety/[id]/close/route";
import { POST as viewCaseRoute } from "@/app/api/admin/safety/[id]/view/route";
import { GET as queueRoute } from "@/app/api/admin/safety/route";
import { GET as otherLabelsRoute } from "@/app/api/admin/taxonomy/other/route";
import { POST as userActionRoute } from "@/app/api/admin/users/[id]/actions/route";
import { GET as userDetailRoute } from "@/app/api/admin/users/[id]/route";
import { POST as logoutRoute } from "@/app/api/auth/staff/logout/route";
import { POST as magicLinkRoute } from "@/app/api/auth/staff/magic-link/route";
import { POST as verifyRoute } from "@/app/api/auth/staff/verify/route";
import { getStaffForSession, requestMagicLink, SESSION_TIMING, STAFF_SESSION_COOKIE } from "@/server/auth";
import { moderationActions, moderationFlags, users } from "@/server/db/schema";
import { runDueJobs } from "@/server/jobs/runner";
import { createTestContext, type TestContext } from "../../helpers/context";
import { callRoute, useContextForRoutes, type CallOptions } from "../../helpers/http";
import { makeUser } from "../../helpers/fixtures";
import {
  accessLog,
  CASE_DETAILS,
  disableStaff,
  EVIL_ORIGIN,
  fileSafetyReport,
  signedInRequester,
  signedInStaff,
  storedCase,
  tokenFromEmailText,
} from "./support";

/**
 * Every admin route needs a staff session (spec: Endpoints, "Staff"), checked before anything else,
 * and every state-changing staff route refuses cross-site requests (Origin check).
 */

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext({ now: "2026-11-10T12:00:00.000Z" });
  useContextForRoutes(t.ctx);
});
beforeEach(async () => {
  await t.reset("2026-11-10T12:00:00.000Z");
});
afterAll(async () => {
  await t.close();
});

interface Target {
  caseId: string;
  flagId: string;
  userId: string;
}

/** A requester with an open safety case (which also opened a safety_report flag). */
async function makeTarget(): Promise<Target> {
  const user = await makeUser(t.ctx);
  const caseId = await fileSafetyReport(t, { userId: user.id });
  const [flag] = await t.ctx.db.select().from(moderationFlags).where(eq(moderationFlags.userId, user.id));
  return { caseId, flagId: flag!.id, userId: user.id };
}

type Extra = Pick<CallOptions<{ id: string }>, "cookies" | "headers" | "origin">;
type AdminCall = (target: Target, extra: Extra) => ReturnType<typeof callRoute>;

const ADMIN_ROUTES: [string, AdminCall][] = [
  ["GET /api/admin/safety", (_target, extra) => callRoute(queueRoute, { path: "/api/admin/safety", ...extra })],
  [
    "POST /api/admin/safety/[id]/view",
    ({ caseId }, extra) =>
      callRoute(viewCaseRoute, {
        path: `/api/admin/safety/${caseId}/view`,
        params: { id: caseId },
        body: { reason: "Reviewing the case" },
        ...extra,
      }),
  ],
  [
    "POST /api/admin/safety/[id]/close",
    ({ caseId }, extra) =>
      callRoute(closeCaseRoute, {
        path: `/api/admin/safety/${caseId}/close`,
        params: { id: caseId },
        body: { resolution: "no_action" },
        ...extra,
      }),
  ],
  [
    "POST /api/admin/flags/[id]/resolve",
    ({ flagId }, extra) =>
      callRoute(resolveFlagRoute, { method: "POST", path: `/api/admin/flags/${flagId}/resolve`, params: { id: flagId }, ...extra }),
  ],
  [
    "GET /api/admin/users/[id]",
    ({ userId }, extra) => callRoute(userDetailRoute, { path: `/api/admin/users/${userId}`, params: { id: userId }, ...extra }),
  ],
  [
    "POST /api/admin/users/[id]/actions",
    ({ userId }, extra) =>
      callRoute(userActionRoute, {
        path: `/api/admin/users/${userId}/actions`,
        params: { id: userId },
        body: { action: "suspend", reason: "Pattern of safety reports" },
        ...extra,
      }),
  ],
  ["GET /api/admin/taxonomy/other", (_target, extra) => callRoute(otherLabelsRoute, { path: "/api/admin/taxonomy/other", ...extra })],
  ["GET /api/admin/metrics", (_target, extra) => callRoute(metricsRoute, { path: "/api/admin/metrics", ...extra })],
];

/** Nothing any refused call could have touched has changed. */
async function expectNothingChanged(target: Target): Promise<void> {
  expect(await accessLog(t)).toEqual([]);
  expect(await storedCase(t, target.caseId)).toMatchObject({ status: "open", resolvedAt: null, contentDeletedAt: null });
  expect((await storedCase(t, target.caseId)).detailsEnc).not.toBeNull();
  const [flag] = await t.ctx.db.select().from(moderationFlags).where(eq(moderationFlags.id, target.flagId));
  expect(flag?.resolvedAt).toBeNull();
  const [user] = await t.ctx.db.select().from(users).where(eq(users.id, target.userId));
  expect(user?.status).toBe("active");
  expect(await t.ctx.db.select().from(moderationActions)).toEqual([]);
  expect(t.email.sent).toEqual([]);
}

describe("admin routes without a staff session", () => {
  const variants: [string, () => Promise<Extra>][] = [
    ["no cookie at all", async () => ({})],
    ["a requester session", async () => ({ cookies: (await signedInRequester(t)).cookies })],
    ["a requester's session token in the staff cookie", async () => ({ cookies: { [STAFF_SESSION_COOKIE]: (await signedInRequester(t)).token } })],
    ["a garbled staff cookie", async () => ({ headers: { cookie: `${STAFF_SESSION_COOKIE}=%E0%A4%A` } })],
    [
      "a disabled staff member's session",
      async () => {
        const { staff, cookies } = await signedInStaff(t);
        await disableStaff(t, staff.id);
        return { cookies };
      },
    ],
    [
      "an expired staff session",
      async () => {
        const { cookies } = await signedInStaff(t);
        t.clock.advance(SESSION_TIMING.staffLifetimeMs);
        return { cookies };
      },
    ],
  ];

  it.each(variants)("every admin route answers 401 to %s, and does nothing", async (_label, sessionFor) => {
    const target = await makeTarget();
    const extra = await sessionFor();

    for (const [name, call] of ADMIN_ROUTES) {
      const res = await call(target, extra);
      expect({ name, status: res.status, body: res.json }).toEqual({
        name,
        status: 401,
        body: { error: { code: "unauthorized", message: "Please sign in." } },
      });
      expect(res.text).not.toContain(CASE_DETAILS);
    }
    await expectNothingChanged(target);
  });

  it("checks the session before the body: a bad body without a session is still 401", async () => {
    const target = await makeTarget();

    const view = await callRoute(viewCaseRoute, { path: `/api/admin/safety/${target.caseId}/view`, params: { id: target.caseId }, body: {} });
    const close = await callRoute(closeCaseRoute, {
      path: `/api/admin/safety/${target.caseId}/close`,
      params: { id: target.caseId },
      body: { resolution: "nope" },
    });
    const act = await callRoute(userActionRoute, {
      path: `/api/admin/users/${target.userId}/actions`,
      params: { id: target.userId },
      rawBody: "not json",
    });

    expect([view.status, close.status, act.status]).toEqual([401, 401, 401]);
    await expectNothingChanged(target);
  });

  it("opens every admin route to a signed-in staff member (the same calls succeed)", async () => {
    const { cookies } = await signedInStaff(t);
    // The close and action calls change state, so each call gets its own target.
    for (const [name, call] of ADMIN_ROUTES) {
      const res = await call(await makeTarget(), { cookies });
      expect({ name, status: res.status }).toEqual({ name, status: 200 });
    }
  });
});

describe("cross-site requests to state-changing staff routes", () => {
  const refusedOrigins: [string, Extra][] = [
    ["another site's Origin", { origin: EVIL_ORIGIN }],
    ["no Origin and no Referer", { origin: null }],
    ["no Origin and another site's Referer", { origin: null, headers: { referer: `${EVIL_ORIGIN}/page` } }],
  ];

  it.each(refusedOrigins)("refuses admin POSTs with %s, even with a staff session", async (_label, origin) => {
    const target = await makeTarget();
    const { cookies } = await signedInStaff(t);

    for (const [name, call] of ADMIN_ROUTES.filter(([routeName]) => routeName.startsWith("POST"))) {
      const res = await call(target, { cookies, ...origin, headers: { ...origin.headers } });
      expect({ name, status: res.status, code: res.json?.error?.code }).toEqual({ name, status: 403, code: "forbidden" });
      expect(res.text).not.toContain(CASE_DETAILS);
    }
    await expectNothingChanged(target);
  });

  it.each(refusedOrigins)("refuses staff sign-in, verify and sign-out with %s", async (_label, origin) => {
    const staffMember = await signedInStaff(t, { email: "mod@example.com" });
    await requestMagicLink(t.ctx, { email: "mod@example.com", purpose: "staff", ip: "203.0.113.9" });
    await runDueJobs(t.ctx);
    const token = tokenFromEmailText(t.email.sent.at(-1)?.text);
    t.email.clear();

    const link = await callRoute(magicLinkRoute, { path: "/api/auth/staff/magic-link", body: { email: "mod@example.com" }, ...origin });
    const verify = await callRoute(verifyRoute, { path: "/api/auth/staff/verify", body: { token }, ...origin });
    const out = await callRoute(logoutRoute, { method: "POST", path: "/api/auth/staff/logout", cookies: staffMember.cookies, ...origin });

    for (const res of [link, verify, out]) {
      expect(res.status).toBe(403);
      expect(res.json).toMatchObject({ error: { code: "forbidden" } });
      expect(res.headers.getSetCookie()).toEqual([]);
    }
    // The refused sign-in request queued no job.
    expect(await runDueJobs(t.ctx)).toMatchObject({ claimed: 0 });
    expect(t.email.sent).toEqual([]);
    // The link wasn't spent and the session wasn't ended.
    expect(await getStaffForSession(t.ctx, staffMember.token)).not.toBeNull();
    const retry = await callRoute(verifyRoute, { path: "/api/auth/staff/verify", body: { token } });
    expect(retry.status).toBe(200);
  });

  it("accepts a same-origin Referer when the browser sent no Origin", async () => {
    const target = await makeTarget();
    const { cookies } = await signedInStaff(t);

    const res = await callRoute(viewCaseRoute, {
      path: `/api/admin/safety/${target.caseId}/view`,
      params: { id: target.caseId },
      body: { reason: "Reviewing the case" },
      cookies,
      origin: null,
      headers: { referer: `http://localhost:3000/staff/cases/${target.caseId}` },
    });

    expect(res.status).toBe(200);
  });

  it("serves the read-only GETs without an Origin header (safe methods aren't checked)", async () => {
    const target = await makeTarget();
    const { cookies } = await signedInStaff(t);

    const queue = await callRoute(queueRoute, { path: "/api/admin/safety", cookies, origin: null });
    const detail = await callRoute(userDetailRoute, { path: `/api/admin/users/${target.userId}`, params: { id: target.userId }, cookies, origin: null });

    expect([queue.status, detail.status]).toEqual([200, 200]);
  });
});
