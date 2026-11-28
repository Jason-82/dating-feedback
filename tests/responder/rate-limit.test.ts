import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DAY_MS, MINUTE_MS } from "@/server/clock";
import type { AppContext } from "@/server/context";
import { hashToken, LINK_TOKEN_BYTES, randomToken } from "@/server/crypto/tokens";
import { safetyReports } from "@/server/db/schema";
import { closeLink } from "@/server/responder/close";
import { claimForDevice, prepareInterviewStart, prepareInterviewTurn } from "@/server/responder/claim";
import { RESPONDER_LIMITS, resolveLink } from "@/server/responder/link";
import { fileSafetyReport } from "@/server/responder/safety-form";
import { giveConsent, requireResponderSession } from "@/server/responder/session";
import { getResponderState } from "@/server/responder/state";
import { submitQuick } from "@/server/responder/quick";
import type { RateLimiter } from "@/server/ratelimit";
import { createTestContext, type TestContext } from "../helpers/context";
import { CONSENT_YES, consent, errorOf, makeLink, QUICK, resetTestState } from "./support";

// The auth module is built in parallel; nothing here signs in, so its session lookup is stubbed out.
vi.mock("@/server/auth/sessions", () => ({ SESSION_COOKIE: "sid", getUserForSession: async () => null }));

describe("responder rate limits", () => {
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

  /** The context with a rate limiter that records every key it is asked about. */
  function withRecordedKeys(): { ctx: AppContext; keys: string[] } {
    const keys: string[] = [];
    const inner = t.ctx.rateLimiter;
    const rateLimiter: RateLimiter = {
      hit: (key, limit, windowMs) => {
        keys.push(key);
        return inner.hit(key, limit, windowMs);
      },
      reset: () => inner.reset(),
    };
    return { ctx: { ...t.ctx, rateLimiter }, keys };
  }

  it("allows 30 calls a minute per link, then refuses with a retry time, then allows again", async () => {
    const link = await makeLink(t.ctx);
    for (let i = 0; i < RESPONDER_LIMITS.callsPerLinkPerMinute; i += 1) {
      expect((await getResponderState(t.ctx, link.token)).state).toBe("live");
    }
    const refused = await errorOf(getResponderState(t.ctx, link.token));
    expect(refused).toMatchObject({ code: "rate_limited" });
    const retryAfter = refused?.details?.retryAfterSeconds as number;
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);

    t.clock.advance(MINUTE_MS);
    expect((await getResponderState(t.ctx, link.token)).state).toBe("live");
  });

  it("counts every responder service except safety reports against the same per-link budget", async () => {
    const link = await makeLink(t.ctx);
    const resumeToken = await consent(t.ctx, link.token); // 1
    await submitQuick(t.ctx, link.token, { resumeToken }, QUICK); // 2
    const session = await requireResponderSession(t.ctx, link.token, { resumeToken }); // 3
    await claimForDevice(t.ctx, session.link, session.session); // 4
    await resolveLink(t.ctx, link.token); // 5
    await prepareInterviewStart(t.ctx, link.token, { resumeToken: await consent(t.ctx, link.token) }); // 6, 7
    await errorOf(prepareInterviewTurn(t.ctx, link.token, { resumeToken })); // 8
    for (let i = 8; i < RESPONDER_LIMITS.callsPerLinkPerMinute; i += 1) await getResponderState(t.ctx, link.token);

    for (const call of [
      getResponderState(t.ctx, link.token),
      giveConsent(t.ctx, link.token, CONSENT_YES, {}),
      submitQuick(t.ctx, link.token, { resumeToken }, QUICK),
      closeLink(t.ctx, link.token, {}, "stop"),
      prepareInterviewStart(t.ctx, link.token, { resumeToken }),
    ]) {
      expect(await errorOf(call)).toMatchObject({ code: "rate_limited" });
    }
    // A burst of other calls never blocks a safety report: it has only its own daily limit.
    expect(await fileSafetyReport(t.ctx, link.token, {}, { category: "other" })).toEqual({ ok: true });
    // Refused calls don't close the link.
    t.clock.advance(MINUTE_MS);
    expect((await getResponderState(t.ctx, link.token)).state).toBe("live");
  });

  it("keeps each link's budget separate, and limits unknown tokens the same way", async () => {
    const busy = await makeLink(t.ctx);
    const quiet = await makeLink(t.ctx);
    const unknown = randomToken(LINK_TOKEN_BYTES);
    for (let i = 0; i < RESPONDER_LIMITS.callsPerLinkPerMinute; i += 1) {
      await getResponderState(t.ctx, busy.token);
      await getResponderState(t.ctx, unknown);
    }
    expect(await errorOf(getResponderState(t.ctx, busy.token))).toMatchObject({ code: "rate_limited" });
    expect(await errorOf(getResponderState(t.ctx, unknown))).toMatchObject({ code: "rate_limited" });
    expect((await getResponderState(t.ctx, quiet.token)).state).toBe("live");
  });

  it("keys the limit by a hash of the token, never the raw token", async () => {
    const { ctx, keys } = withRecordedKeys();
    const link = await makeLink(t.ctx);
    const resumeToken = await consent(ctx, link.token);
    await getResponderState(ctx, link.token, { resumeToken });
    await submitQuick(ctx, link.token, { resumeToken }, QUICK);
    await fileSafetyReport(ctx, link.token, {}, { category: "other" });
    await closeLink(ctx, link.token, {}, "stop");

    expect(keys.length).toBeGreaterThanOrEqual(5);
    for (const key of keys) {
      expect(key).not.toContain(link.token);
      expect(key).not.toContain(resumeToken);
      expect(key).toContain(hashToken(link.token));
    }
  });

  it("takes at most 5 safety reports per link per 24 hours", async () => {
    const link = await makeLink(t.ctx);
    for (let i = 0; i < RESPONDER_LIMITS.safetyReportsPerLinkPerDay; i += 1) {
      expect(await fileSafetyReport(t.ctx, link.token, {}, { category: "other" })).toEqual({ ok: true });
    }
    expect(await errorOf(fileSafetyReport(t.ctx, link.token, {}, { category: "other" }))).toMatchObject({ code: "rate_limited" });
    expect(await t.ctx.db.select().from(safetyReports)).toHaveLength(5);

    // Another link is unaffected; the same link takes reports again a day later.
    const other = await makeLink(t.ctx);
    expect(await fileSafetyReport(t.ctx, other.token, {}, { category: "other" })).toEqual({ ok: true });
    t.clock.advance(DAY_MS);
    expect(await fileSafetyReport(t.ctx, link.token, {}, { category: "other" })).toEqual({ ok: true });
  });
});
