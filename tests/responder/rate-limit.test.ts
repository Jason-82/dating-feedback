import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createSession } from "@/server/auth/sessions";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "@/server/clock";
import type { AppContext } from "@/server/context";
import { createFieldCrypto } from "@/server/crypto/fields";
import { hashToken, LINK_TOKEN_BYTES, randomToken } from "@/server/crypto/tokens";
import { rowsOf } from "@/server/db/client";
import { safetyReports } from "@/server/db/schema";
import { createRateLimiter, type RateLimiter } from "@/server/ratelimit";
import { closeLink } from "@/server/responder/close";
import { claimForDevice, prepareInterviewStart, prepareInterviewTurn } from "@/server/responder/claim";
import { BROWSER_COOKIE_BYTES, RESPONDER_LIMITS, resolveLink } from "@/server/responder/link";
import { fileSafetyReport } from "@/server/responder/safety-form";
import { giveConsent, requireResponderSession, type ResponderDevice } from "@/server/responder/session";
import { getResponderState } from "@/server/responder/state";
import { submitQuick } from "@/server/responder/quick";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeUser } from "../helpers/fixtures";
import { CONSENT_YES, consent, errorOf, insertInterview, makeLink, QUICK, resetTestState, type TestLink } from "./support";

const CALLS = RESPONDER_LIMITS.callsPerLinkAndNetworkPerMinute;
const REPORTS = RESPONDER_LIMITS.safetyReportsPerLinkAndNetworkPerDay;

/** Where the tests' devices call from. */
const PHONE = "198.51.100.20"; // the responder's phone
const REQUESTER = "203.0.113.7"; // the requester's own browser: signed in (the preview) or a private window

