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
});
