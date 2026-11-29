import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { deleteAccount } from "@/server/account/delete";
import { HOUR_MS, MINUTE_MS } from "@/server/clock";
import type { AppContext } from "@/server/context";
import { createFieldCrypto } from "@/server/crypto/fields";
import { randomToken } from "@/server/crypto/tokens";
import { groupingSignals, reports, responses } from "@/server/db/schema";
import { runCronTick } from "@/server/jobs/runner";
import { closeLink } from "@/server/responder/close";
import { prepareInterviewStart } from "@/server/responder/claim";
import { GROUPING_WINDOW_MS } from "@/server/responder/grouping";
import { giveConsent } from "@/server/responder/session";
import { submitQuick } from "@/server/responder/quick";
import { createTestContext, type TestContext } from "../helpers/context";
import { consent, CONSENT_UNDER_18, databaseText, makeLink, QUICK, resetTestState, type TestLink } from "./support";

// Nothing here signs in, so the owner check's session lookup is stubbed out.
vi.mock("@/server/auth/sessions", () => ({ SESSION_COOKIE: "sid", peekRequesterSession: async () => null }));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("grouping: the same browser or network answering several of one requester's links", () => {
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

  /**
   * A fresh device answers the link (quick option) with these signals; returns its response's group
   * id. `ctx` stands for the app instance that serves it.
   */
  async function answer(link: TestLink, signals: { rbCookie?: string; ip?: string }, ctx: AppContext = t.ctx): Promise<string | null> {
    const resumeToken = await consent(ctx, link.token);
    await submitQuick(ctx, link.token, { resumeToken, ...signals }, QUICK);
    return groupOf(link);
  }

  /** Like `answer`, but returns the device's resume token, for "This wasn't me" or under-18 later. */
  async function answerKeepingDevice(link: TestLink, signals: { rbCookie?: string; ip?: string }): Promise<string> {
    const resumeToken = await consent(t.ctx, link.token);
    await submitQuick(t.ctx, link.token, { resumeToken, ...signals }, QUICK);
    return resumeToken;
  }

  async function pooledResponse(link: TestLink): Promise<{ id: string; groupId: string | null } | null> {
    const [row] = await t.ctx.db
      .select({ id: responses.id, groupId: responses.responderGroupId })
      .from(responses)
      .where(and(eq(responses.requestId, link.requestId), eq(responses.isShadow, false)));
    return row ?? null;
  }

  async function groupOf(link: TestLink, isShadow = false): Promise<string | null> {
    const [row] = await t.ctx.db
      .select({ groupId: responses.responderGroupId })
      .from(responses)
      .where(and(eq(responses.requestId, link.requestId), eq(responses.isShadow, isShadow)));
    return row?.groupId ?? null;
  }

  const rb = () => randomToken(16);

  /** A new link of the requester, answered now with these signals. */
  async function answerNewLink(requesterId: string, signals: { rbCookie?: string; ip?: string }): Promise<TestLink> {
    const link = await makeLink(t.ctx, { requesterId });
    await answer(link, signals);
    return link;
  }

  async function responseIdOf(link: TestLink): Promise<string> {
    const [row] = await t.ctx.db
      .select({ id: responses.id })
      .from(responses)
      .where(and(eq(responses.requestId, link.requestId), eq(responses.isShadow, false)));
    return row!.id;
  }

  /** Responders among the requester's pooled responses, counted the way pooling does (group id, else response id). */
  async function responderCount(requesterId: string): Promise<number> {
    const rows = await t.ctx.db
      .select({ id: responses.id, groupId: responses.responderGroupId })
      .from(responses)
      .where(and(eq(responses.userId, requesterId), eq(responses.isShadow, false)));
    return new Set(rows.map((row) => row.groupId ?? row.id)).size;
  }

  /** Puts responses in a released report, as a monthly release leaves them. */
  async function release(requesterId: string, links: TestLink[], period = "2026-10"): Promise<string[]> {
    const ids = await Promise.all(links.map((link) => responseIdOf(link)));
    const reportId = randomUUID();
    await t.ctx.db.insert(reports).values({ id: reportId, userId: requesterId, period, nResponses: 3, content: {}, releasedAt: t.clock.now() });
    await t.ctx.db.update(responses).set({ reportId }).where(inArray(responses.id, ids));
    return ids;
  }

  /** Group and report ids of these responses, in the order given. */
  async function storedRows(ids: string[]) {
    const rows = await t.ctx.db
      .select({ id: responses.id, groupId: responses.responderGroupId, reportId: responses.reportId })
      .from(responses)
      .where(inArray(responses.id, ids));
    return ids.map((id) => rows.find((row) => row.id === id));
  }

  it("gives two links answered from one browser the same random group id", async () => {
    const first = await makeLink(t.ctx);
    const second = await makeLink(t.ctx, { requesterId: first.requesterId });
    const browser = rb();

    expect(await answer(first, { rbCookie: browser })).toBeNull();
    const group = await answer(second, { rbCookie: browser });
    expect(group).toMatch(UUID);
    expect(await groupOf(first)).toBe(group);
  });

  it("groups by network too, and ignores an unknown address", async () => {
    const first = await makeLink(t.ctx);
    const second = await makeLink(t.ctx, { requesterId: first.requesterId });
    const third = await makeLink(t.ctx, { requesterId: first.requesterId });
    const fourth = await makeLink(t.ctx, { requesterId: first.requesterId });

    await answer(first, { rbCookie: rb(), ip: "198.51.100.23" });
    const group = await answer(second, { rbCookie: rb(), ip: "198.51.100.23" });
    expect(group).toMatch(UUID);
    expect(await groupOf(first)).toBe(group);

    await answer(third, { ip: "unknown" });
    expect(await answer(fourth, { ip: "unknown" })).toBeNull();
    expect(await groupOf(third)).toBeNull();
  });

  it("never groups different requesters' links, even from one browser and network", async () => {
    const mine = await makeLink(t.ctx);
    const theirs = await makeLink(t.ctx);
    const signals = { rbCookie: rb(), ip: "203.0.113.9" };
    await answer(mine, signals);
    expect(await answer(theirs, signals)).toBeNull();
    expect(await groupOf(mine)).toBeNull();
  });

  it("merges groups when one answer matches two of them", async () => {
    const a = await makeLink(t.ctx);
    const [b, c, d] = [
      await makeLink(t.ctx, { requesterId: a.requesterId }),
      await makeLink(t.ctx, { requesterId: a.requesterId }),
      await makeLink(t.ctx, { requesterId: a.requesterId }),
    ];
    const browserX = rb();
    const browserY = rb();
    await answer(a, { rbCookie: browserX, ip: "192.0.2.1" });
    await answer(b, { rbCookie: browserX, ip: "192.0.2.2" });
    await answer(c, { rbCookie: browserY, ip: "192.0.2.3" });
    expect(await groupOf(c)).toBeNull();
    // Browser X's group and network 192.0.2.3's response meet in one answer.
    await answer(d, { rbCookie: browserX, ip: "192.0.2.3" });
    const groups = new Set(await Promise.all([a, b, c, d].map((link) => groupOf(link))));
    expect(groups.size).toBe(1);
    expect([...groups][0]).toMatch(UUID);
  });

  it("forgets after 24 hours", async () => {
    const first = await makeLink(t.ctx);
    const browser = rb();
    await answer(first, { rbCookie: browser });
    t.clock.advance(24 * HOUR_MS);
    const second = await makeLink(t.ctx, { requesterId: first.requesterId });
    expect(await answer(second, { rbCookie: browser })).toBeNull();
    expect(await groupOf(first)).toBeNull();
  });

  it("groups only a link's pooled response, never a second device's shadow", async () => {
    const first = await makeLink(t.ctx);
    const browser = rb();
    await answer(first, { rbCookie: rb() });
    // A second device on the same link, from the shared browser: a shadow, never grouped or remembered.
    const resumeToken = await consent(t.ctx, first.token);
    await submitQuick(t.ctx, first.token, { resumeToken, rbCookie: browser }, QUICK);
    expect(await groupOf(first, true)).toBeNull();
    const second = await makeLink(t.ctx, { requesterId: first.requesterId });
    expect(await answer(second, { rbCookie: browser })).toBeNull();
  });

  it("runs when the chat claims the pooled response, too", async () => {
    const first = await makeLink(t.ctx);
    const second = await makeLink(t.ctx, { requesterId: first.requesterId });
    const browser = rb();
    await answer(first, { rbCookie: browser });
    const resumeToken = await consent(t.ctx, second.token);
    await prepareInterviewStart(t.ctx, second.token, { resumeToken, rbCookie: browser });
    expect(await groupOf(second)).toMatch(UUID);
    expect(await groupOf(second)).toBe(await groupOf(first));
  });

  it("doesn't group with a response that was deleted since, and remembers the new one instead", async () => {
    const first = await makeLink(t.ctx);
    const browser = rb();
    const resumeToken = await consent(t.ctx, first.token);
    await submitQuick(t.ctx, first.token, { resumeToken, rbCookie: browser }, QUICK);
    await closeLink(t.ctx, first.token, { resumeToken }, "wrong_person");

    const second = await makeLink(t.ctx, { requesterId: first.requesterId });
    const third = await makeLink(t.ctx, { requesterId: first.requesterId });
    expect(await answer(second, { rbCookie: browser })).toBeNull();
    expect(await answer(third, { rbCookie: browser })).toBe(await groupOf(second));
    expect(await groupOf(third)).toMatch(UUID);
  });

  it("stores the cookie and the address only as keyed hashes, besides the random group id", async () => {
    const first = await makeLink(t.ctx);
    const second = await makeLink(t.ctx, { requesterId: first.requesterId });
    const browser = rb();
    const ip = "198.51.100.77";
    await answer(first, { rbCookie: browser, ip });
    await answer(second, { rbCookie: browser, ip });

    const stored = await databaseText(t.ctx.db);
    expect(stored).not.toContain(browser);
    expect(stored).not.toContain(ip);
    expect(stored).not.toContain("browser:");
    expect(stored).not.toContain("net:");
    expect(JSON.stringify(t.logger.entries)).not.toContain(browser);
    expect(JSON.stringify(t.logger.entries)).not.toContain(ip);
    expect(await groupOf(first)).toMatch(UUID);

    // Two rows per answer (cookie and network), each a keyed hash scoped to the requester.
    const signals = await t.ctx.db.select().from(groupingSignals);
    expect(signals).toHaveLength(4);
    expect(new Set(signals.map((row) => row.key)).size).toBe(2);
    for (const row of signals) {
      expect(row.key).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(row).toMatchObject({ userId: first.requesterId, expiresAt: new Date(t.clock.now().getTime() + GROUPING_WINDOW_MS) });
    }
  });

  it("ignores a malformed browser cookie", async () => {
    const first = await makeLink(t.ctx);
    const second = await makeLink(t.ctx, { requesterId: first.requesterId });
    await answer(first, { rbCookie: "short" });
    expect(await answer(second, { rbCookie: "short" })).toBeNull();
  });

  it("remembers across app instances with the same keys, and only forgets when the newest key changes", async () => {
    const first = await makeLink(t.ctx);
    const browser = rb();
    await answer(first, { rbCookie: browser });

    // Another instance: its own crypto, made from the same key ring.
    const sameKeys: AppContext = { ...t.ctx, crypto: createFieldCrypto(t.ctx.config.fieldKeys) };
    const second = await makeLink(t.ctx, { requesterId: first.requesterId });
    expect(await answer(second, { rbCookie: browser }, sameKeys)).toMatch(UUID);
    expect(await groupOf(first)).toBe(await groupOf(second));

    // A rotated ring (a new key first) keys everything afresh: an earlier answer is no longer matched.
    const rotated: AppContext = {
      ...t.ctx,
      crypto: createFieldCrypto([{ kid: "next", key: Buffer.alloc(32, 9) }, ...t.ctx.config.fieldKeys]),
    };
    const third = await makeLink(t.ctx, { requesterId: first.requesterId });
    expect(await answer(third, { rbCookie: browser }, rotated)).toBeNull();
  });

  /**
   * Answers new links of one requester, in turn, with these signals, in a context made with
   * SELF_ANSWER_CHECK=`check`. Returns each link's group id once all have answered, and how many
   * signals are remembered.
   */
  async function groupsUnderCheck(check: "browser" | "off", answers: { rbCookie: string; ip: string }[]) {
    const other = await createTestContext({ env: { SELF_ANSWER_CHECK: check } });
    try {
      const first = await makeLink(other.ctx);
      const links: TestLink[] = [];
      for (const signals of answers) {
        const link = links.length === 0 ? first : await makeLink(other.ctx, { requesterId: first.requesterId });
        const resumeToken = await consent(other.ctx, link.token);
        await submitQuick(other.ctx, link.token, { resumeToken, ...signals }, QUICK);
        links.push(link);
      }
      const rows = await other.ctx.db
        .select({ requestId: responses.requestId, groupId: responses.responderGroupId })
        .from(responses)
        .where(and(eq(responses.userId, first.requesterId), eq(responses.isShadow, false)));
      const groups = links.map((link) => rows.find((row) => row.requestId === link.requestId)?.groupId ?? null);
      return { groups, signalRows: (await other.ctx.db.select().from(groupingSignals)).length };
    } finally {
      await other.close();
    }
  }

  it("uses only the browser cookie with SELF_ANSWER_CHECK=browser", async () => {
    const ip = "198.51.100.88";
    const browser = rb();
    // Same network, new browser: a separate responder. Same browser: still one responder.
    const { groups, signalRows } = await groupsUnderCheck("browser", [{ rbCookie: browser, ip }, { rbCookie: rb(), ip }, { rbCookie: browser, ip }]);
    expect(groups[1]).toBeNull();
    expect(groups[2]).toMatch(UUID);
    expect(groups[0]).toBe(groups[2]);
    expect(signalRows).toBe(3);
  });

  it("groups nothing and remembers nothing with SELF_ANSWER_CHECK=off: every answer is a different person", async () => {
    const same = { rbCookie: rb(), ip: "198.51.100.89" };
    const { groups, signalRows } = await groupsUnderCheck("off", [same, same, same]);
    expect(groups).toEqual([null, null, null]);
    expect(signalRows).toBe(0);
  });

  it("counts an IPv6 /64 as one network, an IPv4-mapped address as its IPv4 one, and a malformed address as none", async () => {
    const first = await makeLink(t.ctx);
    const answerFrom = (ip: string) => answerNewLink(first.requesterId, { rbCookie: rb(), ip });

    await answer(first, { rbCookie: rb(), ip: "2001:db8:1:2::1" });
    expect(await groupOf(await answerFrom("2001:db8:1:2:ffff:ee:dd:9"))).toBe(await groupOf(first));
    expect(await groupOf(first)).toMatch(UUID);
    expect(await groupOf(await answerFrom("2001:db8:1:3::1"))).toBeNull();

    const ipv4 = await answerFrom("198.51.100.7");
    expect(await groupOf(await answerFrom("::ffff:198.51.100.7"))).toBe(await groupOf(ipv4));
    expect(await groupOf(ipv4)).toMatch(UUID);

    const malformed = await answerFrom("999.1.1.1");
    expect(await groupOf(await answerFrom("999.1.1.1"))).toBeNull();
    expect(await groupOf(malformed)).toBeNull();
  });

  describe("the 24 hours run from the latest answer", () => {
    /** Answers a first link now, then a new link after each gap, all with the signals `signalsFor` gives. */
    async function chain(gapsMs: number[], signalsFor: () => { rbCookie?: string; ip?: string }): Promise<TestLink[]> {
      const first = await makeLink(t.ctx);
      await answer(first, signalsFor());
      const links = [first];
      for (const gap of gapsMs) {
        t.clock.advance(gap);
        links.push(await answerNewLink(first.requesterId, signalsFor()));
      }
      return links;
    }

    it("keeps one browser's answers at 0 h, 13 h, 26 h and 39 h together as one responder", async () => {
      const browser = rb();
      const links = await chain([13 * HOUR_MS, 13 * HOUR_MS, 13 * HOUR_MS], () => ({ rbCookie: browser }));

      const groups = await Promise.all(links.map((link) => groupOf(link)));
      expect(groups[0]).toMatch(UUID);
      expect(new Set(groups)).toEqual(new Set([groups[0]]));
      expect(await responderCount(links[0]!.requesterId)).toBe(1);
    });

    it("does the same through the network key, from a new browser each time", async () => {
      const links = await chain([13 * HOUR_MS, 13 * HOUR_MS, 13 * HOUR_MS], () => ({ rbCookie: rb(), ip: "198.51.100.40" }));

      const groups = await Promise.all(links.map((link) => groupOf(link)));
      expect(groups[0]).toMatch(UUID);
      expect(new Set(groups)).toEqual(new Set([groups[0]]));
      expect(await responderCount(links[0]!.requesterId)).toBe(1);
    });

    it("starts a new responder after a gap of over 24 hours since the latest answer", async () => {
      const browser = rb();
      const [first, second, third, fourth] = await chain([13 * HOUR_MS, 24 * HOUR_MS + MINUTE_MS, HOUR_MS], () => ({ rbCookie: browser }));

      expect(await groupOf(second!)).toBe(await groupOf(first!));
      expect(await groupOf(third!)).toMatch(UUID);
      expect(await groupOf(third!)).not.toBe(await groupOf(second!));
      expect(await groupOf(fourth!)).toBe(await groupOf(third!));
      expect(await responderCount(first!.requesterId)).toBe(2);
    });

    it("keeps the window from the latest answer even when the earliest one's has closed", async () => {
      const browser = rb();
      const [first, second] = await chain([20 * HOUR_MS], () => ({ rbCookie: browser }));
      // 25 hours after the first answer and 5 after the second: only the second's window is open.
      t.clock.advance(5 * HOUR_MS);
      const third = await answerNewLink(first!.requesterId, { rbCookie: browser });
      expect(await groupOf(third)).toMatch(UUID);
      expect(new Set([await groupOf(first!), await groupOf(second!), await groupOf(third)]).size).toBe(1);
    });
  });

  /**
   * A verifier's finding on the in-memory version: it remembered only each signal's latest answer,
   * so deleting that answer cut the link back to the earlier ones and the next answer counted as a
   * new responder. Each answer now keeps its own rows (spec: "a browser or network that answered
   * another of this requester's links in the last 24 hours counts as the same responder").
   */
  describe("an answer deleted in between ('This wasn't me', under 18) doesn't break the chain", () => {
    it("one browser and network: A at 0 h, B at 1 h, 'This wasn't me' on B, C at 2 h: C is the same responder as A", async () => {
      const signals = { rbCookie: rb(), ip: "198.51.100.50" };
      const a = await makeLink(t.ctx);
      const b = await makeLink(t.ctx, { requesterId: a.requesterId });
      const c = await makeLink(t.ctx, { requesterId: a.requesterId });

      await answerKeepingDevice(a, signals);
      t.clock.advance(HOUR_MS);
      const bDevice = await answerKeepingDevice(b, signals);
      expect((await pooledResponse(a))?.groupId).toMatch(UUID);
      t.clock.advance(MINUTE_MS);
      await closeLink(t.ctx, b.token, { resumeToken: bDevice, ...signals }, "wrong_person");
      expect(await pooledResponse(b)).toBeNull();
      t.clock.advance(HOUR_MS);
      await answerKeepingDevice(c, signals);

      expect((await pooledResponse(c))?.groupId).toBe((await pooledResponse(a))?.groupId);
      expect(await responderCount(a.requesterId)).toBe(1);
    });

    it("repeated: A, B, burn B, C, D, burn D, E within 5 hours from one browser and network stay one responder", async () => {
      const signals = { rbCookie: rb(), ip: "198.51.100.51" };
      const first = await makeLink(t.ctx);
      const [b, c, d, e] = [
        await makeLink(t.ctx, { requesterId: first.requesterId }),
        await makeLink(t.ctx, { requesterId: first.requesterId }),
        await makeLink(t.ctx, { requesterId: first.requesterId }),
        await makeLink(t.ctx, { requesterId: first.requesterId }),
      ];
      await answerKeepingDevice(first, signals);
      for (const [burn, keep] of [
        [b, c],
        [d, e],
      ] as const) {
        t.clock.advance(HOUR_MS);
        const device = await answerKeepingDevice(burn!, signals);
        await closeLink(t.ctx, burn!.token, { resumeToken: device, ...signals }, "wrong_person");
        t.clock.advance(HOUR_MS);
        await answerKeepingDevice(keep!, signals);
      }
      expect(await responderCount(first.requesterId)).toBe(1);
      expect(new Set(await Promise.all([first, c!, e!].map(async (link) => (await pooledResponse(link))?.groupId))).size).toBe(1);
    });

    it("the same when the answer in between is deleted because its device said it is under 18", async () => {
      const signals = { rbCookie: rb(), ip: "198.51.100.52" };
      const a = await makeLink(t.ctx);
      const b = await makeLink(t.ctx, { requesterId: a.requesterId });
      const c = await makeLink(t.ctx, { requesterId: a.requesterId });
      await answerKeepingDevice(a, signals);
      t.clock.advance(HOUR_MS);
      const bDevice = await answerKeepingDevice(b, signals);
      await giveConsent(t.ctx, b.token, CONSENT_UNDER_18, { resumeToken: bDevice, ...signals });
      expect(await pooledResponse(b)).toBeNull();
      t.clock.advance(HOUR_MS);
      await answerKeepingDevice(c, signals);
      expect(await responderCount(a.requesterId)).toBe(1);
    });
  });

  describe("what it keeps, and for how long", () => {
    it("is deleted by the job tick once its 24 hours are up, and not before", async () => {
      const first = await makeLink(t.ctx);
      await answer(first, { rbCookie: rb(), ip: "203.0.113.30" });
      t.clock.advance(GROUPING_WINDOW_MS - 1);
      await runCronTick(t.ctx, { handlers: {} });
      expect(await t.ctx.db.select().from(groupingSignals)).toHaveLength(2);

      t.clock.advance(1);
      await runCronTick(t.ctx, { handlers: {} });
      expect(await t.ctx.db.select().from(groupingSignals)).toHaveLength(0);
      // The group id stays on the responses; only the keyed hashes go.
      expect(await pooledResponse(first)).not.toBeNull();
    });

    it("goes with the account", async () => {
      const first = await makeLink(t.ctx);
      const other = await makeLink(t.ctx);
      const browser = rb();
      await answer(first, { rbCookie: browser });
      await answerNewLink(first.requesterId, { rbCookie: browser });
      await answer(other, { rbCookie: browser });

      expect(await deleteAccount(t.ctx, first.requesterId)).toEqual({ deleted: true });
      const left = await t.ctx.db.select().from(groupingSignals);
      expect(left.map((row) => row.userId)).toEqual([other.requesterId]);
    });

    it("goes with its response", async () => {
      const first = await makeLink(t.ctx);
      const device = await answerKeepingDevice(first, { rbCookie: rb(), ip: "203.0.113.31" });
      expect(await t.ctx.db.select().from(groupingSignals)).toHaveLength(2);
      await closeLink(t.ctx, first.token, { resumeToken: device }, "wrong_person");
      expect(await t.ctx.db.select().from(groupingSignals)).toHaveLength(0);
    });
  });

  describe("released responses stay as they were", () => {
    it("never gives a released response a group: a match on one without a group counts as a miss", async () => {
      const first = await makeLink(t.ctx);
      const browser = rb();
      await answer(first, { rbCookie: browser });
      const [released] = await release(first.requesterId, [first]);
      const before = await storedRows([released!]);

      const second = await answerNewLink(first.requesterId, { rbCookie: browser });
      expect(await groupOf(second)).toBeNull();
      expect(await storedRows([released!])).toEqual(before);
      expect(before[0]).toMatchObject({ groupId: null, reportId: expect.any(String) });

      // The miss remembered the new answer, so the browser's next answer groups with it.
      const third = await answerNewLink(first.requesterId, { rbCookie: browser });
      expect(await groupOf(third)).toMatch(UUID);
      expect(await groupOf(third)).toBe(await groupOf(second));
      expect(await storedRows([released!])).toEqual(before);
    });

    it("lets a new answer join a released response's group, leaving the released rows untouched", async () => {
      const first = await makeLink(t.ctx);
      const browser = rb();
      await answer(first, { rbCookie: browser });
      const second = await answerNewLink(first.requesterId, { rbCookie: browser });
      const group = await groupOf(second);
      const released = await release(first.requesterId, [first, second]);
      const before = await storedRows(released);

      const third = await answerNewLink(first.requesterId, { rbCookie: browser });
      expect(group).toMatch(UUID);
      expect(await groupOf(third)).toBe(group);
      expect(await storedRows(released)).toEqual(before);
    });

    it("keeps the id of the group holding a released response when groups merge", async () => {
      const a = await makeLink(t.ctx);
      const [browserX, browserY] = [rb(), rb()];
      await answer(a, { rbCookie: browserX, ip: "192.0.2.1" });
      const b = await answerNewLink(a.requesterId, { rbCookie: browserX, ip: "192.0.2.2" });
      const c = await answerNewLink(a.requesterId, { rbCookie: browserY, ip: "192.0.2.3" });
      const d = await answerNewLink(a.requesterId, { rbCookie: browserY, ip: "192.0.2.4" });
      const releasedGroup = await groupOf(c);
      const released = await release(a.requesterId, [c]);
      const before = await storedRows(released);
      expect(await groupOf(a)).not.toBe(releasedGroup);

      // Browser X's group (a, b) and d's network meet in one answer.
      const e = await answerNewLink(a.requesterId, { rbCookie: browserX, ip: "192.0.2.4" });
      for (const link of [a, b, d, e]) expect(await groupOf(link)).toBe(releasedGroup);
      expect(await storedRows(released)).toEqual(before);
    });

    it("never moves a released response, even when two groups holding one meet", async () => {
      const a = await makeLink(t.ctx);
      const [browserX, browserY] = [rb(), rb()];
      await answer(a, { rbCookie: browserX, ip: "192.0.2.1" });
      const b = await answerNewLink(a.requesterId, { rbCookie: browserX, ip: "192.0.2.2" });
      const c = await answerNewLink(a.requesterId, { rbCookie: browserY, ip: "192.0.2.3" });
      const d = await answerNewLink(a.requesterId, { rbCookie: browserY, ip: "192.0.2.4" });
      const released = await release(a.requesterId, [a, c]);
      const before = await storedRows(released);
      expect(before.map((row) => row?.groupId)).toEqual([await groupOf(b), await groupOf(d)]);

      const e = await answerNewLink(a.requesterId, { rbCookie: browserX, ip: "192.0.2.4" });
      expect(await storedRows(released)).toEqual(before);
      const merged = await groupOf(e);
      expect([await groupOf(b), await groupOf(d)]).toEqual([merged, merged]);
      expect(before.map((row) => row?.groupId)).toContain(merged);
    });
  });
});
