import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { DAY_MS } from "@/server/clock";
import { users } from "@/server/db/schema";
import { MeResponse } from "@/lib/contracts";
import { createSession, SESSION_COOKIE } from "@/server/auth";
import { FIRST_NAME_RULES_MESSAGE } from "@/server/account/profile";
import { GET as getAccount, PATCH as patchAccount } from "@/app/api/account/route";
import { POST as postOnboarding } from "@/app/api/account/onboarding/route";
import { GET as getHealth } from "@/app/api/health/route";
import { createTestContext, type TestContext } from "../../helpers/context";
import { makeStaff } from "../../helpers/fixtures";
import { callRoute, useContextForRoutes } from "../../helpers/http";
import { setCookieNamed, setCookies, signedInRequester } from "./support";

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

const account = (cookies?: Record<string, string>) => callRoute(getAccount, { path: "/api/account", cookies });

const onboard = (body: unknown, cookies?: Record<string, string>, origin?: string | null) =>
  callRoute(postOnboarding, { method: "POST", path: "/api/account/onboarding", body, cookies, origin });

const patch = (body: unknown, cookies?: Record<string, string>, origin?: string | null) =>
  callRoute(patchAccount, { method: "PATCH", path: "/api/account", body, cookies, origin });

async function storedUser(id: string) {
  const [row] = await t.ctx.db.select().from(users).where(eq(users.id, id));
  return row!;
}

describe("GET /api/account", () => {
  it("requires a requester session: none, a garbled one, or a staff session all get 401", async () => {
    const staff = await makeStaff(t.ctx);
    const staffSession = await createSession(t.ctx, { staffId: staff.id });

    for (const cookies of [undefined, { [SESSION_COOKIE]: "%E0%A4%A" }, { [SESSION_COOKIE]: staffSession.token }]) {
      const res = await account(cookies);
      expect(res.status).toBe(401);
      expect(res.json).toEqual({ error: { code: "unauthorized", message: "Please sign in." } });
    }
  });

  it("returns the account before onboarding is finished", async () => {
    const { cookies } = await signedInRequester(t, { email: "new@example.com", onboarded: false });

    const res = await account(cookies);

    expect(res.status).toBe(200);
    expect(MeResponse.parse(res.json)).toEqual({
      user: { email: "new@example.com", firstName: null, pronoun: null, onboarded: false, plan: "beta", status: "active" },
    });
  });

  it("returns exactly the MeResponse fields for an onboarded requester, suspended ones included", async () => {
    const { cookies } = await signedInRequester(t, { email: "sam@example.com", firstName: "Sam", pronoun: "she", status: "suspended" });

    const res = await account(cookies);

    expect(res.json).toEqual({
      user: { email: "sam@example.com", firstName: "Sam", pronoun: "she", onboarded: true, plan: "beta", status: "suspended" },
    });
  });

  it("treats a banned requester as signed out", async () => {
    const { cookies } = await signedInRequester(t, { status: "banned" });

    expect((await account(cookies)).status).toBe(401);
  });

  it("always sends the session cookie with the server-side expiry, renewing past the halfway mark", async () => {
    const { cookies, session } = await signedInRequester(t);
    const sidWith = (maxAgeDays: number) => ({
      name: SESSION_COOKIE,
      value: session.token,
      attributes: { path: "/", httponly: true, samesite: "Lax", "max-age": String(maxAgeDays * 24 * 60 * 60) },
    });

    // Before renewal the cookie still re-syncs the browser to what the server keeps.
    t.clock.advance(5 * DAY_MS);
    const early = await account(cookies);
    expect(early.status).toBe(200);
    expect(setCookieNamed(early.headers, SESSION_COOKIE)).toEqual(sidWith(25));

    t.clock.advance(11 * DAY_MS);
    const renewed = await account(cookies);
    expect(renewed.status).toBe(200);
    expect(setCookieNamed(renewed.headers, SESSION_COOKIE)).toEqual(sidWith(30));
    expect(setCookies(renewed.headers)).toHaveLength(1);
  });
});

