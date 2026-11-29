import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { hashToken, isWellFormedToken, SECRET_TOKEN_BYTES } from "@/server/crypto/tokens";
import { responderSessions, responses, themeItems, moderationFlags } from "@/server/db/schema";
import { submitQuick } from "@/server/responder/quick";
import {
  browserCookie,
  clearResumeCookie,
  consentCookies,
  CONSENT_REQUIRED_MESSAGE,
  giveConsent,
  readResponderDevice,
  readResponderDeviceFromHeaders,
  requireResponderSession,
  resumeCookie,
  resumeCookieName,
} from "@/server/responder/session";
import { CONSENT_VERSION } from "@/lib/copy";
import { createTestContext, type TestContext } from "../helpers/context";
import {
  CONSENT_UNDER_18,
  CONSENT_YES,
  consent,
  databaseText,
  errorOf,
  linkStatus,
  makeLink,
  QUICK,
  RATE_LIMIT_TABLE,
  resetTestState,
  tableCounts,
} from "./support";

// Nothing here signs in, so the owner check's session lookup is stubbed out.
vi.mock("@/server/auth/sessions", () => ({ SESSION_COOKIE: "sid", peekRequesterSession: async () => null }));

describe("consent and the device session", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await resetTestState(t);
  });
  afterAll(async () => {
    await t.close();
  });

  it("creates a session for a fresh device and stores only the resume token's hash", async () => {
    const link = await makeLink(t.ctx);
    const outcome = await giveConsent(t.ctx, link.token, CONSENT_YES, {});
    expect(outcome.result).toEqual({ ok: true });
    expect(outcome.sessionEnded).toBe(false);
    const resume = outcome.resume!;
    expect(isWellFormedToken(resume.token, SECRET_TOKEN_BYTES)).toBe(true);
    expect(resume.expiresAt).toEqual(link.expiresAt);

    const sessions = await t.ctx.db.select().from(responderSessions);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      requestId: link.requestId,
      consentVersion: CONSENT_VERSION,
      ageConfirmedAt: t.clock.now(),
      resumeTokenHash: hashToken(resume.token),
    });
    expect(await databaseText(t.ctx.db)).not.toContain(resume.token);
  });

  it("is idempotent for a device that already has a session on the link", async () => {
    const link = await makeLink(t.ctx);
    const resumeToken = await consent(t.ctx, link.token);
    const again = await giveConsent(t.ctx, link.token, CONSENT_YES, { resumeToken });
    expect(again).toEqual({ result: { ok: true }, resume: null, sessionEnded: false });
    expect(await t.ctx.db.select().from(responderSessions)).toHaveLength(1);
  });

  it("gives every new device its own session, and ignores resume tokens that don't belong to the link", async () => {
    const link = await makeLink(t.ctx);
    const other = await makeLink(t.ctx);
    const first = await consent(t.ctx, link.token);
    const second = await consent(t.ctx, link.token);
    expect(second).not.toBe(first);
    // A resume token from another link, or a garbled one, is just a fresh device here.
    const otherLinkResume = await consent(t.ctx, other.token);
    for (const resumeToken of [otherLinkResume, "garbage", "x".repeat(43)]) {
      const outcome = await giveConsent(t.ctx, link.token, CONSENT_YES, { resumeToken });
      expect(outcome.resume).not.toBeNull();
    }
    expect(await t.ctx.db.select().from(responderSessions).where(eq(responderSessions.requestId, link.requestId))).toHaveLength(5);
  });

  it("refuses an outdated consent version and stores nothing", async () => {
    const link = await makeLink(t.ctx);
    // The refused call still counts against the caller's budget on the link (its bucket row);
    // nothing else may change.
    const before = await tableCounts(t.ctx.db, { except: [RATE_LIMIT_TABLE] });
    expect(await errorOf(giveConsent(t.ctx, link.token, { ageConfirmed: true, consentVersion: "responder-consent-v0" }, {}))).toMatchObject({
      code: "bad_request",
    });
    expect(await tableCounts(t.ctx.db, { except: [RATE_LIMIT_TABLE] })).toEqual(before);
  });

  it("refuses consent on a link that isn't live, saying whether it expired or closed", async () => {
    const expired = await makeLink(t.ctx, { createdAt: new Date(t.clock.now().getTime() - 8 * 24 * 3600 * 1000) });
    const stopped = await makeLink(t.ctx, { status: "stopped" });
    for (const [link, state] of [
      [expired, "expired"],
      [stopped, "closed"],
    ] as const) {
      expect(await errorOf(giveConsent(t.ctx, link.token, CONSENT_YES, {}))).toEqual({
        code: "gone",
        message: "This link is no longer active.",
        details: { state },
      });
    }
  });

  describe("under 18", () => {
    it("stores nothing about the responder, sets no cookie, leaves the link as it was, and flags the requester", async () => {
      const link = await makeLink(t.ctx);
      const device = { ip: "203.0.113.77", rbCookie: "rb-cookie-value-123456" };
      const before = await databaseText(t.ctx.db, { except: [RATE_LIMIT_TABLE] });
      const outcome = await giveConsent(t.ctx, link.token, CONSENT_UNDER_18, device);
      expect(outcome).toEqual({ result: { ended: "under_18" }, resume: null, sessionEnded: false });
      // Spec: Edge cases > Under 18. The only new row is the requester's moderation flag, besides the
      // call's rate-limit bucket, which holds a keyed hash of the network, never the address.
      const flags = await t.ctx.db.select().from(moderationFlags);
      expect(flags.map((f) => [f.userId, f.reason])).toEqual([[link.requesterId, "minor_signal"]]);
      await t.ctx.db.delete(moderationFlags);
      expect(await databaseText(t.ctx.db, { except: [RATE_LIMIT_TABLE] })).toEqual(before);
      const everything = await databaseText(t.ctx.db);
      expect(everything).not.toContain(device.ip);
      expect(everything).not.toContain(device.rbCookie);
      expect(consentCookies(t.ctx, link.token, outcome, undefined)).toEqual([]);
      expect(await linkStatus(t.ctx, link.requestId)).toEqual({ status: "live", closedAt: null });
    });

    it("ends a device's existing session and deletes what it sent, and nothing from other devices", async () => {
      const link = await makeLink(t.ctx);
      const first = await consent(t.ctx, link.token);
      await submitQuick(t.ctx, link.token, { resumeToken: first }, QUICK);
      const second = await consent(t.ctx, link.token);
      await submitQuick(t.ctx, link.token, { resumeToken: second }, QUICK);

      const outcome = await giveConsent(t.ctx, link.token, CONSENT_UNDER_18, { resumeToken: second });
      expect(outcome).toEqual({ result: { ended: "under_18" }, resume: null, sessionEnded: true });
      expect(consentCookies(t.ctx, link.token, outcome, undefined)).toEqual([clearResumeCookie(t.ctx, link.token)]);

      const sessions = await t.ctx.db.select().from(responderSessions);
      expect(sessions.map((s) => s.resumeTokenHash)).toEqual([hashToken(first)]);
      const remaining = await t.ctx.db.select().from(responses);
      expect(remaining).toHaveLength(1);
      expect(remaining[0]!.isShadow).toBe(false);
      expect(await t.ctx.db.select().from(themeItems)).toHaveLength(4);
      expect(await linkStatus(t.ctx, link.requestId)).toEqual({ status: "live", closedAt: null });
      // The ended device is a fresh device again.
      expect(await errorOf(requireResponderSession(t.ctx, link.token, { resumeToken: second }))).toMatchObject({ code: "unauthorized" });
    });
  });

  describe("requireResponderSession", () => {
    it("refuses a device that hasn't confirmed 18+ on this link", async () => {
      const link = await makeLink(t.ctx);
      expect(await errorOf(requireResponderSession(t.ctx, link.token, {}))).toEqual({
        code: "unauthorized",
        message: CONSENT_REQUIRED_MESSAGE,
      });
    });

    it("returns the link, this device's session and the interview participants", async () => {
      const link = await makeLink(t.ctx, { dateOfDate: "2026-11-21", context: "ended_after_dates" });
      const resumeToken = await consent(t.ctx, link.token);
      const resolved = await requireResponderSession(t.ctx, link.token, { resumeToken });
      expect(resolved.session.resumeTokenHash).toBe(hashToken(resumeToken));
      expect(resolved.link.requestId).toBe(link.requestId);
      expect(resolved.participants).toEqual({
        requestId: link.requestId,
        userId: link.requesterId,
        firstName: "Alex",
        pronoun: "they",
        dateOfDate: "2026-11-21",
        context: "ended_after_dates",
      });
    });
  });

  describe("cookies", () => {
    it("names the resume cookie after the token's hash, never the token", async () => {
      const link = await makeLink(t.ctx);
      const name = resumeCookieName(link.token);
      expect(name).toBe(`rs_${hashToken(link.token).slice(0, 16)}`);
      expect(name).toMatch(/^rs_[0-9a-f]{16}$/);
      expect(name).not.toContain(link.token);
    });

    it("sets the resume cookie HttpOnly, SameSite=Lax, Path=/, until the link expires", async () => {
      const link = await makeLink(t.ctx);
      const outcome = await giveConsent(t.ctx, link.token, CONSENT_YES, {});
      const [resume] = consentCookies(t.ctx, link.token, outcome, "a".repeat(22));
      expect(resume).toBe(`${resumeCookieName(link.token)}=${outcome.resume!.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`);

      t.clock.advanceDays(1);
      expect(resumeCookie(t.ctx, link.token, "v", link.expiresAt)).toContain("Max-Age=518400");
      t.clock.advanceDays(7);
      expect(resumeCookie(t.ctx, link.token, "v", link.expiresAt)).toContain("Max-Age=0");
    });

    it("marks cookies Secure when the app is served over https", async () => {
      const https = { ...t.ctx, config: { ...t.ctx.config, appUrl: "https://feedback.example" } };
      const link = await makeLink(t.ctx);
      expect(resumeCookie(https, link.token, "v", link.expiresAt)).toContain("; Secure");
      expect(browserCookie(https, "a".repeat(22))).toContain("; Secure");
      expect(clearResumeCookie(https, link.token)).toContain("; Secure");
      expect(resumeCookie(t.ctx, link.token, "v", link.expiresAt)).not.toContain("Secure");
    });

    it("sets the rb browser cookie at consent only when the browser has no valid one", async () => {
      const link = await makeLink(t.ctx);
      const outcome = await giveConsent(t.ctx, link.token, CONSENT_YES, {});
      const fresh = consentCookies(t.ctx, link.token, outcome, undefined);
      expect(fresh).toHaveLength(2);
      expect(fresh[1]).toMatch(/^rb=[A-Za-z0-9_-]{22}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);

      expect(consentCookies(t.ctx, link.token, outcome, "Q".repeat(22))).toHaveLength(1);
      const replaced = consentCookies(t.ctx, link.token, outcome, "not-a-browser-cookie");
      expect(replaced[1]).toMatch(/^rb=/);

      // A device that already had a session gets only the rb cookie if it lacks one.
      const resumeToken = outcome.resume!.token;
      const again = await giveConsent(t.ctx, link.token, CONSENT_YES, { resumeToken });
      expect(consentCookies(t.ctx, link.token, again, "Q".repeat(22))).toEqual([]);
    });

    it("clears the resume cookie with the same attributes", async () => {
      const link = await makeLink(t.ctx);
      expect(clearResumeCookie(t.ctx, link.token)).toBe(`${resumeCookieName(link.token)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    });

    it("reads the device's cookies and IP from a request, treating garbled cookies as absent", async () => {
      const link = await makeLink(t.ctx);
      const name = resumeCookieName(link.token);
      const request = new Request("http://localhost:3000/api/r/x", {
        headers: {
          cookie: `${name}=resume-value; sid=owner-session; rb=browser-value`,
          "x-forwarded-for": "198.51.100.4, 10.0.0.1",
          "x-real-ip": "203.0.113.9",
        },
      });
      // Without a configured header, the right-most proxy hop (the left-most entry is client-controlled).
      expect(readResponderDevice(request, link.token)).toEqual({
        resumeToken: "resume-value",
        ownerSessionToken: "owner-session",
        rbCookie: "browser-value",
        ip: "10.0.0.1",
      });
      expect(readResponderDevice(request, link.token, "x-real-ip").ip).toBe("203.0.113.9");
      const garbled = new Request("http://localhost:3000/api/r/x", { headers: { cookie: `${name}=%E0%A4%A; rb=%` } });
      expect(readResponderDevice(garbled, link.token)).toMatchObject({ resumeToken: undefined, rbCookie: undefined });
    });

    it("reads the same device from the headers the page gets, as the routes do", async () => {
      const link = await makeLink(t.ctx);
      const headers = new Headers({
        cookie: `${resumeCookieName(link.token)}=resume-value; sid=owner-session; rb=browser-value`,
        "x-forwarded-for": "198.51.100.4, 10.0.0.1",
        "x-real-ip": "203.0.113.9",
      });
      const request = new Request("http://localhost:3000/api/r/x", { headers });
      expect(readResponderDeviceFromHeaders(headers, link.token)).toEqual(readResponderDevice(request, link.token));
      expect(readResponderDeviceFromHeaders(headers, link.token, "x-real-ip")).toEqual(readResponderDevice(request, link.token, "x-real-ip"));
      expect(readResponderDeviceFromHeaders(new Headers(), link.token)).toEqual({
        resumeToken: undefined,
        ownerSessionToken: undefined,
        rbCookie: undefined,
        ip: "unknown",
      });
    });
  });
});
