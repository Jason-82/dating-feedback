import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { completeOnboarding, updateProfile } from "@/server/account/profile";
import { createDate, createFeedbackLink, deleteDate, updateDate } from "@/server/dates/service";
import { getStats } from "@/server/dates/stats";
import { interviews, moderationFlags, requesterEvents, responses, users } from "@/server/db/schema";
import { startInterview, submitAnswer } from "@/server/interview/service";
import { evaluatePacePattern, recordStop, recordWrongPerson } from "@/server/moderation/rules";
import { closeLink } from "@/server/responder/close";
import { prepareInterviewStart } from "@/server/responder/claim";
import { submitQuick } from "@/server/responder/quick";
import { excludeResponse } from "@/server/responses/lifecycle";
import { QUICK_WHEN_OPTIONS } from "@/lib/domain";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeDate, makeRequest, makeResponse, makeUser } from "../helpers/fixtures";
import { consent, makeLink, resetTestState } from "../responder/support";

/**
 * Cross-module behaviors added when the revision 2 review decisions were integrated
 * (docs/spec.md: Edge cases, Safety handling, Outcome rules, Responder: quick option).
 */
describe("revision 2 review decisions, across modules", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext({ now: "2026-11-10T15:00:00.000Z" });
  });
  beforeEach(async () => {
    await resetTestState(t);
    t.clock.set("2026-11-10T15:00:00.000Z");
  });
  afterAll(async () => {
    await t.close();
  });

  async function flagsOf(userId: string) {
    return (await t.ctx.db.select().from(moderationFlags).where(eq(moderationFlags.userId, userId))).map((f) => f.reason);
  }

  async function linksCreated(userId: string, n: number) {
    for (let i = 0; i < n; i += 1) {
      await t.ctx.db.insert(requesterEvents).values({ id: crypto.randomUUID(), userId, kind: "link_created", createdAt: t.clock.now() });
    }
  }

  describe("review rule: Stops and wrong-person marks, at least a third of links", () => {
    it("flags 3 closes (stops and wrong person together) when they are a third or more of links made", async () => {
      const user = await makeUser(t.ctx);
      await linksCreated(user.id, 9);
      await recordStop(t.ctx, user.id);
      await recordWrongPerson(t.ctx, user.id);
      expect(await flagsOf(user.id)).toEqual([]);
      await recordStop(t.ctx, user.id);
      expect(await flagsOf(user.id)).toEqual(["stops"]);
    });

    it("doesn't flag 3 closes when they are under a third of the links made", async () => {
      const user = await makeUser(t.ctx);
      await linksCreated(user.id, 10);
      for (let i = 0; i < 3; i += 1) await recordStop(t.ctx, user.id);
      expect(await flagsOf(user.id)).toEqual([]);
    });

    it("counts a wrong-person close through the responder service, and it survives deleting the date", async () => {
      const link = await makeLink(t.ctx);
      await closeLink(t.ctx, link.token, {}, "wrong_person");
      const events = await t.ctx.db
        .select()
        .from(requesterEvents)
        .where(and(eq(requesterEvents.userId, link.requesterId), eq(requesterEvents.kind, "link_wrong_person")));
      expect(events).toHaveLength(1);
      const [owner] = await t.ctx.db.select().from(users).where(eq(users.id, link.requesterId));
      await deleteDate(t.ctx, owner!, link.dateId);
      expect(
        await t.ctx.db.select().from(requesterEvents).where(eq(requesterEvents.kind, "link_wrong_person")),
      ).toHaveLength(1);
    });
  });

  describe("pace pattern", () => {
    it("flags 'Moved too fast physically' from 2 distinct responders within 90 days, counting a group once", async () => {
      const user = await makeUser(t.ctx);
      const tooFast = [{ code: "pace.too_fast", polarity: "negative" as const }];
      const a = await makeRequest(t.ctx, await makeDate(t.ctx, user.id));
      const b = await makeRequest(t.ctx, await makeDate(t.ctx, user.id));
      const ra = await makeResponse(t.ctx, a, { items: tooFast });
      const rb = await makeResponse(t.ctx, b, { items: tooFast });
      // The same browser answered both links: one responder.
      const group = crypto.randomUUID();
      await t.ctx.db.update(responses).set({ responderGroupId: group }).where(eq(responses.id, ra.id));
      await t.ctx.db.update(responses).set({ responderGroupId: group }).where(eq(responses.id, rb.id));
      await evaluatePacePattern(t.ctx, user.id);
      expect(await flagsOf(user.id)).toEqual([]);

      const c = await makeRequest(t.ctx, await makeDate(t.ctx, user.id));
      await makeResponse(t.ctx, c, { items: tooFast });
      await evaluatePacePattern(t.ctx, user.id);
      expect(await flagsOf(user.id)).toEqual(["pace_pattern"]);
    });

    it("is checked when the quick option stores a pooled 'too fast' tap", async () => {
      const first = await makeLink(t.ctx);
      const second = await makeLink(t.ctx, { requesterId: first.requesterId });
      for (const link of [first, second]) {
        const device = await consent(t.ctx, link.token);
        await submitQuick(t.ctx, link.token, { resumeToken: device }, { worked: [], didntWork: ["pace.too_fast"], when: null });
      }
      expect(await flagsOf(first.requesterId)).toEqual(["pace_pattern"]);
    });

    it("ignores the taps an excluded response keeps for its own chat", async () => {
      const first = await makeLink(t.ctx);
      const second = await makeLink(t.ctx, { requesterId: first.requesterId });
      const device = await consent(t.ctx, first.token);
      await submitQuick(t.ctx, first.token, { resumeToken: device }, { worked: [], didntWork: ["pace.too_fast"], when: null });
      const [kept] = await t.ctx.db.select().from(responses).where(eq(responses.requestId, first.requestId));
      // Excluded, but its device's taps stay until its chat is over.
      await excludeResponse(t.ctx, kept!.id, "self_harm");
      const other = await consent(t.ctx, second.token);
      await submitQuick(t.ctx, second.token, { resumeToken: other }, { worked: [], didntWork: ["pace.too_fast"], when: null });
      expect(await flagsOf(first.requesterId)).toEqual([]);
    });

    it("ignores a second device's taps (shadow responses)", async () => {
      const link = await makeLink(t.ctx);
      const pooled = await consent(t.ctx, link.token);
      await submitQuick(t.ctx, link.token, { resumeToken: pooled }, { worked: ["positive.fun"], didntWork: [], when: null });
      const shadow = await consent(t.ctx, link.token);
      await submitQuick(t.ctx, link.token, { resumeToken: shadow }, { worked: [], didntWork: ["pace.too_fast"], when: null });
      const other = await makeLink(t.ctx, { requesterId: link.requesterId });
      const device = await consent(t.ctx, other.token);
      await submitQuick(t.ctx, other.token, { resumeToken: device }, { worked: [], didntWork: ["pace.too_fast"], when: null });
      expect(await flagsOf(link.requesterId)).toEqual([]);
    });
  });

  describe("under-18 signal from the interview", () => {
    it("ends the chat and sends the requester to review", async () => {
      const link = await makeLink(t.ctx);
      const device = await consent(t.ctx, link.token);
      const { participants } = await prepareInterviewStart(t.ctx, link.token, { resumeToken: device });
      await startInterview(t.ctx, participants);
      const result = await submitAnswer(t.ctx, participants, "I'm 16 so my mom doesn't know");
      expect(result).toMatchObject({ ended: true, endKind: "minor" });
      expect(await flagsOf(link.requesterId)).toEqual(["minor_signal"]);
    });
  });

  describe("Stop ends an open chat, which still goes to extraction", () => {
    it("closes the link, ends the interview as closed and queues extraction", async () => {
      t.llm.setHandler("interview_turn", () =>
        JSON.stringify({ message: "What made that good?", topic: 1, is_probe: true, end: false, safety_flag: false, self_harm_flag: false, minor_flag: false }),
      );
      const link = await makeLink(t.ctx);
      const device = await consent(t.ctx, link.token);
      const { participants } = await prepareInterviewStart(t.ctx, link.token, { resumeToken: device });
      await startInterview(t.ctx, participants);
      await submitAnswer(t.ctx, participants, "We laughed a lot at dinner");
      await closeLink(t.ctx, link.token, { resumeToken: device }, "stop");
      const [chat] = await t.ctx.db.select().from(interviews).where(eq(interviews.requestId, link.requestId));
      expect(chat).toMatchObject({ endReason: "closed", extractionStatus: "queued" });
      expect(chat!.endedAt).not.toBeNull();
    });
  });

  describe("'They ended it' and 'I ended it'", () => {
    it("allows either ending only after a yes, offers a link only when they ended it, and counts both as a yes", async () => {
      const user = await makeUser(t.ctx, { onboarded: true });
      const owner = { id: user.id, timeZone: "UTC" };
      const theirs = await createDate(t.ctx, owner, { label: "Sam", dateOfDate: "2026-11-01", metVia: "app" });
      await expect(updateDate(t.ctx, owner, theirs.id, { outcome: "i_ended" })).rejects.toMatchObject({ code: "conflict" });
      await updateDate(t.ctx, owner, theirs.id, { outcome: "yes" });
      const mine = await updateDate(t.ctx, owner, theirs.id, { outcome: "i_ended" });
      expect(mine.linkOffer.available).toBe(false);
      await expect(createFeedbackLink(t.ctx, owner, theirs.id, { templateId: "after_ended" })).rejects.toMatchObject({
        code: "not_allowed_yet",
      });
      const switched = await updateDate(t.ctx, owner, theirs.id, { outcome: "ended" });
      expect(switched.linkOffer).toMatchObject({ available: true, suggestedTemplateId: "after_ended" });

      const other = await createDate(t.ctx, owner, { label: "Kim", dateOfDate: "2026-11-02", metVia: "app", outcome: "yes" });
      await updateDate(t.ctx, owner, other.id, { outcome: "i_ended" });
      const stats = await getStats(t.ctx, owner);
      expect(stats.yesRate.overall).toMatchObject({ yes: 2, asked: 2 });
    });

    it("refuses an ending at creation", async () => {
      const user = await makeUser(t.ctx, { onboarded: true });
      await expect(
        createDate(t.ctx, { id: user.id, timeZone: "UTC" }, { label: "Sam", dateOfDate: "2026-11-01", metVia: "app", outcome: "i_ended" }),
      ).rejects.toMatchObject({ code: "bad_request" });
    });
  });

  describe("quick option 'It didn't, it was timing or me'", () => {
    it("is offered and maps to unspecified", async () => {
      expect(QUICK_WHEN_OPTIONS.find((o) => o.value === "it_didnt")).toMatchObject({ stage: "unspecified" });
      const link = await makeLink(t.ctx);
      const device = await consent(t.ctx, link.token);
      await submitQuick(t.ctx, link.token, { resumeToken: device }, { worked: [], didntWork: ["other.external"], when: "it_didnt" });
      const [response] = await t.ctx.db.select().from(responses).where(eq(responses.requestId, link.requestId));
      expect(response!.quickStage).toBe("unspecified");
    });
  });

  describe("the requester's time zone", () => {
    it("is saved at onboarding and on update, with unknown zones falling back to UTC", async () => {
      const user = await makeUser(t.ctx, { onboarded: false });
      await completeOnboarding(t.ctx, user.id, { ageConfirmed: true, firstName: "Alex", pronoun: "they", timeZone: "America/Chicago" });
      expect((await t.ctx.db.select().from(users).where(eq(users.id, user.id)))[0]!.timeZone).toBe("America/Chicago");
      await updateProfile(t.ctx, user.id, { timeZone: "Not/AZone" });
      expect((await t.ctx.db.select().from(users).where(eq(users.id, user.id)))[0]!.timeZone).toBe("UTC");
    });
  });
});