type Probe = (link: TestLink, device: ResponderDevice) => Promise<() => Promise<unknown>>;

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
      hit: (key, limit, windowMs, options) => {
        keys.push(key);
        return inner.hit(key, limit, windowMs, options);
      },
    };
    return { ctx: { ...t.ctx, rateLimiter }, keys };
  }

  /** Repeats a call until the limit refuses it: how many got past the limit (whatever they answered) and the refusal's retry time. */
  async function untilRefused(call: () => Promise<unknown>): Promise<{ allowed: number; retryAfterSeconds: unknown }> {
    for (let allowed = 0; allowed <= 100; allowed += 1) {
      const error = await errorOf(call());
      if (error?.code === "rate_limited") return { allowed, retryAfterSeconds: error.details?.retryAfterSeconds };
    }
    throw new Error("never refused");
  }

  /** The responder's phone uses the link: the landing, 18+, the quick option, the chat and four answers (8 calls). */
  async function phoneUsesLink(link: TestLink): Promise<void> {
    const phone: ResponderDevice = { ip: PHONE, rbCookie: randomToken(BROWSER_COOKIE_BYTES) };
    expect((await getResponderState(t.ctx, link.token, phone)).state).toBe("live");
    const device = { ...phone, resumeToken: await consent(t.ctx, link.token, phone) };
    await submitQuick(t.ctx, link.token, device, QUICK);
    const { responseId } = await prepareInterviewStart(t.ctx, link.token, device);
    await insertInterview(t.ctx, link, responseId);
    for (let i = 0; i < 4; i += 1) await prepareInterviewTurn(t.ctx, link.token, device);
  }

  describe("one client's calls never use up, or show in, another client's budget", () => {
    /** What a fresh device repeats, after the set-up it needs; the number is what's left of its budget after that set-up. */
    const freshDeviceProbes: [string, number, Probe][] = [
      ["landing loads", CALLS, async (link, device) => () => getResponderState(t.ctx, link.token, device)],
      ["18+ confirmations", CALLS, async (link, device) => () => giveConsent(t.ctx, link.token, CONSENT_YES, device)],
      [
        "quick sends",
        CALLS - 1,
        async (link, device) => {
          const withSession = { ...device, resumeToken: await consent(t.ctx, link.token, device) };
          return () => submitQuick(t.ctx, link.token, withSession, QUICK);
        },
      ],
      [
        "interview answers",
        CALLS - 2,
        async (link, device) => {
          const withSession = { ...device, resumeToken: await consent(t.ctx, link.token, device) };
          const { responseId } = await prepareInterviewStart(t.ctx, link.token, withSession);
          await insertInterview(t.ctx, link, responseId);
          return () => prepareInterviewTurn(t.ctx, link.token, withSession);
        },
      ],
    ];

    it.each(freshDeviceProbes)(
      "%s: a fresh device gets the same allowance and Retry-After whether or not a phone on another network used the link",
      async (_name, allowed, probe) => {
        const quiet = await makeLink(t.ctx);
        const used = await makeLink(t.ctx);
        await phoneUsesLink(used);
        t.clock.advance(20_000);

        const onQuiet = await untilRefused(await probe(quiet, { ip: REQUESTER }));
        const onUsed = await untilRefused(await probe(used, { ip: REQUESTER }));
        expect(onUsed).toEqual(onQuiet);
        expect(onQuiet).toEqual({ allowed, retryAfterSeconds: 60 });
      },
    );

    /** The owner's signed-in browser: the preview loads, and every write is refused (forbidden) once it has counted. */
    const ownerProbes: [string, Probe][] = [
      [
        "landing loads",
        async (link, device) => async () => expect(await getResponderState(t.ctx, link.token, device)).toMatchObject({ preview: true }),
      ],
      ["18+ confirmations", async (link, device) => () => giveConsent(t.ctx, link.token, CONSENT_YES, device)],
      ["quick sends", async (link, device) => () => submitQuick(t.ctx, link.token, device, QUICK)],
      ["interview answers", async (link, device) => () => prepareInterviewTurn(t.ctx, link.token, device)],
    ];

    it.each(ownerProbes)(
      "%s: the owner's preview gets the same allowance and Retry-After whether or not a phone on another network used the link",
      async (_name, probe) => {
        const requesterId = (await makeUser(t.ctx)).id;
        const quiet = await makeLink(t.ctx, { requesterId });
        const used = await makeLink(t.ctx, { requesterId });
        const owner = { ip: REQUESTER, ownerSessionToken: (await createSession(t.ctx, { userId: requesterId })).token };
        await phoneUsesLink(used);
        t.clock.advance(20_000);

        const onQuiet = await untilRefused(await probe(quiet, owner));
        const onUsed = await untilRefused(await probe(used, owner));
        expect(onUsed).toEqual(onQuiet);
        expect(onQuiet).toEqual({ allowed: CALLS, retryAfterSeconds: 60 });
      },
    );

    it("lets nobody on another network lock the responder out, the owner's preview included", async () => {
      const link = await makeLink(t.ctx);
      const owner = { ip: REQUESTER, ownerSessionToken: (await createSession(t.ctx, { userId: link.requesterId })).token };
      expect(await untilRefused(() => getResponderState(t.ctx, link.token, owner))).toEqual({ allowed: CALLS, retryAfterSeconds: 60 });
      expect(await untilRefused(() => getResponderState(t.ctx, link.token, { ip: REQUESTER }))).toMatchObject({ allowed: 0 });

      // Ten seconds later the responder's phone has its whole budget: 29 page loads, then Stop.
      t.clock.advance(10_000);
      for (let i = 1; i < CALLS; i += 1) expect((await getResponderState(t.ctx, link.token, { ip: PHONE })).state).toBe("live");
      expect(await closeLink(t.ctx, link.token, { ip: PHONE }, "stop")).toEqual({ ok: true });
    });

    it("a private window's safety allowance and Retry-After don't show that a phone on another network reported", async () => {
      const quiet = await makeLink(t.ctx);
      const reported = await makeLink(t.ctx);
      expect(await fileSafetyReport(t.ctx, reported.token, { ip: PHONE }, { category: "felt_unsafe" })).toEqual({ ok: true });
      t.clock.advance(3 * HOUR_MS);

      const probe = (link: TestLink) => () => fileSafetyReport(t.ctx, link.token, { ip: REQUESTER }, { category: "other" });
      const onQuiet = await untilRefused(probe(quiet));
      const onReported = await untilRefused(probe(reported));
      expect(onReported).toEqual(onQuiet);
      expect(onQuiet).toEqual({ allowed: REPORTS, retryAfterSeconds: DAY_MS / 1000 });
    });

    it("a requester on another network can't use up a responder's safety budget", async () => {
      const link = await makeLink(t.ctx);
      expect(await untilRefused(() => fileSafetyReport(t.ctx, link.token, { ip: REQUESTER }, { category: "other" }))).toMatchObject({
        allowed: REPORTS,
      });
      for (let i = 0; i < REPORTS; i += 1) {
        expect(await fileSafetyReport(t.ctx, link.token, { ip: PHONE }, { category: "felt_unsafe" })).toEqual({ ok: true });
      }
      expect(await t.ctx.db.select().from(safetyReports)).toHaveLength(2 * REPORTS);
    });
  });

  it("shares one budget among devices on the same network, which the spec accepts", async () => {
    const link = await makeLink(t.ctx);
    const laptop = { ip: PHONE, rbCookie: randomToken(BROWSER_COOKIE_BYTES) };
    const tablet = { ip: PHONE, rbCookie: randomToken(BROWSER_COOKIE_BYTES) };
    for (let i = 0; i < 20; i += 1) await getResponderState(t.ctx, link.token, laptop);
    t.clock.advance(20_000);
    expect(await untilRefused(() => getResponderState(t.ctx, link.token, tablet))).toEqual({ allowed: CALLS - 20, retryAfterSeconds: 40 });

    await fileSafetyReport(t.ctx, link.token, laptop, { category: "other" });
    const tabletReports = await untilRefused(() => fileSafetyReport(t.ctx, link.token, tablet, { category: "other" }));
    expect(tabletReports).toMatchObject({ allowed: REPORTS - 1 });
  });

  it("shares a budget across one IPv6 /64 but not across /64s, and reads an IPv4-mapped address as IPv4", async () => {
    const link = await makeLink(t.ctx);
    for (let i = 0; i < CALLS; i += 1) await getResponderState(t.ctx, link.token, { ip: "2001:db8:1:2::a" });
    expect(await errorOf(getResponderState(t.ctx, link.token, { ip: "2001:db8:1:2:ffff::b" }))).toMatchObject({ code: "rate_limited" });
    expect(await errorOf(getResponderState(t.ctx, link.token, { ip: "2001:db8:1:3::a" }))).toBeNull();

    for (let i = 0; i < CALLS; i += 1) await getResponderState(t.ctx, link.token, { ip: PHONE });
    expect(await errorOf(getResponderState(t.ctx, link.token, { ip: `::ffff:${PHONE}` }))).toMatchObject({ code: "rate_limited" });
  });

  it("without a usable IP, keys the budget by a well-formed rb cookie, else by one bucket for the link", async () => {
    const link = await makeLink(t.ctx);
    const browser = { ip: "unknown", rbCookie: randomToken(BROWSER_COOKIE_BYTES) };
    for (let i = 0; i < CALLS; i += 1) await getResponderState(t.ctx, link.token, browser);
    expect(await errorOf(getResponderState(t.ctx, link.token, browser))).toMatchObject({ code: "rate_limited" });
    expect(await errorOf(getResponderState(t.ctx, link.token, { ip: "unknown", rbCookie: randomToken(BROWSER_COOKIE_BYTES) }))).toBeNull();
    // A usable IP always wins over the cookie.
    expect(await errorOf(getResponderState(t.ctx, link.token, { ...browser, ip: PHONE }))).toBeNull();

    for (let i = 0; i < CALLS; i += 1) await getResponderState(t.ctx, link.token, { ip: "unknown" });
    for (const device of [{}, { ip: "" }, { rbCookie: "not-a-cookie" }]) {
      expect(await errorOf(getResponderState(t.ctx, link.token, device))).toMatchObject({ code: "rate_limited" });
    }
  });

  it("allows 30 calls a minute per link and network, then refuses with that window's retry time, then allows again", async () => {
    const link = await makeLink(t.ctx);
    const phone = { ip: PHONE };
    for (let i = 0; i < CALLS; i += 1) expect((await getResponderState(t.ctx, link.token, phone)).state).toBe("live");
    t.clock.advance(15_000);
    expect(await errorOf(getResponderState(t.ctx, link.token, phone))).toMatchObject({
      code: "rate_limited",
      details: { retryAfterSeconds: 45 },
    });

    t.clock.advance(45_000);
    expect((await getResponderState(t.ctx, link.token, phone)).state).toBe("live");
  });

  it("counts one budget whichever app instance serves the call: the instances share the bucket and its keyed hash", async () => {
    const link = await makeLink(t.ctx);
    const phone = { ip: PHONE };
    // Another serverless instance: its own context, key ring read from the same config, the same database.
    const other: AppContext = {
      ...t.ctx,
      crypto: createFieldCrypto(t.ctx.config.fieldKeys),
      rateLimiter: createRateLimiter({ db: t.ctx.db, clock: t.clock }),
    };
    for (let i = 0; i < CALLS; i += 1) await getResponderState(i % 2 === 0 ? t.ctx : other, link.token, phone);
    for (const ctx of [t.ctx, other]) {
      expect(await errorOf(getResponderState(ctx, link.token, phone))).toMatchObject({ code: "rate_limited", details: { retryAfterSeconds: 60 } });
    }
  });

  it("counts every responder service except safety reports, one unit per call, against the caller's budget on the link", async () => {
    const link = await makeLink(t.ctx);
    const caller = { ip: PHONE };
    const resumeToken = await consent(t.ctx, link.token, caller); // 1
    const device = { ...caller, resumeToken };
    await submitQuick(t.ctx, link.token, device, QUICK); // 2
    const session = await requireResponderSession(t.ctx, link.token, device); // 3
    await claimForDevice(t.ctx, session.link, session.session, caller); // 4
    await resolveLink(t.ctx, link.token, caller); // 5
    await prepareInterviewStart(t.ctx, link.token, { ...caller, resumeToken: await consent(t.ctx, link.token, caller) }); // 6, 7
    await errorOf(prepareInterviewTurn(t.ctx, link.token, device)); // 8
    for (let i = 8; i < CALLS; i += 1) await getResponderState(t.ctx, link.token, caller);

    for (const call of [
      () => getResponderState(t.ctx, link.token, caller),
      () => giveConsent(t.ctx, link.token, CONSENT_YES, caller),
      () => submitQuick(t.ctx, link.token, device, QUICK),
      () => closeLink(t.ctx, link.token, caller, "stop"),
      () => requireResponderSession(t.ctx, link.token, device),
      () => claimForDevice(t.ctx, session.link, session.session, caller),
      () => resolveLink(t.ctx, link.token, caller),
      () => prepareInterviewStart(t.ctx, link.token, device),
      () => prepareInterviewTurn(t.ctx, link.token, device),
    ]) {
      expect(await errorOf(call())).toMatchObject({ code: "rate_limited" });
    }
    // A burst of other calls never blocks a safety report: it has only its own daily limit.
    expect(await fileSafetyReport(t.ctx, link.token, caller, { category: "other" })).toEqual({ ok: true });
    // Refused calls don't close the link.
    t.clock.advance(MINUTE_MS);
    expect((await getResponderState(t.ctx, link.token, caller)).state).toBe("live");
  });

  it("keeps each link's budget separate, and limits unknown tokens the same way", async () => {
    const busy = await makeLink(t.ctx);
    const quiet = await makeLink(t.ctx);
    const unknown = randomToken(LINK_TOKEN_BYTES);
    const phone = { ip: PHONE };
    for (let i = 0; i < CALLS; i += 1) {
      await getResponderState(t.ctx, busy.token, phone);
      await getResponderState(t.ctx, unknown, phone);
    }
    expect(await errorOf(getResponderState(t.ctx, busy.token, phone))).toMatchObject({ code: "rate_limited" });
    expect(await errorOf(getResponderState(t.ctx, unknown, phone))).toMatchObject({ code: "rate_limited" });
    expect((await getResponderState(t.ctx, quiet.token, phone)).state).toBe("live");
  });

  it("keys each budget by its name and one keyed hash: never the token, its stored hash, the IP or the cookie", async () => {
    const { ctx, keys } = withRecordedKeys();
    const link = await makeLink(t.ctx);
    const other = await makeLink(t.ctx);
    const rbCookie = randomToken(BROWSER_COOKIE_BYTES);
    const phone = { ip: PHONE, rbCookie };
    const resumeToken = await consent(ctx, link.token, phone);
    await getResponderState(ctx, link.token, { ...phone, resumeToken });
    await submitQuick(ctx, link.token, { ...phone, resumeToken }, QUICK);
    await closeLink(ctx, link.token, phone, "stop");
    await fileSafetyReport(ctx, link.token, phone, { category: "other" });
    await getResponderState(ctx, link.token, { ip: "2001:db8:1:2::a" });
    await getResponderState(ctx, link.token, { ip: "unknown", rbCookie });
    await getResponderState(ctx, other.token, phone);
    await getResponderState(ctx, other.token, {});

    expect(keys).toHaveLength(9);
    const secrets = [link.token, other.token, hashToken(link.token), hashToken(other.token), resumeToken, rbCookie, PHONE, "2001:db8", "no-network"];
    for (const key of keys) {
      for (const secret of secrets) expect(key).not.toContain(secret);
      expect(key).toMatch(/^responder(-safety)?:[A-Za-z0-9_-]{43}$/);
    }
    const [consentKey, stateKey, quickKey, closeKey, safetyKey, ipv6Key, cookieKey, otherLinkKey, noNetworkKey] = keys as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const hashPart = (key: string) => key.slice(key.indexOf(":") + 1);
    // The phone's calls share one bucket and its safety reports another; other networks and the cookie-only caller have their own.
    expect(new Set([consentKey, stateKey, quickKey, closeKey]).size).toBe(1);
    expect(safetyKey.startsWith("responder-safety:")).toBe(true);
    expect(new Set([consentKey, ipv6Key, cookieKey]).size).toBe(3);
    // Nothing pairs up one caller's call and safety buckets, or the same network's buckets on two links.
    expect(hashPart(safetyKey)).not.toBe(hashPart(consentKey));
    expect(hashPart(otherLinkKey)).not.toBe(hashPart(consentKey));
    // The shared bucket of a link's callers without a usable IP is a keyed hash too, one per link.
    expect(noNetworkKey).not.toBe(otherLinkKey);
  });

  it("stores no bucket that can be matched to its link: a landing view leaves nothing that joins to requests", async () => {
    const viewed = await makeLink(t.ctx);
    await makeLink(t.ctx);
    // Two people on two networks open the landing page; nobody consents or answers.
    await resolveLink(t.ctx, viewed.token, { ip: "203.0.113.7" });
    await resolveLink(t.ctx, viewed.token, { ip: PHONE });
    await resolveLink(t.ctx, viewed.token, { ip: PHONE });
    await fileSafetyReport(t.ctx, viewed.token, { ip: PHONE }, { category: "other" });

    const buckets = rowsOf<{ key: string }>(await t.ctx.db.execute(sql`select key from rate_limit_buckets`));
    expect(buckets).toHaveLength(3);
    const joined = rowsOf<{ id: string }>(
      await t.ctx.db.execute(sql`
        select r.id from requests r join rate_limit_buckets b on position(r.token_hash in b.key) > 0
      `),
    );
    expect(joined).toEqual([]);
  });

  it("takes at most 5 safety reports per link and network per 24 hours", async () => {
    const link = await makeLink(t.ctx);
    const phone = { ip: PHONE };
    for (let i = 0; i < REPORTS; i += 1) {
      expect(await fileSafetyReport(t.ctx, link.token, phone, { category: "other" })).toEqual({ ok: true });
    }
    expect(await errorOf(fileSafetyReport(t.ctx, link.token, phone, { category: "other" }))).toMatchObject({ code: "rate_limited" });
    expect(await t.ctx.db.select().from(safetyReports)).toHaveLength(REPORTS);

    // Another link is unaffected; the same link takes reports again a day later.
    const other = await makeLink(t.ctx);
    expect(await fileSafetyReport(t.ctx, other.token, phone, { category: "other" })).toEqual({ ok: true });
    t.clock.advance(DAY_MS);
    expect(await fileSafetyReport(t.ctx, link.token, phone, { category: "other" })).toEqual({ ok: true });
  });
});
