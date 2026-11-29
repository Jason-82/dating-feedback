import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { hashToken } from "@/server/crypto/tokens";
import { moderationFlags, responderSessions, responses } from "@/server/db/schema";
import { resumeCookieName } from "@/server/responder";
import { createTestContext, type TestContext } from "../../helpers/context";
import { useContextForRoutes } from "../../helpers/http";
import { callResponder, CONSENT_UNDER_18, CONSENT_YES, Device, makeLink, QUICK, resetAll, setCookies } from "./support";

describe("POST /api/r/[token]/consent", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
    useContextForRoutes(t.ctx);
  });
  beforeEach(async () => {
    await resetAll(t);
  });
  afterAll(async () => {
    await t.close();
  });

  it("sets the resume and rb cookies (HttpOnly, SameSite=Lax) for a fresh device", async () => {
    const link = await makeLink(t);
    const res = await callResponder("consent", link.token, { body: CONSENT_YES });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true });
    expect(res.headers.get("cache-control")).toBe("no-store");

    const cookies = setCookies(res.headers);
    expect(cookies.map((cookie) => cookie.name)).toEqual([resumeCookieName(link.token), "rb"]);
    for (const cookie of cookies) {
      expect(cookie.attributes).toMatchObject({ httponly: true, samesite: "Lax", path: "/" });
      // The test app is served over http, so no Secure flag.
      expect(cookie.attributes.secure).toBeUndefined();
    }
    const [resume, browser] = cookies;
    expect(resume!.attributes["max-age"]).toBe(String(7 * 24 * 3600));
    expect(browser!.value).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(browser!.attributes["max-age"]).toBe(String(30 * 24 * 3600));

    // Only the resume token's hash is stored, never the token or the rb value.
    const sessions = await t.ctx.db.select().from(responderSessions).where(eq(responderSessions.requestId, link.requestId));
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.resumeTokenHash).toBe(hashToken(resume!.value));
    expect(JSON.stringify(sessions)).not.toContain(resume!.value);
    expect(JSON.stringify(sessions)).not.toContain(browser!.value);
  });

  it("keeps a browser's valid rb cookie and answers a repeat confirmation without a new session", async () => {
    const link = await makeLink(t);
    const device = new Device(link.token, { rb: "Q".repeat(22) });
    const first = await device.consent();
    expect(setCookies(first.headers).map((cookie) => cookie.name)).toEqual([resumeCookieName(link.token)]);
    expect(device.browserCookie).toBe("Q".repeat(22));

    const again = await device.consent();
    expect(again.json).toEqual({ ok: true });
    expect(again.headers.getSetCookie()).toEqual([]);
    expect(await t.ctx.db.select().from(responderSessions)).toHaveLength(1);
  });

  it("sets no cookie for under 18, stores nothing about the device and sends the requester to review", async () => {
    const link = await makeLink(t);
    const res = await callResponder("consent", link.token, { body: CONSENT_UNDER_18 });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ended: "under_18" });
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await t.ctx.db.select().from(responderSessions)).toHaveLength(0);
    const flags = await t.ctx.db.select().from(moderationFlags);
    expect(flags.map((flag) => [flag.userId, flag.reason])).toEqual([[link.requesterId, "minor_signal"]]);
    // The link itself doesn't change.
    expect((await callResponder("state", link.token)).json).toMatchObject({ state: "live", session: null });
  });

  it("ends a device's session when it then says it is under 18, clearing its resume cookie and its answers", async () => {
    const link = await makeLink(t);
    const device = new Device(link.token);
    await device.consent();
    expect((await device.call("quick", QUICK)).status).toBe(200);

    const res = await device.consent(CONSENT_UNDER_18);
    expect(res.json).toEqual({ ended: "under_18" });
    const cleared = setCookies(res.headers);
    expect(cleared.map((cookie) => [cookie.name, cookie.value, cookie.attributes["max-age"]])).toEqual([
      [resumeCookieName(link.token), "", "0"],
    ]);
    expect(device.resumeCookie).toBeUndefined();
    expect(await t.ctx.db.select().from(responses).where(eq(responses.requestId, link.requestId))).toHaveLength(0);
    // The device is a fresh device again.
    expect((await device.state()).json).toMatchObject({ state: "live", session: null });
  });

  it("refuses a malformed body, an outdated consent version, and a link that isn't live", async () => {
    const link = await makeLink(t);
    expect((await callResponder("consent", link.token, { body: { consentVersion: CONSENT_YES.consentVersion } })).status).toBe(400);
    expect((await callResponder("consent", link.token, { rawBody: "{not json", headers: { "content-type": "application/json" } })).status).toBe(400);
    const outdated = await callResponder("consent", link.token, { body: { ageConfirmed: true, consentVersion: "responder-consent-v0" } });
    expect(outdated.status).toBe(400);
    expect(outdated.json.error.message).toBe("This page is out of date. Please reload it and try again.");

    const stopped = await makeLink(t, { status: "stopped" });
    const expired = await makeLink(t, { createdAt: new Date(t.clock.now().getTime() - 8 * 24 * 3600 * 1000) });
    for (const [token, state] of [
      [stopped.token, "closed"],
      [expired.token, "expired"],
      ["not-a-token", "closed"],
    ] as const) {
      const res = await callResponder("consent", token, { body: CONSENT_YES });
      expect(res.status).toBe(410);
      expect(res.json.error).toEqual({ code: "gone", message: "This link is no longer active.", state });
      expect(res.headers.getSetCookie()).toEqual([]);
    }
    expect(await t.ctx.db.select().from(responderSessions)).toHaveLength(0);
  });
});
