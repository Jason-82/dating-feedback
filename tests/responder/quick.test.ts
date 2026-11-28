import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { MINUTE_MS } from "@/server/clock";
import { moderationFlags, requesterEvents, responses, themeItems } from "@/server/db/schema";
import { prepareInterviewStart } from "@/server/responder/claim";
import { fileSafetyReport } from "@/server/responder/safety-form";
import { submitQuick } from "@/server/responder/quick";
import { getResponderState } from "@/server/responder/state";
import type { QuickBody } from "@/lib/contracts";
import { createTestContext, type TestContext } from "../helpers/context";
import { consent, errorOf, insertInterview, makeLink, QUICK, resetTestState, type TestLink } from "./support";

// The auth module is built in parallel; nothing here signs in, so its session lookup is stubbed out.
vi.mock("@/server/auth/sessions", () => ({ SESSION_COOKIE: "sid", getUserForSession: async () => null }));

describe("the quick option", () => {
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

  async function responseOf(link: TestLink, isShadow: boolean) {
    const [row] = await t.ctx.db
      .select()
      .from(responses)
      .where(and(eq(responses.requestId, link.requestId), eq(responses.isShadow, isShadow)));
    return row;
  }

  async function itemsOf(responseId: string) {
    return t.ctx.db.select().from(themeItems).where(eq(themeItems.responseId, responseId));
  }

  describe("on the link's pooled response", () => {
    it("stores each tap as a theme item and the when answer as the quick stage", async () => {
      const link = await makeLink(t.ctx);
      const resumeToken = await consent(t.ctx, link.token);
      expect(await submitQuick(t.ctx, link.token, { resumeToken }, QUICK)).toEqual({ ok: true });

      const response = (await responseOf(link, false))!;
      expect(response).toMatchObject({
        quickSubmittedAt: t.clock.now(),
        quickStage: "during",
        turningPointStage: "during",
        completedAt: t.clock.now(),
        hasContent: true,
        excludedReason: null,
      });
      const items = await itemsOf(response.id);
      expect(items.map(({ code, polarity, kind }) => ({ code, polarity, kind })).sort((a, b) => a.code.localeCompare(b.code))).toEqual([
        { code: "conversation.work_talk", polarity: "negative", kind: "fixable" },
        { code: "fit.life_stage", polarity: "negative", kind: "fit" },
        { code: "planning.venue", polarity: "positive", kind: "fixable" },
        { code: "positive.easy_to_talk_to", polarity: "positive", kind: "fixable" },
      ]);
      for (const item of items) {
        expect(item).toMatchObject({
          source: "quick",
          interviewId: null,
          stage: "unspecified",
          specificity: 1,
          confidence: 1,
          paraphraseEnc: null,
          paraphrasePurgeAfter: null,
        });
      }
    });

    it("maps no spark and own situation to their own kinds, counting toward the 3", async () => {
      const link = await makeLink(t.ctx);
      const resumeToken = await consent(t.ctx, link.token);
      await submitQuick(t.ctx, link.token, { resumeToken }, {
        worked: [],
        didntWork: ["other.no_spark", "other.external", "fit.age"],
        when: null,
      });
      const response = (await responseOf(link, false))!;
      expect(response.quickStage).toBeNull();
      const kinds = Object.fromEntries((await itemsOf(response.id)).map((item) => [item.code, item.kind]));
      expect(kinds).toEqual({ "other.no_spark": "no_spark", "other.external": "external", "fit.age": "fit" });
    });

    it.each([
      ["before", "before"],
      ["early_on", "first_impression"],
      ["later_in_date", "during"],
      ["goodbye", "goodbye"],
      ["texting_after", "after"],
      ["not_sure", "unspecified"],
    ])("maps when=%s to the %s stage", async (when, stage) => {
      const link = await makeLink(t.ctx);
      const resumeToken = await consent(t.ctx, link.token);
      await submitQuick(t.ctx, link.token, { resumeToken }, { worked: ["positive.fun"], didntWork: [], when });
      expect((await responseOf(link, false))!.quickStage).toBe(stage);
    });
  });

  describe("validation", () => {
    const refusedBodies: [string, QuickBody][] = [
      ["no pick at all", { worked: [], didntWork: [], when: "later_in_date" }],
      ["an unknown code", { worked: ["positive.made_up"], didntWork: [], when: null }],
      ["a code with no positive line in worked", { worked: ["conversation.phone"], didntWork: [], when: null }],
      ["a code with no negative line in didntWork", { worked: [], didntWork: ["positive.fun"], when: null }],
      ["no spark as something that worked", { worked: ["other.no_spark"], didntWork: [], when: null }],
      ["a duplicate in one list", { worked: ["positive.fun", "positive.fun"], didntWork: [], when: null }],
      ["the same code on both sides", { worked: ["conversation.listening"], didntWork: ["conversation.listening"], when: null }],
      ["four things that worked", { worked: ["positive.fun", "positive.respectful", "energy.warmth", "fit.interests"], didntWork: [], when: null }],
      [
        "four things that didn't, counting no spark and own situation",
        { worked: [], didntWork: ["other.no_spark", "other.external", "fit.age", "planning.late"], when: null },
      ],
      ["an unknown when answer", { worked: ["positive.fun"], didntWork: [], when: "yesterday" }],
      ["'Didn't follow up' on a single date", { worked: [], didntWork: ["followup.none"], when: null }],
      ["an other.* label", { worked: [], didntWork: ["other.talked_about_his_ex"], when: null }],
    ];

    it.each(refusedBodies)("refuses %s, claims nothing and never repeats the picks", async (_label, body) => {
      const link = await makeLink(t.ctx);
      const resumeToken = await consent(t.ctx, link.token);
      const error = await errorOf(submitQuick(t.ctx, link.token, { resumeToken }, body));
      expect(error?.code).toBe("bad_request");
      for (const code of [...body.worked, ...body.didntWork]) expect(error?.message).not.toContain(code);
      // A refused send must not take the link's pooled response.
      expect(await t.ctx.db.select().from(responses)).toHaveLength(0);
      expect(await getResponderState(t.ctx, link.token, { resumeToken })).toMatchObject({ session: { quickSubmitted: false } });
    });

    it("refuses a when answer on a link made for an ending, and takes the picks without one", async () => {
      const link = await makeLink(t.ctx, { context: "ended_after_dates" });
      const resumeToken = await consent(t.ctx, link.token);
      expect(await errorOf(submitQuick(t.ctx, link.token, { resumeToken }, { ...QUICK, when: "goodbye" }))).toMatchObject({
        code: "bad_request",
      });
      await submitQuick(t.ctx, link.token, { resumeToken }, { worked: ["positive.fun"], didntWork: ["followup.none"], when: null });
      const response = (await responseOf(link, false))!;
      expect(response.quickStage).toBeNull();
      expect((await itemsOf(response.id)).map((item) => item.code).sort()).toEqual(["followup.none", "positive.fun"]);
    });

    it("needs this device's 18+ step first", async () => {
      const link = await makeLink(t.ctx);
      expect(await errorOf(submitQuick(t.ctx, link.token, {}, QUICK))).toMatchObject({ code: "unauthorized" });
    });
  });

  describe("once per device", () => {
    it("refuses a second send from the same device", async () => {
      const link = await makeLink(t.ctx);
      const resumeToken = await consent(t.ctx, link.token);
      await submitQuick(t.ctx, link.token, { resumeToken }, QUICK);
      expect(await errorOf(submitQuick(t.ctx, link.token, { resumeToken }, { worked: ["positive.fun"], didntWork: [], when: null }))).toMatchObject({
        code: "conflict",
      });
      expect(await itemsOf((await responseOf(link, false))!.id)).toHaveLength(4);
    });

    it("refuses a send after this device started the chat", async () => {
      const link = await makeLink(t.ctx);
      const resumeToken = await consent(t.ctx, link.token);
      const { responseId } = await prepareInterviewStart(t.ctx, link.token, { resumeToken });
      await insertInterview(t.ctx, link, responseId);
      expect(await errorOf(submitQuick(t.ctx, link.token, { resumeToken }, QUICK))).toMatchObject({ code: "conflict" });
      expect(await itemsOf(responseId)).toHaveLength(0);
    });

    it("refuses concurrent sends from one device beyond the first", async () => {
      const link = await makeLink(t.ctx);
      const resumeToken = await consent(t.ctx, link.token);
      const results = await Promise.all([1, 2, 3].map(() => errorOf(submitQuick(t.ctx, link.token, { resumeToken }, QUICK))));
      expect(results.filter((r) => r === null)).toHaveLength(1);
      expect(results.filter((r) => r?.code === "conflict")).toHaveLength(2);
      expect(await itemsOf((await responseOf(link, false))!.id)).toHaveLength(4);
    });
  });

  describe("responses that are never pooled", () => {
    it("keeps a second device's taps out of the pool but answers it the same", async () => {
      const link = await makeLink(t.ctx);
      const first = await consent(t.ctx, link.token);
      await submitQuick(t.ctx, link.token, { resumeToken: first }, QUICK);
      const pooledBefore = (await responseOf(link, false))!;

      const second = await consent(t.ctx, link.token);
      expect(await submitQuick(t.ctx, link.token, { resumeToken: second }, { worked: ["positive.fun"], didntWork: [], when: "goodbye" })).toEqual({
        ok: true,
      });

      const shadow = (await responseOf(link, true))!;
      // The device's taps are kept, so its chat can refer to them exactly as for a pooled response,
      // but a shadow is never completed and so never pooled.
      expect(shadow).toMatchObject({ quickSubmittedAt: t.clock.now(), quickStage: "goodbye", completedAt: null, isShadow: true });
      expect(await itemsOf(shadow.id)).toHaveLength(1);
      expect(await responseOf(link, false)).toEqual(pooledBefore);
      expect(await itemsOf(pooledBefore.id)).toHaveLength(4);
      expect(await getResponderState(t.ctx, link.token, { resumeToken: second })).toMatchObject({
        session: { quickSubmitted: true, interview: "none" },
      });
    });

    it("keeps taps once a safety report was filed on the link, but never pools them, for any device", async () => {
      const link = await makeLink(t.ctx);
      // This device takes the pooled response by starting the chat, which then never got going.
      const owner = await consent(t.ctx, link.token);
      await prepareInterviewStart(t.ctx, link.token, { resumeToken: owner });
      await fileSafetyReport(t.ctx, link.token, {}, { category: "threats" });

      expect(await submitQuick(t.ctx, link.token, { resumeToken: owner }, QUICK)).toEqual({ ok: true });
      const pooled = (await responseOf(link, false))!;
      expect(pooled).toMatchObject({ excludedReason: "safety", completedAt: null });
      expect(pooled.quickSubmittedAt).not.toBeNull();
      expect(await itemsOf(pooled.id)).toHaveLength(4);

      const later = await consent(t.ctx, link.token);
      expect(await submitQuick(t.ctx, link.token, { resumeToken: later }, QUICK)).toEqual({ ok: true });
      const onLink = await t.ctx.db.select().from(responses).where(eq(responses.requestId, link.requestId));
      expect(onLink.every((response) => response.completedAt === null)).toBe(true);
      expect(await getResponderState(t.ctx, link.token, { resumeToken: later })).toMatchObject({ session: { quickSubmitted: true } });
    });
  });

  describe("fast answers (self-answering defense)", () => {
    async function fastAnswers(requesterId: string) {
      return t.ctx.db
        .select()
        .from(requesterEvents)
        .where(and(eq(requesterEvents.userId, requesterId), eq(requesterEvents.kind, "fast_answer")));
    }

    it("records a link first answered within 10 minutes of being made, for metrics only (never a flag)", async () => {
      const first = await makeLink(t.ctx);
      const requesterId = first.requesterId;
      const links = [first, await makeLink(t.ctx, { requesterId }), await makeLink(t.ctx, { requesterId })];
      t.clock.advance(9 * MINUTE_MS);

      for (const [i, link] of links.entries()) {
        const resumeToken = await consent(t.ctx, link.token);
        await submitQuick(t.ctx, link.token, { resumeToken }, QUICK);
        expect(await fastAnswers(requesterId)).toHaveLength(i + 1);
        const flags = await t.ctx.db.select().from(moderationFlags).where(eq(moderationFlags.userId, requesterId));
        expect(flags.map((flag) => flag.reason)).toEqual([]);
      }
    });

    it("records nothing for a slower answer, a second device or a refused send", async () => {
      const link = await makeLink(t.ctx);
      const refusedDevice = await consent(t.ctx, link.token);
      await errorOf(submitQuick(t.ctx, link.token, { resumeToken: refusedDevice }, { worked: ["bogus.code"], didntWork: [], when: null }));
      expect(await fastAnswers(link.requesterId)).toHaveLength(0);

      t.clock.advance(10 * MINUTE_MS);
      const first = await consent(t.ctx, link.token);
      await submitQuick(t.ctx, link.token, { resumeToken: first }, QUICK);
      const fresh = await makeLink(t.ctx, { requesterId: link.requesterId });
      const a = await consent(t.ctx, fresh.token);
      await submitQuick(t.ctx, fresh.token, { resumeToken: a }, QUICK);
      const b = await consent(t.ctx, fresh.token);
      await submitQuick(t.ctx, fresh.token, { resumeToken: b }, QUICK);
      // Only the first answer on the fresh link was fast; the slow link and the second device add nothing.
      expect(await fastAnswers(link.requesterId)).toHaveLength(1);
    });
  });
});
