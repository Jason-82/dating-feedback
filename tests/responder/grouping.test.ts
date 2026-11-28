import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { HOUR_MS, MINUTE_MS } from "@/server/clock";
import { randomToken } from "@/server/crypto/tokens";
import { reports, responses } from "@/server/db/schema";
import { closeLink } from "@/server/responder/close";
import { prepareInterviewStart } from "@/server/responder/claim";
import { GROUPING_MAX_ENTRIES, groupResponse, resetGrouping } from "@/server/responder/grouping";
import { submitQuick } from "@/server/responder/quick";
import { createTestContext, type TestContext } from "../helpers/context";
import { consent, databaseText, makeLink, QUICK, resetTestState, type TestLink } from "./support";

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

  /** A fresh device answers the link (quick option) with these signals; returns its response's group id. */
  async function answer(link: TestLink, signals: { rbCookie?: string; ip?: string }): Promise<string | null> {
    const resumeToken = await consent(t.ctx, link.token);
    await submitQuick(t.ctx, link.token, { resumeToken, ...signals }, QUICK);
    return groupOf(link);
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

  it("stores only the random group id: never the cookie, the address or a key", async () => {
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
  });

  it("ignores a malformed browser cookie", async () => {
    const first = await makeLink(t.ctx);
    const second = await makeLink(t.ctx, { requesterId: first.requesterId });
    await answer(first, { rbCookie: "short" });
    expect(await answer(second, { rbCookie: "short" })).toBeNull();
  });

  it("forgets everything on reset, as a restart would", async () => {
    const first = await makeLink(t.ctx);
    const browser = rb();
    await answer(first, { rbCookie: browser });
    resetGrouping();
    const second = await makeLink(t.ctx, { requesterId: first.requesterId });
    expect(await answer(second, { rbCookie: browser })).toBeNull();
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

    it("still drops the oldest entry first when memory is full, and an answer makes its signals the newest", async () => {
      const first = await makeLink(t.ctx);
      const [browserA, browserB] = [rb(), rb()];
      await answer(first, { rbCookie: browserA });
      await answerNewLink(first.requesterId, { rbCookie: browserB });
      // Fill the memory to the cap with other browsers' answers. None of them matches, so none
      // touches the database, and their response ids don't need to exist.
      for (let entries = 2; entries < GROUPING_MAX_ENTRIES; entries += 1) {
        await groupResponse(t.ctx, { requesterId: first.requesterId, responseId: randomUUID(), rbCookie: rb() });
      }

      // Browser A answers again: its entry is refreshed, which leaves B's as the oldest.
      const again = await answerNewLink(first.requesterId, { rbCookie: browserA });
      expect(await groupOf(again)).toBe(await groupOf(first));
      // One more signal is one too many: B's entry goes, A's stays.
      await groupResponse(t.ctx, { requesterId: first.requesterId, responseId: randomUUID(), rbCookie: rb() });

      expect(await groupOf(await answerNewLink(first.requesterId, { rbCookie: browserB }))).toBeNull();
      expect(await groupOf(await answerNewLink(first.requesterId, { rbCookie: browserA }))).toBe(await groupOf(first));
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
