import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DAY_MS, HOUR_MS } from "@/server/clock";
import { RESPONDER_LIMITS } from "@/server/responder";
import { createTestContext, type TestContext } from "../../helpers/context";
import { makeUser } from "../../helpers/fixtures";
import { useContextForRoutes } from "../../helpers/http";
import {
  callResponder,
  CONSENT_YES,
  Device,
  makeLink,
  ownerCookies,
  QUICK,
  replyJson,
  resetAll,
  type RouteName,
  type TestLink,
} from "./support";

const CALLS = RESPONDER_LIMITS.callsPerLinkAndNetworkPerMinute;
const REPORTS = RESPONDER_LIMITS.safetyReportsPerLinkAndNetworkPerDay;

/** Where the tests' browsers call from (sent as X-Forwarded-For). */
const PHONE = "198.51.100.20"; // the responder's phone
const REQUESTER = "203.0.113.7"; // the requester's own browser: signed in (the preview) or a private window

const ANSWER = { text: "It was a nice walk by the river." };

type Reply = { status: number; headers: Headers };

/**
 * Spec: Limits, CLAUDE.md invariants 2 and 3. Whoever holds a link (usually the requester) must not
 * learn from their own allowance, or the Retry-After they're told, whether anyone else opened it,
 * answered it, how, or filed a safety report, and must not be able to lock a responder out.
 */
