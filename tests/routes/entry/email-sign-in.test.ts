import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MINUTE_MS } from "@/server/clock";
import { authSessions, users } from "@/server/db/schema";
import { VerifyMagicLinkResponse } from "@/lib/contracts";
import {
  createSession,
  getStaffForSession,
  getUserForSession,
  MAGIC_LINK_EXPIRED_MESSAGE,
  SESSION_COOKIE,
  STAFF_SESSION_COOKIE,
} from "@/server/auth";
import { POST as requestLink } from "@/app/api/auth/magic-link/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { POST as logout } from "@/app/api/auth/logout/route";
import { GET as getAccount } from "@/app/api/account/route";
import { createTestContext, type TestContext } from "../../helpers/context";
import { makeStaff, makeUser } from "../../helpers/fixtures";
import { callRoute, useContextForRoutes } from "../../helpers/http";
import { setCookieNamed, setCookies, signedInRequester, tokenFromEmail } from "./support";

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

function postMagicLink(email: string, options: { origin?: string | null; ip?: string } = {}) {
  return callRoute(requestLink, {
    method: "POST",
    path: "/api/auth/magic-link",
    body: { email },
    origin: options.origin,
    headers: { "x-forwarded-for": options.ip ?? "203.0.113.7" },
  });
}

function postVerify(token: string, options: { origin?: string | null } = {}) {
  return callRoute(verify, { method: "POST", path: "/api/auth/verify", body: { token }, origin: options.origin });
}

/** Requests a link through the route and returns the token from the email it sent. */
async function linkTokenFor(email: string): Promise<string> {
  const res = await postMagicLink(email);
  expect(res.status).toBe(200);
  return tokenFromEmail(t.email.sent.at(-1));
}

describe("POST /api/auth/magic-link", () => {
  it("answers the same for a known and an unknown email, and creates no account", async () => {
    await makeUser(t.ctx, { email: "known@example.com" });

    const known = await postMagicLink("known@example.com");
    const unknown = await postMagicLink("unknown@example.com");

    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(known.json).toEqual({ ok: true });
    expect(unknown.text).toBe(known.text);
    expect(setCookies(known.headers)).toEqual([]);
    expect(setCookies(unknown.headers)).toEqual([]);
    expect(t.email.sent.map((m) => m.to)).toEqual(["known@example.com", "unknown@example.com"]);
    expect(await t.ctx.db.select().from(users)).toHaveLength(1);
  });

  it("refuses a cross-origin POST, and one with no Origin or Referer, without sending anything", async () => {
    const crossSite = await postMagicLink("person@example.com", { origin: "https://evil.example" });
    const noOrigin = await postMagicLink("person@example.com", { origin: null });

    for (const res of [crossSite, noOrigin]) {
      expect(res.status).toBe(403);
      // The message says where the app works, for someone who opened it at another of its addresses.
      expect(res.json).toEqual({ error: { code: "forbidden", message: "Cross-site request blocked. Use the app at http://localhost:3000 and try again." } });
    }
    expect(t.email.sent).toHaveLength(0);
  });

  it("rejects an invalid email address without sending anything", async () => {
    const res = await postMagicLink("not-an-email");

    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe("bad_request");
    expect(res.text).not.toContain("not-an-email");
    expect(t.email.sent).toHaveLength(0);
  });

  it("asks a network that has sent too many requests to wait", async () => {
    for (let i = 0; i < 20; i++) {
      expect((await postMagicLink(`person${i}@example.com`, { ip: "198.51.100.4" })).status).toBe(200);
    }

    const res = await postMagicLink("one-more@example.com", { ip: "198.51.100.4" });

    expect(res.status).toBe(429);
    expect(res.json.error.code).toBe("rate_limited");
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await postMagicLink("other-network@example.com", { ip: "198.51.100.5" })).status).toBe(200);
  });

  it("never logs the email address or the network address", async () => {
    await postMagicLink("private.person@example.com", { ip: "192.0.2.55" });

    const logged = JSON.stringify(t.logger.entries);
    expect(logged).not.toContain("private.person");
    expect(logged).not.toContain("192.0.2.55");
  });
});

