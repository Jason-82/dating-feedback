import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GET as queueRoute } from "@/app/api/admin/safety/route";
import { POST as logoutRoute } from "@/app/api/auth/staff/logout/route";
import { POST as magicLinkRoute } from "@/app/api/auth/staff/magic-link/route";
import { POST as verifyRoute } from "@/app/api/auth/staff/verify/route";
import {
  getStaffForSession,
  MAGIC_LINK_EXPIRED_MESSAGE,
  MAGIC_LINK_LIMITS,
  requestMagicLink,
  SESSION_TIMING,
  STAFF_SESSION_COOKIE,
} from "@/server/auth";
import { hashToken } from "@/server/crypto/tokens";
import { authSessions } from "@/server/db/schema";
import type { EmailMessage } from "@/server/email/types";
import { runDueJobs } from "@/server/jobs/runner";
import { createTestContext, type TestContext } from "../../helpers/context";
import { makeStaff, makeUser } from "../../helpers/fixtures";
import { callRoute, cookiesFrom, useContextForRoutes } from "../../helpers/http";
import { disableStaff, parseSetCookie, signedInStaff, tokenFromEmailText } from "./support";

const IP = "198.51.100.23";

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext();
  useContextForRoutes(t.ctx);
});
beforeEach(async () => {
  await t.reset();
  useContextForRoutes(t.ctx);
});
afterAll(async () => {
  await t.close();
});

const askForLink = (email: string, ip = IP) =>
  callRoute(magicLinkRoute, { path: "/api/auth/staff/magic-link", body: { email }, headers: { "x-forwarded-for": ip } });

const verify = (body: unknown, extra: { cookies?: Record<string, string>; origin?: string } = {}) =>
  callRoute(verifyRoute, { path: "/api/auth/staff/verify", body, ...extra });

const signOutCall = (cookies?: Record<string, string>) => callRoute(logoutRoute, { method: "POST", path: "/api/auth/staff/logout", cookies });

/** Asks for a link for a staff address, runs the job that sends it, and returns the token from the email. */
async function linkTokenFor(email: string): Promise<string> {
  const res = await askForLink(email);
  expect(res.status).toBe(200);
  await runDueJobs(t.ctx);
  return tokenFromEmailText(t.email.sent.at(-1)?.text);
}

