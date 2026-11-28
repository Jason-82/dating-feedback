import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { LINK_TOKEN_BYTES, randomToken } from "@/server/crypto/tokens";
import { RESPONDER_LIMITS } from "@/server/responder";
import { CONSENT_VERSION } from "@/lib/copy";
import { createTestContext, type TestContext } from "../../helpers/context";
import { useContextForRoutes } from "../../helpers/http";
import { callResponder, Device, makeLink, ownerCookies, QUICK, replyJson, resetAll } from "./support";

describe("GET /api/r/[token]", () => {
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

  it("returns the landing fields for a live link, with no session for a fresh device and nothing cached", async () => {
    const link = await makeLink(t);
    const res = await callResponder("state", link.token);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      state: "live",
      firstName: "Alex",
      pronoun: "they",
      dateLabel: "Oct 30",
      context: "single_date",
      expiresAt: link.expiresAt.toISOString(),
      consentVersion: CONSENT_VERSION,
      preview: false,
      session: null,
    });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("carries the context a link was made with", async () => {
    const link = await makeLink(t, { context: "ended_after_dates" });
    expect((await callResponder("state", link.token)).json).toMatchObject({ state: "live", context: "ended_after_dates" });
  });

  it("reads as expired once 7 days have passed, whatever the stored status says", async () => {
    const link = await makeLink(t);
    t.clock.advanceDays(7);
    const res = await callResponder("state", link.token);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ state: "expired" });

    const marked = await makeLink(t, { status: "expired" });
    expect((await callResponder("state", marked.token)).json).toEqual({ state: "expired" });
  });

  it("reads as closed after a stop, a wrong-person mark, a deleted date or a suspension", async () => {
    const links = [
      await makeLink(t, { status: "stopped" }),
      await makeLink(t, { status: "wrong_person" }),
      await makeLink(t, { status: "withdrawn" }),
      await makeLink(t, { requesterStatus: "suspended" }),
    ];
    for (const link of links) {
      const res = await callResponder("state", link.token);
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ state: "closed" });
    }
  });

  it("answers unknown and malformed tokens exactly like a closed link, never with a 404", async () => {
    const closed = await callResponder("state", (await makeLink(t, { status: "stopped" })).token);
    for (const token of [randomToken(LINK_TOKEN_BYTES), "abc", "x".repeat(200), "preview"]) {
      const res = await callResponder("state", token);
      expect(res.status).toBe(200);
      expect(res.text).toBe(closed.text);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("shows the link's owner a preview with no session, even with a resume cookie from before", async () => {
    const link = await makeLink(t);
    const owner = await ownerCookies(t, link);
    const res = await callResponder("state", link.token, { cookies: owner });
    expect(res.json).toMatchObject({ state: "live", firstName: "Alex", preview: true, session: null });

    const earlier = new Device(link.token);
    await earlier.consent();
    await earlier.call("quick", QUICK);
    const both = new Device(link.token, { ...earlier.cookies, ...owner });
    expect((await both.state()).json).toMatchObject({ preview: true, session: null });
  });

  it("tells a device only about its own progress", async () => {
    const link = await makeLink(t);
    const device = new Device(link.token);
    await device.consent();
    expect((await device.state()).json.session).toEqual({ quickSubmitted: false, interview: "none" });
    await device.call("quick", QUICK);
    expect((await device.state()).json.session).toEqual({ quickSubmitted: true, interview: "none" });

    // Another device that only confirmed 18+ is still at the choice.
    const other = new Device(link.token);
    await other.consent();
    expect((await other.state()).json.session).toEqual({ quickSubmitted: false, interview: "none" });
  });

  it("gives a second device the same answer before and after the first device answered", async () => {
    const link = await makeLink(t);
    const fresh = () => callResponder("state", link.token).then((res) => res.text);
    const withBrowserCookie = () => callResponder("state", link.token, { cookies: { rb: "b".repeat(22) } }).then((res) => res.text);
    const before = [await fresh(), await withBrowserCookie()];

    const first = new Device(link.token);
    await first.consent();
    await first.call("quick", QUICK);
    expect((await fresh())).toBe(before[0]);

    t.llm.setHandler("interview_turn", () => replyJson({ message: "Was there a moment your interest changed?", topic: 2 }));
    await first.call("interview");
    await first.call("message", { text: "The walk by the river was lovely." });
    expect(await fresh()).toBe(before[0]);
    await first.call("end");
    expect(await fresh()).toBe(before[0]);
    expect(await withBrowserCookie()).toBe(before[1]);
    expect(before[0]).toBe(before[1]);
  });

  it("limits each network to 30 calls a minute on a link, with Retry-After, then lets calls through again", async () => {
    const link = await makeLink(t);
    const ip = "198.51.100.20";
    for (let i = 0; i < RESPONDER_LIMITS.callsPerLinkAndNetworkPerMinute; i += 1) {
      expect((await callResponder("state", link.token, { ip })).status).toBe(200);
    }
    t.clock.advance(15_000);
    const limited = await callResponder("state", link.token, { ip });
    expect(limited.status).toBe(429);
    expect(limited.json.error).toMatchObject({ code: "rate_limited", retryAfterSeconds: 45 });
    expect(limited.headers.get("retry-after")).toBe("45");

    // Writes from that network share its budget; another network has a budget of its own.
    const write = await new Device(link.token, {}, ip).consent();
    expect(write.status).toBe(429);
    expect(write.headers.get("retry-after")).toBe("45");
    expect((await new Device(link.token, {}, "203.0.113.7").consent()).status).toBe(200);

    t.clock.advance(45_000);
    expect((await callResponder("state", link.token, { ip })).status).toBe(200);
  });
});
