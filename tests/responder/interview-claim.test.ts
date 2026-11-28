import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { MINUTE_MS } from "@/server/clock";
import { requesterEvents, responses } from "@/server/db/schema";
import { claimForDevice, prepareInterviewStart, prepareInterviewTurn } from "@/server/responder/claim";
import { requireResponderSession } from "@/server/responder/session";
import { submitQuick } from "@/server/responder/quick";
import { createTestContext, type TestContext } from "../helpers/context";
import { consent, errorOf, insertInterview, makeLink, QUICK, resetTestState } from "./support";

// The auth module is built in parallel; nothing here signs in, so its session lookup is stubbed out.
vi.mock("@/server/auth/sessions", () => ({ SESSION_COOKIE: "sid", getUserForSession: async () => null }));

describe("claiming a device's response for the interview", () => {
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

  describe("prepareInterviewStart", () => {
    it("gives the first device the pooled response and the participants with its response id", async () => {
      const link = await makeLink(t.ctx, { dateOfDate: "2026-11-21", context: "ended_after_dates" });
      const resumeToken = await consent(t.ctx, link.token);
      const started = await prepareInterviewStart(t.ctx, link.token, { resumeToken });

      expect(started.isShadow).toBe(false);
      expect(started.participants).toEqual({
        requestId: link.requestId,
        userId: link.requesterId,
        firstName: "Alex",
        pronoun: "they",
        dateOfDate: "2026-11-21",
        context: "ended_after_dates",
        responseId: started.responseId,
      });
      const [row] = await t.ctx.db.select().from(responses).where(eq(responses.id, started.responseId));
      expect(row).toMatchObject({ isShadow: false, requestId: link.requestId });
    });

    it("gives a later device a shadow response, and the device that did the quick option its own response", async () => {
      const link = await makeLink(t.ctx);
      const first = await consent(t.ctx, link.token);
      await submitQuick(t.ctx, link.token, { resumeToken: first }, QUICK);
      const second = await consent(t.ctx, link.token);

      const afterQuick = await prepareInterviewStart(t.ctx, link.token, { resumeToken: first });
      const later = await prepareInterviewStart(t.ctx, link.token, { resumeToken: second });
      expect(afterQuick.isShadow).toBe(false);
      expect(later.isShadow).toBe(true);
      expect(later.responseId).not.toBe(afterQuick.responseId);
    });

    it("refuses a second start from the same device", async () => {
      const link = await makeLink(t.ctx);
      const resumeToken = await consent(t.ctx, link.token);
      const { responseId } = await prepareInterviewStart(t.ctx, link.token, { resumeToken });
      await insertInterview(t.ctx, link, responseId);
      expect(await errorOf(prepareInterviewStart(t.ctx, link.token, { resumeToken }))).toMatchObject({ code: "conflict" });
    });

    it("needs the 18+ step on this device and a live link", async () => {
      const link = await makeLink(t.ctx);
      expect(await errorOf(prepareInterviewStart(t.ctx, link.token, {}))).toMatchObject({ code: "unauthorized" });
      const resumeToken = await consent(t.ctx, link.token);
      t.clock.set(link.expiresAt);
      expect(await errorOf(prepareInterviewStart(t.ctx, link.token, { resumeToken }))).toMatchObject({ code: "gone" });
      expect(await t.ctx.db.select().from(responses)).toHaveLength(0);
    });

    it("runs the fast-answer check when it creates the pooled response", async () => {
      const link = await makeLink(t.ctx);
      t.clock.advance(2 * MINUTE_MS);
      const resumeToken = await consent(t.ctx, link.token);
      await prepareInterviewStart(t.ctx, link.token, { resumeToken });
      const events = await t.ctx.db
        .select()
        .from(requesterEvents)
        .where(and(eq(requesterEvents.userId, link.requesterId), eq(requesterEvents.kind, "fast_answer")));
      expect(events).toHaveLength(1);
    });
  });

  describe("prepareInterviewTurn", () => {
    it("never claims a response for a device that hasn't started the chat", async () => {
      const link = await makeLink(t.ctx);
      const resumeToken = await consent(t.ctx, link.token);
      expect(await errorOf(prepareInterviewTurn(t.ctx, link.token, { resumeToken }))).toEqual({
        code: "conflict",
        message: "Start the chat first.",
      });
      expect(await t.ctx.db.select().from(responses)).toHaveLength(0);

      // A device that only did the quick option hasn't started the chat either.
      await submitQuick(t.ctx, link.token, { resumeToken }, QUICK);
      expect(await errorOf(prepareInterviewTurn(t.ctx, link.token, { resumeToken }))).toMatchObject({ code: "conflict" });
    });

    it("returns this device's own response once its chat exists", async () => {
      const link = await makeLink(t.ctx);
      const first = await consent(t.ctx, link.token);
      const second = await consent(t.ctx, link.token);
      await submitQuick(t.ctx, link.token, { resumeToken: first }, QUICK);
      const started = await prepareInterviewStart(t.ctx, link.token, { resumeToken: second });
      await insertInterview(t.ctx, link, started.responseId);

      const turn = await prepareInterviewTurn(t.ctx, link.token, { resumeToken: second });
      expect(turn).toEqual(started);
      expect(turn.isShadow).toBe(true);
    });
  });

  describe("claimForDevice", () => {
    it("claims the pooled response once and says whether this device's is a shadow", async () => {
      const link = await makeLink(t.ctx);
      const a = await requireResponderSession(t.ctx, link.token, { resumeToken: await consent(t.ctx, link.token) });
      const b = await requireResponderSession(t.ctx, link.token, { resumeToken: await consent(t.ctx, link.token) });

      const first = await claimForDevice(t.ctx, a.link, a.session);
      const again = await claimForDevice(t.ctx, a.link, a.session);
      const other = await claimForDevice(t.ctx, b.link, b.session);
      expect(first.isShadow).toBe(false);
      expect(again.response.id).toBe(first.response.id);
      expect(other.isShadow).toBe(true);
    });

    it("refuses a session that belongs to another link", async () => {
      const link = await makeLink(t.ctx);
      const other = await makeLink(t.ctx);
      const mine = await requireResponderSession(t.ctx, link.token, { resumeToken: await consent(t.ctx, link.token) });
      const theirs = await requireResponderSession(t.ctx, other.token, { resumeToken: await consent(t.ctx, other.token) });
      await expect(claimForDevice(t.ctx, mine.link, theirs.session)).rejects.toThrow("Responder session belongs to another link");
      expect(await t.ctx.db.select().from(responses)).toHaveLength(0);
    });
  });
});