describe("POST /api/auth/staff/magic-link", () => {
  it("emails an active staff member a link to the staff verify page, with the token in the fragment", async () => {
    await makeStaff(t.ctx, { email: "mod@example.com" });

    const res = await askForLink("mod@example.com");

    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.getSetCookie()).toEqual([]);
    // The link goes out from a background job, not from the request.
    expect(t.email.sent).toEqual([]);
    await runDueJobs(t.ctx);
    expect(t.email.sent).toHaveLength(1);
    expect(t.email.sent[0]).toMatchObject({ to: "mod@example.com", tag: "staff_magic_link" });
    expect(t.email.sent[0]!.text).toContain("http://localhost:3000/staff/verify#t=");
  });

  it("answers staff and non-staff addresses without calling the email provider", async () => {
    await makeStaff(t.ctx, { email: "mod@example.com" });
    const calls: EmailMessage[] = [];
    const recording = {
      ...t.ctx,
      email: {
        send: async (message: EmailMessage) => {
          calls.push(message);
          return t.email.send(message);
        },
      },
    };
    useContextForRoutes(recording);

    const staffAnswer = await askForLink("mod@example.com");
    const otherAnswer = await askForLink("guess@example.com");

    expect(calls).toEqual([]);
    expect(otherAnswer.text).toBe(staffAnswer.text);
    expect(staffAnswer.json).toEqual({ ok: true });
    await runDueJobs(recording);
    expect(calls.map((m) => m.to)).toEqual(["mod@example.com"]);
  });

  it("answers exactly the same for unknown addresses, requester accounts and disabled staff, and emails none of them", async () => {
    await makeStaff(t.ctx, { email: "mod@example.com" });
    await makeUser(t.ctx, { email: "requester@example.com" });
    const disabled = await makeStaff(t.ctx, { email: "former@example.com" });
    await disableStaff(t, disabled.id);

    const staffAnswer = await askForLink("mod@example.com");
    await runDueJobs(t.ctx);
    t.email.clear();
    const others = [await askForLink("nobody@example.com"), await askForLink("requester@example.com"), await askForLink("former@example.com")];

    for (const res of others) {
      expect(res.status).toBe(staffAnswer.status);
      expect(res.text).toBe(staffAnswer.text);
      expect(res.headers.get("content-type")).toBe(staffAnswer.headers.get("content-type"));
      expect(res.headers.getSetCookie()).toEqual([]);
    }
    // They queue no job, so nothing is ever sent.
    expect(await runDueJobs(t.ctx)).toMatchObject({ claimed: 0 });
    expect(t.email.sent).toEqual([]);
  });

  it("refuses a missing or malformed email with 400, without echoing it", async () => {
    for (const body of [{}, { email: "not-an-email" }, { email: 42 }]) {
      const res = await callRoute(magicLinkRoute, { path: "/api/auth/staff/magic-link", body });
      expect(res.status).toBe(400);
      expect(res.json.error.code).toBe("bad_request");
      expect(res.text).not.toContain("not-an-email");
    }
    expect(t.email.sent).toEqual([]);
  });

  it("rate-limits by network the same way for staff and unknown addresses", async () => {
    await makeStaff(t.ctx, { email: "mod@example.com" });
    for (let i = 0; i < MAGIC_LINK_LIMITS.perNetwork.limit; i++) await askForLink(`person${i}@example.com`);

    const staffAddress = await askForLink("mod@example.com");
    const unknownAddress = await askForLink("nobody@example.com");

    for (const res of [staffAddress, unknownAddress]) {
      expect(res.status).toBe(429);
      expect(res.json.error.code).toBe("rate_limited");
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    }
    await runDueJobs(t.ctx);
    expect(t.email.sent).toEqual([]);
    // Another network is unaffected.
    expect((await askForLink("mod@example.com", "198.51.100.99")).status).toBe(200);
  });

  it("never logs the caller's IP address or the email", async () => {
    await makeStaff(t.ctx, { email: "mod@example.com" });

    await askForLink("mod@example.com");
    await askForLink("nobody@example.com");
    await runDueJobs(t.ctx);

    expect(t.email.sent.map((m) => m.to)).toEqual(["mod@example.com"]);
    const logged = JSON.stringify(t.logger.entries);
    expect(logged).not.toContain(IP);
    expect(logged).not.toContain("mod@example.com");
    expect(logged).not.toContain("nobody@example.com");
  });
});

