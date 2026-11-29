import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { DAY_MS } from "@/server/clock";
import {
  interviews,
  moderationFlags,
  requesterEvents,
  responderSessions,
  responses,
  safetyReports,
  themeItems,
} from "@/server/db/schema";
import { closeLink } from "@/server/responder/close";
import { prepareInterviewStart } from "@/server/responder/claim";
import { fileSafetyReport } from "@/server/responder/safety-form";
import { submitQuick } from "@/server/responder/quick";
import { getResponderState } from "@/server/responder/state";
import { hashToken } from "@/server/crypto/tokens";
import { createTestContext, type TestContext } from "../helpers/context";
import {
  consent,
  errorOf,
  insertInterview,
  linkStatus,
  makeLink,
  QUICK,
  resetTestState,
  sampleTranscript,
  type TestLink,
} from "./support";

// Nothing here signs in, so the owner check's session lookup is stubbed out.
vi.mock("@/server/auth/sessions", () => ({ SESSION_COOKIE: "sid", peekRequesterSession: async () => null }));

describe("closing a link", () => {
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

  /** Two devices on one link: the first owns the pooled response (quick + an ended chat), the second a shadow. */
  async function linkWithTwoDevices(): Promise<{ link: TestLink; pooledDevice: string; shadowDevice: string }> {
    const link = await makeLink(t.ctx);
    const pooledDevice = await consent(t.ctx, link.token);
    await submitQuick(t.ctx, link.token, { resumeToken: pooledDevice }, QUICK);
    const { responseId } = await prepareInterviewStart(t.ctx, link.token, { resumeToken: pooledDevice });
    await insertInterview(t.ctx, link, responseId, { ended: true, transcript: sampleTranscript(t.clock.now()) });
    const shadowDevice = await consent(t.ctx, link.token);
    await submitQuick(t.ctx, link.token, { resumeToken: shadowDevice }, QUICK);
    return { link, pooledDevice, shadowDevice };
  }

  async function sessionExists(resumeToken: string): Promise<boolean> {
    const rows = await t.ctx.db.select().from(responderSessions).where(eq(responderSessions.resumeTokenHash, hashToken(resumeToken)));
    return rows.length > 0;
  }

  describe("This wasn't me", () => {
    it("closes the link and deletes only a second device's data", async () => {
      const { link, pooledDevice, shadowDevice } = await linkWithTwoDevices();
      expect(await closeLink(t.ctx, link.token, { resumeToken: shadowDevice }, "wrong_person")).toEqual({ ok: true });

      expect(await linkStatus(t.ctx, link.requestId)).toEqual({ status: "wrong_person", closedAt: t.clock.now() });
      expect(await sessionExists(shadowDevice)).toBe(false);
      expect(await sessionExists(pooledDevice)).toBe(true);
      const remaining = await t.ctx.db.select().from(responses);
      expect(remaining.map((r) => r.isShadow)).toEqual([false]);
      expect(await t.ctx.db.select().from(themeItems)).toHaveLength(4);
      expect(await t.ctx.db.select().from(interviews)).toHaveLength(1);
    });

    it("deletes the pooled device's taps, chat and session, and leaves the other device's", async () => {
      const { link, pooledDevice, shadowDevice } = await linkWithTwoDevices();
      await closeLink(t.ctx, link.token, { resumeToken: pooledDevice }, "wrong_person");

      expect(await sessionExists(pooledDevice)).toBe(false);
      expect(await sessionExists(shadowDevice)).toBe(true);
      const remaining = await t.ctx.db.select().from(responses);
      expect(remaining.map((r) => r.isShadow)).toEqual([true]);
      // Only the other (shadow) device's own taps are left; the pooled device's are gone.
      const items = await t.ctx.db.select().from(themeItems);
      expect(items.every((item) => item.responseId === remaining[0]!.id)).toBe(true);
      expect(await t.ctx.db.select().from(interviews)).toHaveLength(0);
    });

    it("works before the 18+ step and deletes nothing when the device sent nothing", async () => {
      const { link } = await linkWithTwoDevices();
      await closeLink(t.ctx, link.token, {}, "wrong_person");
      expect((await linkStatus(t.ctx, link.requestId)).status).toBe("wrong_person");
      expect(await t.ctx.db.select().from(responses)).toHaveLength(2);
      expect(await t.ctx.db.select().from(responderSessions)).toHaveLength(2);
    });

    it("keeps safety reports sent through the link and records no stop", async () => {
      const link = await makeLink(t.ctx);
      const resumeToken = await consent(t.ctx, link.token);
      await fileSafetyReport(t.ctx, link.token, { resumeToken }, { category: "felt_unsafe" });
      await closeLink(t.ctx, link.token, { resumeToken }, "wrong_person");
      expect(await t.ctx.db.select().from(safetyReports)).toHaveLength(1);
      expect(await t.ctx.db.select().from(requesterEvents).where(eq(requesterEvents.kind, "link_stopped"))).toHaveLength(0);
    });
  });

  describe("Don't contact me about this", () => {
    it("closes the link and keeps everything already sent in the pool", async () => {
      const { link, pooledDevice } = await linkWithTwoDevices();
      const [pooledBefore] = await t.ctx.db.select().from(responses).where(eq(responses.isShadow, false));

      expect(await closeLink(t.ctx, link.token, { resumeToken: pooledDevice }, "stop")).toEqual({ ok: true });

      expect(await linkStatus(t.ctx, link.requestId)).toEqual({ status: "stopped", closedAt: t.clock.now() });
      const [pooledAfter] = await t.ctx.db.select().from(responses).where(eq(responses.isShadow, false));
      expect(pooledAfter).toEqual(pooledBefore);
      expect(await t.ctx.db.select().from(themeItems).where(eq(themeItems.responseId, pooledBefore!.id))).toHaveLength(4);
      expect(await t.ctx.db.select().from(interviews)).toHaveLength(1);
      expect(await getResponderState(t.ctx, link.token, { resumeToken: pooledDevice })).toEqual({ state: "closed" });
    });

    it("records the stop, and the third stop in 30 days puts the requester in the moderation queue", async () => {
      const first = await makeLink(t.ctx);
      const requesterId = first.requesterId;
      const links = [first, await makeLink(t.ctx, { requesterId }), await makeLink(t.ctx, { requesterId })];
      const flags = () =>
        t.ctx.db
          .select()
          .from(moderationFlags)
          .where(and(eq(moderationFlags.userId, requesterId), eq(moderationFlags.reason, "stops")));

      for (const [i, link] of links.entries()) {
        await closeLink(t.ctx, link.token, {}, "stop");
        const stops = await t.ctx.db
          .select()
          .from(requesterEvents)
          .where(and(eq(requesterEvents.userId, requesterId), eq(requesterEvents.kind, "link_stopped")));
        expect(stops).toHaveLength(i + 1);
        expect(await flags()).toHaveLength(i < 2 ? 0 : 1);
      }
    });

    it("doesn't count stops older than 30 days toward the rule", async () => {
      const old = await makeLink(t.ctx);
      const requesterId = old.requesterId;
      const older = await makeLink(t.ctx, { requesterId });
      await closeLink(t.ctx, old.token, {}, "stop");
      await closeLink(t.ctx, older.token, {}, "stop");
      t.clock.advance(31 * DAY_MS);
      const recent = await makeLink(t.ctx, { requesterId });
      await closeLink(t.ctx, recent.token, {}, "stop");
      expect(await t.ctx.db.select().from(moderationFlags).where(eq(moderationFlags.userId, requesterId))).toHaveLength(0);
    });
  });

  describe("links that aren't live", () => {
    it.each(["wrong_person", "stop"] as const)("refuses %s on an expired or closed link, and a second close", async (reason) => {
      const live = await makeLink(t.ctx);
      await closeLink(t.ctx, live.token, {}, reason);
      expect(await errorOf(closeLink(t.ctx, live.token, {}, reason))).toEqual({
        code: "gone",
        message: "This link is no longer active.",
        details: { state: "closed" },
      });

      const expiring = await makeLink(t.ctx);
      t.clock.set(expiring.expiresAt);
      expect(await errorOf(closeLink(t.ctx, expiring.token, {}, reason))).toEqual({
        code: "gone",
        message: "This link is no longer active.",
        details: { state: "expired" },
      });
      expect((await linkStatus(t.ctx, expiring.requestId)).status).toBe("live");
    });

    it("lets only one of two racing closes win", async () => {
      const link = await makeLink(t.ctx);
      const results = await Promise.all([
        errorOf(closeLink(t.ctx, link.token, {}, "stop")),
        errorOf(closeLink(t.ctx, link.token, {}, "wrong_person")),
      ]);
      expect(results.filter((r) => r === null)).toHaveLength(1);
      // The loser may have passed the live check before the winner closed it: it still says closed.
      expect(results.filter((r) => r !== null)).toEqual([{ code: "gone", message: "This link is no longer active.", details: { state: "closed" } }]);
    });

    it("says expired when the link expired between the live check and the close", async () => {
      const link = await makeLink(t.ctx);
      // The check reads the clock before the close does: move it past the expiry in between.
      let reads = 0;
      const clock = { now: () => (reads++ === 0 ? new Date(link.expiresAt.getTime() - 1) : link.expiresAt) };
      const racing = { ...t.ctx, clock };
      expect(await errorOf(closeLink(racing, link.token, {}, "stop"))).toEqual({
        code: "gone",
        message: "This link is no longer active.",
        details: { state: "expired" },
      });
      expect((await linkStatus(t.ctx, link.requestId)).status).toBe("live");
    });
  });

  it("logs the close with ids only", async () => {
    const link = await makeLink(t.ctx);
    const resumeToken = await consent(t.ctx, link.token);
    await closeLink(t.ctx, link.token, { resumeToken }, "stop");
    const entry = t.logger.entries.find((e) => e.event === "responder_link_closed");
    expect(entry?.fields).toEqual({ request_id: link.requestId, reason: "stop" });
    expect(JSON.stringify(t.logger.entries)).not.toContain(link.token);
    expect(JSON.stringify(t.logger.entries)).not.toContain(resumeToken);
  });
});