describe("POST /api/account/onboarding", () => {
  const valid = { ageConfirmed: true, firstName: "  Sam ", pronoun: "she", timeZone: "America/Chicago" };

  it("requires a session", async () => {
    const res = await onboard(valid);

    expect(res.status).toBe(401);
  });

  it("completes onboarding: saves the 18+ confirmation, name, pronoun and time zone, and returns MeResponse", async () => {
    const { user, cookies } = await signedInRequester(t, { onboarded: false });

    const res = await onboard(valid, cookies);

    expect(res.status).toBe(200);
    expect(MeResponse.parse(res.json).user).toMatchObject({ firstName: "Sam", pronoun: "she", onboarded: true });
    const row = await storedUser(user.id);
    expect(row).toMatchObject({ firstName: "Sam", pronoun: "she", timeZone: "America/Chicago" });
    expect(row.ageConfirmedAt).toEqual(t.clock.now());
    expect(row.onboardedAt).toEqual(t.clock.now());
    expect((await account(cookies)).json.user.onboarded).toBe(true);
  });

  it("counts days in UTC when the browser's time zone isn't one the server knows", async () => {
    const { user, cookies } = await signedInRequester(t, { onboarded: false });

    expect((await onboard({ ...valid, timeZone: "Mars/Olympus_Mons" }, cookies)).status).toBe(200);

    expect((await storedUser(user.id)).timeZone).toBe("UTC");
  });

  it.each([
    ["without the 18+ confirmation", { ...valid, ageConfirmed: false }],
    ["with the confirmation missing", { firstName: "Sam", pronoun: "she" }],
    ["with an unknown pronoun", { ...valid, pronoun: "xe" }],
    ["with no first name", { ...valid, firstName: "   " }],
    ["with a malformed time zone", { ...valid, timeZone: "Not a zone!" }],
  ])("refuses a body %s and saves nothing", async (_label, body) => {
    const { user, cookies } = await signedInRequester(t, { onboarded: false });

    const res = await onboard(body, cookies);

    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe("bad_request");
    expect(await storedUser(user.id)).toMatchObject({ firstName: null, pronoun: null, onboardedAt: null, ageConfirmedAt: null });
  });

  it("refuses a first name that could carry contact details, without echoing it", async () => {
    const { user, cookies } = await signedInRequester(t, { onboarded: false });

    const res = await onboard({ ...valid, firstName: "sam@example.com" }, cookies);

    expect(res.status).toBe(400);
    expect(res.json).toEqual({ error: { code: "bad_request", message: FIRST_NAME_RULES_MESSAGE } });
    expect(res.text).not.toContain("sam@example.com");
    expect((await storedUser(user.id)).onboardedAt).toBeNull();
  });

  it("refuses a cross-origin POST", async () => {
    const { user, cookies } = await signedInRequester(t, { onboarded: false });

    const res = await onboard(valid, cookies, "https://evil.example");

    expect(res.status).toBe(403);
    expect((await storedUser(user.id)).onboardedAt).toBeNull();
  });
});

describe("PATCH /api/account", () => {
  it("requires a session", async () => {
    expect((await patch({ firstName: "Jo" })).status).toBe(401);
  });

  it("changes the first name, pronoun and time zone, and returns MeResponse", async () => {
    const { user, cookies } = await signedInRequester(t, { firstName: "Sam", pronoun: "she" });

    const res = await patch({ firstName: "Jo", pronoun: "he" }, cookies);

    expect(res.status).toBe(200);
    expect(MeResponse.parse(res.json).user).toMatchObject({ firstName: "Jo", pronoun: "he", onboarded: true });

    const zone = await patch({ timeZone: "Europe/Berlin" }, cookies);
    expect(zone.status).toBe(200);
    expect(await storedUser(user.id)).toMatchObject({ firstName: "Jo", pronoun: "he", timeZone: "Europe/Berlin" });
  });

  it.each([
    ["an empty update", {}],
    ["an unknown pronoun", { pronoun: "it" }],
    ["a first name with a phone number", { firstName: "Call 555 0100" }],
  ])("refuses %s and changes nothing", async (_label, body) => {
    const { user, cookies } = await signedInRequester(t, { firstName: "Sam", pronoun: "she" });

    const res = await patch(body, cookies);

    expect(res.status).toBe(400);
    expect(await storedUser(user.id)).toMatchObject({ firstName: "Sam", pronoun: "she" });
  });

  it("refuses a cross-origin PATCH", async () => {
    const { user, cookies } = await signedInRequester(t, { firstName: "Sam" });

    expect((await patch({ firstName: "Jo" }, cookies, "https://evil.example")).status).toBe(403);
    expect((await storedUser(user.id)).firstName).toBe("Sam");
  });
});

describe("GET /api/health", () => {
  it("is public and answers only that the app is up", async () => {
    const res = await callRoute(getHealth, { path: "/api/health", origin: null });

    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(setCookies(res.headers)).toEqual([]);
  });
});