describe("POST /api/auth/staff/verify", () => {
  it("starts a 12-hour console session in an HttpOnly, SameSite=Lax, host-only cookie and says where to go", async () => {
    await makeStaff(t.ctx, { email: "mod@example.com" });
    const token = await linkTokenFor("mod@example.com");

    const res = await verify({ token });

    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, next: "/staff" });
    expect(res.headers.get("cache-control")).toBe("no-store");
    const setCookies = res.headers.getSetCookie();
    expect(setCookies).toHaveLength(1);
    const cookie = parseSetCookie(setCookies[0]!);
    expect(cookie.name).toBe(STAFF_SESSION_COOKIE);
    expect(cookie.attributes).toEqual({
      path: "/",
      httponly: true,
      samesite: "Lax",
      "max-age": String(SESSION_TIMING.staffLifetimeMs / 1000),
    });
    // Only the token's hash is stored, and the cookie opens the console.
    const [session] = await t.ctx.db.select().from(authSessions);
    expect(session?.tokenHash).toBe(hashToken(cookie.value));
    expect(session?.userId).toBeNull();
    const queue = await callRoute(queueRoute, { path: "/api/admin/safety", cookies: cookiesFrom(res.headers).values });
    expect(queue.status).toBe(200);
  });

  it("marks the cookie Secure when the app is served over https", async () => {
    const httpsCtx = { ...t.ctx, config: { ...t.ctx.config, appUrl: "https://console.example" } };
    useContextForRoutes(httpsCtx);
    await makeStaff(t.ctx, { email: "mod@example.com" });
    await requestMagicLink(httpsCtx, { email: "mod@example.com", purpose: "staff", ip: IP });
    await runDueJobs(httpsCtx);
    const token = tokenFromEmailText(t.email.sent.at(-1)?.text);

    const res = await verify({ token }, { origin: "https://console.example" });

    expect(res.status).toBe(200);
    expect(parseSetCookie(res.headers.getSetCookie()[0]!).attributes).toMatchObject({ secure: true, httponly: true, samesite: "Lax" });
  });

  it("works once: a used link gets the expired answer and no cookie", async () => {
    await makeStaff(t.ctx, { email: "mod@example.com" });
    const token = await linkTokenFor("mod@example.com");
    expect((await verify({ token })).status).toBe(200);

    const again = await verify({ token });

    expect(again.status).toBe(401);
    expect(again.json).toEqual({ error: { code: "unauthorized", message: MAGIC_LINK_EXPIRED_MESSAGE } });
    expect(again.headers.getSetCookie()).toEqual([]);
  });

  it("gives unknown, expired and requester-purpose tokens the same answer", async () => {
    await makeStaff(t.ctx, { email: "mod@example.com" });
    const expiring = await linkTokenFor("mod@example.com");
    await requestMagicLink(t.ctx, { email: "requester@example.com", purpose: "requester", ip: IP });
    const requesterToken = tokenFromEmailText(t.email.sent.at(-1)?.text);
    t.clock.advance(15 * 60 * 1000);

    const answers = [await verify({ token: "x".repeat(43) }), await verify({ token: expiring }), await verify({ token: requesterToken })];

    for (const res of answers) {
      expect(res.status).toBe(401);
      expect(res.json).toEqual({ error: { code: "unauthorized", message: MAGIC_LINK_EXPIRED_MESSAGE } });
      expect(res.headers.getSetCookie()).toEqual([]);
    }
    expect(await t.ctx.db.select().from(authSessions)).toEqual([]);
  });

  it("refuses a staff member whose access was removed after the link was sent", async () => {
    const staff = await makeStaff(t.ctx, { email: "mod@example.com" });
    const token = await linkTokenFor("mod@example.com");
    await disableStaff(t, staff.id);

    const res = await verify({ token });

    expect(res.status).toBe(401);
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("refuses a missing or malformed body with 400 and no cookie", async () => {
    for (const body of [{}, { token: 123 }, { token: "short" }]) {
      const res = await verify(body);
      expect(res.status).toBe(400);
      expect(res.headers.getSetCookie()).toEqual([]);
    }
  });
});

describe("POST /api/auth/staff/logout", () => {
  it("ends the session and clears the cookie with the same attributes", async () => {
    const { token, cookies } = await signedInStaff(t);

    const res = await signOutCall(cookies);

    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true });
    const cleared = parseSetCookie(res.headers.getSetCookie()[0]!);
    expect(cleared).toEqual({ name: STAFF_SESSION_COOKIE, value: "", attributes: { path: "/", httponly: true, samesite: "Lax", "max-age": "0" } });
    expect(await getStaffForSession(t.ctx, token)).toBeNull();
    expect((await callRoute(queueRoute, { path: "/api/admin/safety", cookies })).status).toBe(401);
  });

  it("is safe to call when already signed out", async () => {
    const res = await signOutCall();

    expect(res.status).toBe(200);
    expect(parseSetCookie(res.headers.getSetCookie()[0]!).attributes["max-age"]).toBe("0");
  });

  it("ends only this browser's session", async () => {
    const staff = await makeStaff(t.ctx, { email: "mod@example.com" });
    const first = await verify({ token: await linkTokenFor("mod@example.com") });
    const second = await verify({ token: await linkTokenFor("mod@example.com") });
    const firstToken = cookiesFrom(first.headers).values[STAFF_SESSION_COOKIE]!;
    const secondToken = cookiesFrom(second.headers).values[STAFF_SESSION_COOKIE]!;

    await signOutCall({ [STAFF_SESSION_COOKIE]: firstToken });

    expect(await getStaffForSession(t.ctx, firstToken)).toBeNull();
    expect((await getStaffForSession(t.ctx, secondToken))?.id).toBe(staff.id);
  });
});