describe("responder budgets are per link and network", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
    useContextForRoutes(t.ctx);
  });
  beforeEach(async () => {
    await resetAll(t);
    t.llm.setHandler("interview_turn", () => replyJson());
  });
  afterAll(async () => {
    await t.close();
  });

  /** Repeats a call until it gets a 429: how many got past the limit (whatever they answered) and the Retry-After header. */
  async function untilRefused(call: () => Promise<Reply>): Promise<{ allowed: number; retryAfter: string | null }> {
    for (let allowed = 0; allowed <= 100; allowed += 1) {
      const res = await call();
      if (res.status === 429) return { allowed, retryAfter: res.headers.get("retry-after") };
    }
    throw new Error("never refused");
  }

  /** The responder's phone uses the link: the landing, 18+, the quick option, the chat and four answers. */
  async function phoneUsesLink(link: TestLink): Promise<void> {
    const phone = new Device(link.token, {}, PHONE);
    expect((await phone.state()).status).toBe(200);
    expect((await phone.consent()).status).toBe(200);
    expect((await phone.call("quick", QUICK)).status).toBe(200);
    expect((await phone.call("interview")).status).toBe(200);
    for (let i = 0; i < 4; i += 1) expect((await phone.call("message", ANSWER)).status).toBe(200);
  }

  /** What a private window repeats, after the set-up it needs; the number is what's left of its budget after that set-up. */
  const privateWindowProbes: [string, number, (link: TestLink) => Promise<() => Promise<Reply>>][] = [
    ["landing loads", CALLS, async (link) => () => callResponder("state", link.token, { ip: REQUESTER })],
    ["18+ confirmations", CALLS, async (link) => () => new Device(link.token, {}, REQUESTER).consent()],
    [
      "quick sends",
      CALLS - 1,
      async (link) => {
        const window = new Device(link.token, {}, REQUESTER);
        await window.consent();
        return () => window.call("quick", QUICK);
      },
    ],
    [
      "interview answers",
      CALLS - 2,
      async (link) => {
        const window = new Device(link.token, {}, REQUESTER);
        await window.consent();
        await window.call("interview");
        return () => window.call("message", ANSWER);
      },
    ],
  ];

  it.each(privateWindowProbes)(
    "%s: a private window gets the same allowance and Retry-After whether or not a phone on another network used the link",
    async (_name, allowed, probe) => {
      const quiet = await makeLink(t);
      const used = await makeLink(t);
      await phoneUsesLink(used);
      t.clock.advance(20_000);

      const onQuiet = await untilRefused(await probe(quiet));
      const onUsed = await untilRefused(await probe(used));
      expect(onUsed).toEqual(onQuiet);
      expect(onQuiet).toEqual({ allowed, retryAfter: "60" });
    },
  );

  /** The owner's signed-in browser: the preview loads (200), and every write is refused (403) once it has counted. */
  const ownerProbes: [string, RouteName, unknown][] = [
    ["landing loads", "state", undefined],
    ["18+ confirmations", "consent", CONSENT_YES],
    ["quick sends", "quick", QUICK],
    ["interview answers", "message", ANSWER],
  ];

  it.each(ownerProbes)(
    "%s: the owner's preview gets the same allowance and Retry-After whether or not a phone on another network used the link",
    async (_name, route, body) => {
      const requesterId = (await makeUser(t.ctx)).id;
      const quiet = await makeLink(t, { requesterId });
      const used = await makeLink(t, { requesterId });
      const cookies = await ownerCookies(t, quiet);
      await phoneUsesLink(used);
      t.clock.advance(20_000);

      const probe = (link: TestLink) => async () => {
        const res = await callResponder(route, link.token, { body, cookies, ip: REQUESTER });
        if (res.status !== 429) expect(res.status).toBe(route === "state" ? 200 : 403);
        if (res.status === 200) expect(res.json).toMatchObject({ preview: true, session: null });
        return res;
      };
      const onQuiet = await untilRefused(probe(quiet));
      const onUsed = await untilRefused(probe(used));
      expect(onUsed).toEqual(onQuiet);
      expect(onQuiet).toEqual({ allowed: CALLS, retryAfter: "60" });
    },
  );

  it("never shows a prober on another network, every 2 minutes, a responder arriving at any moment, nor refuses the responder", async () => {
    for (let offset = 0; offset < 120; offset += 20) {
      await resetAll(t);
      const link = await makeLink(t);
      const start = t.clock.now().getTime();
      const phone = new Device(link.token, {}, PHONE);
      const probe = () => untilRefused(() => callResponder("state", link.token, { ip: REQUESTER }));
      const events: { at: number; run: () => Promise<void> }[] = [
        ...[0, 120, 240].map((at) => ({ at, run: async () => expect(await probe()).toEqual({ allowed: CALLS, retryAfter: "60" }) })),
        { at: offset, run: async () => expect((await phone.state()).status).toBe(200) },
        { at: offset + 5, run: async () => expect((await phone.consent()).status).toBe(200) },
        { at: offset + 25, run: async () => expect((await phone.call("quick", QUICK)).status).toBe(200) },
      ];
      for (const event of events.sort((a, b) => a.at - b.at)) {
        t.clock.set(new Date(start + event.at * 1000).toISOString());
        await event.run();
      }
    }
  });

  it("lets the owner's flood of preview loads leave the responder's budget whole", async () => {
    const link = await makeLink(t);
    const owner = await ownerCookies(t, link);
    expect(await untilRefused(() => callResponder("state", link.token, { cookies: owner, ip: REQUESTER }))).toEqual({
      allowed: CALLS,
      retryAfter: "60",
    });
    t.clock.advance(10_000);
    const phone = new Device(link.token, {}, PHONE);
    expect((await phone.state()).status).toBe(200);
    expect((await phone.consent()).status).toBe(200);
    expect((await phone.call("close", { reason: "stop" })).status).toBe(200);
  });

  it("a private window's safety reports get the same allowance and Retry-After whether or not a phone on another network reported", async () => {
    const quiet = await makeLink(t);
    const reported = await makeLink(t);
    const phone = new Device(reported.token, {}, PHONE);
    expect((await phone.call("safety", { category: "felt_unsafe", details: "He followed me to my car." })).status).toBe(200);
    t.clock.advance(3 * HOUR_MS);

    const probe = (link: TestLink) => () => callResponder("safety", link.token, { body: { category: "other" }, ip: REQUESTER });
    const onQuiet = await untilRefused(probe(quiet));
    const onReported = await untilRefused(probe(reported));
    expect(onReported).toEqual(onQuiet);
    expect(onQuiet).toEqual({ allowed: REPORTS, retryAfter: String(DAY_MS / 1000) });
  });

  it("lets nobody on another network use up a responder's safety budget, on a live or an expired link", async () => {
    for (const link of [await makeLink(t), await makeLink(t, { status: "expired" })]) {
      expect(await untilRefused(() => callResponder("safety", link.token, { body: { category: "other" }, ip: REQUESTER }))).toMatchObject({
        allowed: REPORTS,
      });
      const phone = new Device(link.token, {}, PHONE);
      for (let i = 0; i < REPORTS; i += 1) expect((await phone.call("safety", { category: "felt_unsafe" })).status).toBe(200);
    }
  });

  it("shares one budget among browsers on the same network (the documented residual)", async () => {
    const link = await makeLink(t);
    const laptop = new Device(link.token, {}, PHONE);
    for (let i = 0; i < 20; i += 1) expect((await laptop.state()).status).toBe(200);
    t.clock.advance(20_000);
    const tablet = new Device(link.token, { rb: "b".repeat(22) }, PHONE);
    expect(await untilRefused(() => tablet.state())).toEqual({ allowed: CALLS - 20, retryAfter: "40" });
  });

  it("shares a budget across one IPv6 /64, and not across /64s", async () => {
    const link = await makeLink(t);
    for (let i = 0; i < CALLS; i += 1) expect((await callResponder("state", link.token, { ip: "2001:db8:1:2::a" })).status).toBe(200);
    expect((await callResponder("state", link.token, { ip: "2001:db8:1:2:ffff::b" })).status).toBe(429);
    expect((await callResponder("state", link.token, { ip: "2001:db8:1:3::a" })).status).toBe(200);
  });
});
