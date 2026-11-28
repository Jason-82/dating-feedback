import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { responses, themeItems } from "@/server/db/schema";
import { createTestContext, type TestContext } from "../../helpers/context";
import { useContextForRoutes } from "../../helpers/http";
import { Device, makeLink, QUICK, replyJson, resetAll } from "./support";

describe("POST /api/r/[token]/quick", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
    useContextForRoutes(t.ctx);
  });
  beforeEach(async () => {
    await resetAll(t);
  });
  afterAll(async () => {
    await t.close();
  });

  async function pooledItems(requestId: string) {
    const [pooled] = await t.ctx.db
      .select()
      .from(responses)
      .where(and(eq(responses.requestId, requestId), eq(responses.isShadow, false)));
    if (!pooled) return null;
    const items = await t.ctx.db.select().from(themeItems).where(eq(themeItems.responseId, pooled.id));
    return { response: pooled, items };
  }

  it("stores each tap as a theme code and moves the device to the thank-you screen", async () => {
    const link = await makeLink(t);
    const device = new Device(link.token);
    await device.consent();
    const res = await device.call("quick", QUICK);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true });
    expect(res.headers.get("cache-control")).toBe("no-store");

    const pooled = await pooledItems(link.requestId);
    expect(pooled!.response.quickStage).toBe("during");
    expect(pooled!.items.map((item) => [item.code, item.polarity, item.source]).sort()).toEqual(
      [
        ["conversation.work_talk", "negative", "quick"],
        ["fit.life_stage", "negative", "quick"],
        ["planning.venue", "positive", "quick"],
        ["positive.easy_to_talk_to", "positive", "quick"],
      ].sort(),
    );
    expect((await device.state()).json.session).toEqual({ quickSubmitted: true, interview: "none" });
  });

  it("refuses a send before this device's 18+ step", async () => {
    const link = await makeLink(t);
    const res = await new Device(link.token).call("quick", QUICK);
    expect(res.status).toBe(401);
    expect(res.json.error).toEqual({ code: "unauthorized", message: "Please confirm you're 18 or older first." });
    expect(await pooledItems(link.requestId)).toBeNull();
  });

  it("refuses a second send from the same device, and a send after this device started the chat", async () => {
    const link = await makeLink(t);
    const device = new Device(link.token);
    await device.consent();
    expect((await device.call("quick", QUICK)).status).toBe(200);
    const again = await device.call("quick", QUICK);
    expect(again.status).toBe(409);
    expect(again.json.error.message).toBe("You've already sent the quick option.");

    const chatter = new Device(link.token);
    await chatter.consent();
    expect((await chatter.call("interview")).status).toBe(200);
    const late = await chatter.call("quick", QUICK);
    expect(late.status).toBe(409);
    expect(late.json.error.message).toBe("The quick option closes once the chat has started.");
  });

  it("refuses unknown codes, codes in the wrong list, an empty send, and options the link doesn't offer", async () => {
    const single = await makeLink(t);
    const ending = await makeLink(t, { context: "ended_after_dates" });
    const singleDevice = new Device(single.token);
    const endingDevice = new Device(ending.token);
    await singleDevice.consent();
    await endingDevice.consent();

    const bad = [
      { worked: ["made.up_code"], didntWork: [], when: null },
      { worked: ["conversation.work_talk"], didntWork: [], when: null },
      { worked: [], didntWork: ["positive.fun"], when: null },
      { worked: [], didntWork: [], when: "later_in_date" },
      { worked: ["positive.fun", "positive.respectful", "conversation.humor", "energy.level"], didntWork: [], when: null },
      { worked: [], didntWork: ["followup.none"], when: null },
      { worked: ["positive.fun"], didntWork: [], when: "sometime" },
    ];
    for (const body of bad) {
      const res = await singleDevice.call("quick", body);
      expect(res.status).toBe(400);
      expect(res.json.error.code).toBe("bad_request");
    }
    // "Didn't follow up" is offered for an ending, but the timing question isn't asked there.
    expect((await endingDevice.call("quick", { worked: [], didntWork: ["followup.none"], when: "goodbye" })).status).toBe(400);
    expect((await endingDevice.call("quick", { worked: [], didntWork: ["followup.none"], when: null })).status).toBe(200);
    expect(await pooledItems(single.requestId)).toBeNull();
  });

  it("answers a second device exactly like the first, without pooling its taps", async () => {
    const link = await makeLink(t);
    const first = new Device(link.token);
    const second = new Device(link.token);
    await first.consent();
    await second.consent();
    const firstSend = await first.call("quick", QUICK);
    const secondSend = await second.call("quick", { worked: ["positive.fun"], didntWork: [], when: null });
    expect(secondSend.status).toBe(firstSend.status);
    expect(secondSend.text).toBe(firstSend.text);
    expect((await second.state()).json.session).toEqual({ quickSubmitted: true, interview: "none" });

    const pooled = await pooledItems(link.requestId);
    expect(pooled!.items.map((item) => item.code)).not.toContain("positive.fun");
  });

  it("tells the interviewer what this device tapped when the chat follows the quick option", async () => {
    const link = await makeLink(t);
    const device = new Device(link.token);
    await device.consent();
    await device.call("quick", QUICK);
    t.llm.setHandler("interview_turn", () => replyJson({ message: "What happened right then?", topic: 2 }));
    expect((await device.call("interview")).status).toBe(200);
    expect((await device.call("message", { text: "The walk by the river was lovely." })).status).toBe(200);
    const [call] = t.llm.calls.filter((request) => request.purpose === "interview_turn");
    expect(call!.system).toContain("Talked about work a lot");
  });
});