describe("POST /api/auth/verify", () => {
  it("signs a new requester in with an HttpOnly, SameSite=Lax session cookie and sends them to onboarding", async () => {
    const token = await linkTokenFor("new.person@example.com");

    const res = await postVerify(token);

    expect(res.status).toBe(200);
    expect(VerifyMagicLinkResponse.parse(res.json)).toEqual({ ok: true, next: "/onboarding" });
    const sid = setCookieNamed(res.headers, SESSION_COOKIE);
    expect(sid?.attributes).toEqual({ path: "/", httponly: true, samesite: "Lax", "max-age": String(30 * 24 * 60 * 60) });
    expect(sid?.value).not.toBe("");
    expect(res.text).not.toContain(sid!.value);

    const me = await callRoute(getAccount, { path: "/api/account", cookies: { [SESSION_COOKIE]: sid!.value } });
    expect(me.status).toBe(200);
    expect(me.json.user).toMatchObject({ email: "new.person@example.com", onboarded: false });
  });

  it("sends an onboarded requester to the dashboard", async () => {
    await makeUser(t.ctx, { email: "sam@example.com" });
    const token = await linkTokenFor("sam@example.com");

    const res = await postVerify(token);

    expect(res.json).toEqual({ ok: true, next: "/dashboard" });
  });

  it("refuses a link that was already used, with the safe message and no cookie", async () => {
    const token = await linkTokenFor("once@example.com");
    expect((await postVerify(token)).status).toBe(200);

    const again = await postVerify(token);

    expect(again.status).toBe(401);
    expect(again.json).toEqual({ error: { code: "unauthorized", message: MAGIC_LINK_EXPIRED_MESSAGE } });
    expect(setCookies(again.headers)).toEqual([]);
    expect(await t.ctx.db.select().from(authSessions)).toHaveLength(1);
  });

  it("refuses an expired link with the same message", async () => {
    const token = await linkTokenFor("late@example.com");
    t.clock.advance(15 * MINUTE_MS);

    const res = await postVerify(token);

    expect(res.status).toBe(401);
    expect(res.json).toEqual({ error: { code: "unauthorized", message: MAGIC_LINK_EXPIRED_MESSAGE } });
    expect(await t.ctx.db.select().from(users)).toHaveLength(0);
  });

  it("gives a token it never issued the same answer as an expired one", async () => {
    const res = await postVerify("A".repeat(43));

    expect(res.status).toBe(401);
    expect(res.json).toEqual({ error: { code: "unauthorized", message: MAGIC_LINK_EXPIRED_MESSAGE } });
  });

  it("refuses a cross-origin POST and leaves the link usable", async () => {
    const token = await linkTokenFor("person@example.com");

    const crossSite = await postVerify(token, { origin: "https://evil.example" });

    expect(crossSite.status).toBe(403);
    expect(setCookies(crossSite.headers)).toEqual([]);
    expect((await postVerify(token)).status).toBe(200);
  });
});

describe("POST /api/auth/logout", () => {
  it("ends the session and clears the cookie", async () => {
    const { session, cookies } = await signedInRequester(t);

    const res = await callRoute(logout, { method: "POST", path: "/api/auth/logout", cookies });

    expect(res.status).toBe(204);
    expect(res.text).toBe("");
    expect(setCookies(res.headers)).toEqual([
      { name: SESSION_COOKIE, value: "", attributes: { path: "/", httponly: true, samesite: "Lax", "max-age": "0" } },
    ]);
    expect(await getUserForSession(t.ctx, session.token)).toBeNull();
    expect((await callRoute(getAccount, { path: "/api/account", cookies })).status).toBe(401);
  });

  it("is safe when already signed out", async () => {
    const res = await callRoute(logout, { method: "POST", path: "/api/auth/logout" });

    expect(res.status).toBe(204);
    expect(setCookieNamed(res.headers, SESSION_COOKIE)?.attributes["max-age"]).toBe("0");
  });

  it("ends only the requester session: a staff console session in the same browser stays", async () => {
    const requester = await signedInRequester(t);
    const staff = await makeStaff(t.ctx);
    const staffSession = await createSession(t.ctx, { staffId: staff.id });

    const res = await callRoute(logout, {
      method: "POST",
      path: "/api/auth/logout",
      cookies: { ...requester.cookies, [STAFF_SESSION_COOKIE]: staffSession.token },
    });

    expect(res.status).toBe(204);
    expect(setCookies(res.headers).map((c) => c.name)).toEqual([SESSION_COOKIE]);
    expect(await getUserForSession(t.ctx, requester.session.token)).toBeNull();
    expect((await getStaffForSession(t.ctx, staffSession.token))?.id).toBe(staff.id);
  });

  it("refuses a cross-origin POST and keeps the session", async () => {
    const { session, cookies } = await signedInRequester(t);

    const res = await callRoute(logout, { method: "POST", path: "/api/auth/logout", cookies, origin: "https://evil.example" });

    expect(res.status).toBe(403);
    expect(setCookies(res.headers)).toEqual([]);
    expect(await getUserForSession(t.ctx, session.token)).not.toBeNull();
  });
});
