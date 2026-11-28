import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { DELETE as deleteAccount, GET as getAccount, PATCH as patchAccount } from "@/app/api/account/route";
import { GET as exportAccount } from "@/app/api/account/export/route";
import { POST as onboard } from "@/app/api/account/onboarding/route";
import { GET as listDates, POST as createDate } from "@/app/api/dates/route";
import { DELETE as deleteDate, GET as getDate, PATCH as patchDate } from "@/app/api/dates/[id]/route";
import { POST as createLink } from "@/app/api/dates/[id]/request/route";
import { GET as listReports } from "@/app/api/reports/route";
import { GET as getReport } from "@/app/api/reports/[id]/route";
import { POST as rateReport } from "@/app/api/reports/[id]/rating/route";
import { GET as getAllTime } from "@/app/api/reports/all-time/route";
import { GET as getStats } from "@/app/api/stats/route";
import { SESSION_COOKIE } from "@/server/auth";
import { addDays, DAY_MS, MINUTE_MS } from "@/server/clock";
import { hashToken } from "@/server/crypto/tokens";
import { authSessions } from "@/server/db/schema";
import { createTestContext, type TestContext } from "../../helpers/context";
import { callRoute, useContextForRoutes } from "../../helpers/http";
import { setCookieNamed } from "../entry/support";
import { signedInRequester } from "./support";

/**
 * Sliding requester sessions (security review P3). Only a route that sends the renewed sid cookie
 * may slide the session: one slid without it outlives the browser's cookie, which signs an active
 * requester out at the old 30-day mark, and the app's keep-alive then finds nothing left to renew.
 */

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext();
  useContextForRoutes(t.ctx);
});
beforeEach(async () => {
  await t.reset();
});
afterAll(async () => {
  await t.close();
});

const ID = randomUUID();
type Call = (cookies: Record<string, string>) => ReturnType<typeof callRoute>;

/**
 * Every requester route that reads the session without sending a cookie, called the simplest way
 * that gets past sign-in. Writes get an empty body or an unknown id, so nothing changes.
 */
const ROUTES_THAT_SEND_NO_COOKIE: [string, Call][] = [
  ["GET /api/dates", (cookies) => callRoute(listDates, { path: "/api/dates", cookies })],
  ["POST /api/dates", (cookies) => callRoute(createDate, { method: "POST", path: "/api/dates", body: {}, cookies })],
  ["GET /api/dates/[id]", (cookies) => callRoute(getDate, { path: `/api/dates/${ID}`, params: { id: ID }, cookies })],
  ["PATCH /api/dates/[id]", (cookies) => callRoute(patchDate, { method: "PATCH", path: `/api/dates/${ID}`, params: { id: ID }, body: {}, cookies })],
  ["DELETE /api/dates/[id]", (cookies) => callRoute(deleteDate, { method: "DELETE", path: `/api/dates/${ID}`, params: { id: ID }, cookies })],
  ["POST /api/dates/[id]/request", (cookies) => callRoute(createLink, { method: "POST", path: `/api/dates/${ID}/request`, params: { id: ID }, body: {}, cookies })],
  ["GET /api/stats", (cookies) => callRoute(getStats, { path: "/api/stats", cookies })],
  ["GET /api/reports", (cookies) => callRoute(listReports, { path: "/api/reports", cookies })],
  ["GET /api/reports/[id]", (cookies) => callRoute(getReport, { path: `/api/reports/${ID}`, params: { id: ID }, cookies })],
  ["POST /api/reports/[id]/rating", (cookies) => callRoute(rateReport, { method: "POST", path: `/api/reports/${ID}/rating`, params: { id: ID }, body: {}, cookies })],
  ["GET /api/reports/all-time", (cookies) => callRoute(getAllTime, { path: "/api/reports/all-time", cookies })],
  ["GET /api/account/export", (cookies) => callRoute(exportAccount, { path: "/api/account/export", cookies })],
  ["POST /api/account/onboarding", (cookies) => callRoute(onboard, { method: "POST", path: "/api/account/onboarding", body: {}, cookies })],
  ["DELETE /api/account", (cookies) => callRoute(deleteAccount, { method: "DELETE", path: "/api/account", body: {}, cookies })],
];

async function serverExpiry(cookies: Record<string, string>): Promise<Date | undefined> {
  const [row] = await t.ctx.db.select().from(authSessions).where(eq(authSessions.tokenHash, hashToken(cookies[SESSION_COOKIE]!)));
  return row?.expiresAt;
}

/** When the browser drops the sid cookie this response set: now plus its Max-Age. */
function cookieExpiry(headers: Headers): Date | undefined {
  const sid = setCookieNamed(headers, SESSION_COOKIE);
  return sid ? new Date(t.clock.now().getTime() + Number(sid.attributes["max-age"]) * 1000) : undefined;
}

describe("requester session renewal", () => {
  it("is never done by a route that sends no cookie, even with the session past its halfway mark", async () => {
    const { cookies } = await signedInRequester(t.ctx);
    const signedInUntil = await serverExpiry(cookies);
    t.clock.advance(16 * DAY_MS);

    for (const [name, call] of ROUTES_THAT_SEND_NO_COOKIE) {
      const response = await call(cookies);
      expect(response.status, name).not.toBe(401);
      expect(response.status, name).toBeLessThan(500);
      expect(setCookieNamed(response.headers, SESSION_COOKIE), name).toBeUndefined();
      expect(await serverExpiry(cookies), name).toEqual(signedInUntil);
    }
  });

  it("is done by the app's keep-alive call after them, which moves the cookie and the session together", async () => {
    const { cookies } = await signedInRequester(t.ctx);
    t.clock.advance(16 * DAY_MS);
    expect((await callRoute(listDates, { path: "/api/dates", cookies })).status).toBe(200);
    t.clock.advance(MINUTE_MS);

    const keepAlive = await callRoute(getAccount, { path: "/api/account", cookies });

    expect(keepAlive.status).toBe(200);
    expect(setCookieNamed(keepAlive.headers, SESSION_COOKIE)).toMatchObject({ value: cookies[SESSION_COOKIE], attributes: { "max-age": String(30 * 24 * 60 * 60) } });
    expect(await serverExpiry(cookies)).toEqual(addDays(t.clock.now(), 30));
    expect(cookieExpiry(keepAlive.headers)).toEqual(await serverExpiry(cookies));
  });

  it("isn't done by PATCH /api/account, so a refused update can't slide the session without its cookie", async () => {
    const { cookies } = await signedInRequester(t.ctx);
    const signedInUntil = await serverExpiry(cookies);
    t.clock.advance(16 * DAY_MS);

    // Refused (digits aren't allowed in a first name) and accepted updates alike leave the session as it was.
    const refused = await callRoute(patchAccount, { method: "PATCH", path: "/api/account", body: { firstName: "Sam2" }, cookies });
    expect(refused.status).toBe(400);
    const patched = await callRoute(patchAccount, { method: "PATCH", path: "/api/account", body: { timeZone: "America/Chicago" }, cookies });
    expect(patched.status).toBe(200);
    expect(cookieExpiry(refused.headers)).toBeUndefined();
    expect(cookieExpiry(patched.headers)).toBeUndefined();
    expect(await serverExpiry(cookies)).toEqual(signedInUntil);

    // The app's next load renews and sends the cookie with the new expiry.
    const keepAlive = await callRoute(getAccount, { path: "/api/account", cookies });
    expect(cookieExpiry(keepAlive.headers)).toEqual(addDays(t.clock.now(), 30));
    expect(await serverExpiry(cookies)).toEqual(addDays(t.clock.now(), 30));
  });

  it("keeps an active requester signed in past the first 30 days", async () => {
    const { cookies } = await signedInRequester(t.ctx);
    let browserDropsCookieAt = addDays(t.clock.now(), 30);

    // A requester who opens the app every few days and edits dates in it.
    for (let day = 4; day <= 40; day += 4) {
      t.clock.advance(4 * DAY_MS);
      expect(t.clock.now().getTime(), `day ${day}`).toBeLessThan(browserDropsCookieAt.getTime());
      expect((await callRoute(listDates, { path: "/api/dates", cookies })).status, `day ${day}`).toBe(200);
      const keepAlive = await callRoute(getAccount, { path: "/api/account", cookies });
      expect(keepAlive.status, `day ${day}`).toBe(200);
      browserDropsCookieAt = cookieExpiry(keepAlive.headers) ?? browserDropsCookieAt;
      expect(browserDropsCookieAt, `day ${day}`).toEqual(await serverExpiry(cookies));
    }
  });
});
