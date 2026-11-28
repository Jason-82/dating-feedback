import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { StatsResponse } from "@/lib/contracts";
import { MET_VIA, type DateOutcome, type MetVia } from "@/lib/domain";
import { DAY_MS } from "@/server/clock";
import { createFeedbackLink, deleteDate, updateDate } from "@/server/dates/service";
import { getStats } from "@/server/dates/stats";
import { requesterEvents } from "@/server/db/schema";
import { addDaysToDay } from "@/server/reports/periods";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeDate, makeRequest, makeResponse } from "../helpers/fixtures";
import { makeRequester, resetTestState, type Requester } from "./support";

const NOW = "2026-11-27T20:00:00.000Z";
const EMPTY_CELL = { yes: 0, asked: 0, rate: null };

describe("stats", () => {
  let t: TestContext;
  let user: Requester;

  beforeAll(async () => {
    t = await createTestContext({ now: NOW });
  });
  beforeEach(async () => {
    await resetTestState(t, NOW);
    user = await makeRequester(t.ctx);
  });
  afterAll(async () => {
    await t.close();
  });

  const logged = (owner: Requester, outcome: DateOutcome | null, extra: { metVia?: MetVia; dateOfDate?: string; askedOn?: string } = {}) =>
    makeDate(t.ctx, owner.id, { outcome, dateOfDate: extra.dateOfDate ?? "2026-11-10", metVia: extra.metVia, askedOn: extra.askedOn });

  describe("the yes rate", () => {
    it("is (yes + ended) / (yes + ended + no + no reply), overall and by how they met", async () => {
      await logged(user, "yes", { metVia: "app" });
      await logged(user, "ended", { metVia: "app" });
      await logged(user, "no", { metVia: "app" });
      await logged(user, "waiting", { metVia: "friends", askedOn: "2026-11-20" }); // 7 days: no reply
      await logged(user, "waiting", { metVia: "friends", askedOn: "2026-11-21" }); // 6 days: left out
      await logged(user, "not_asked", { metVia: "work" });
      await logged(user, null, { metVia: "work" });
      await logged(user, "no", { metVia: "event" });

      const stats = await getStats(t.ctx, user);
      expect(() => StatsResponse.parse(stats)).not.toThrow();
      expect(stats.yesRate.windowDays).toBe(90);
      expect(stats.yesRate.overall).toEqual({ yes: 2, asked: 5, rate: 0.4 });
      expect(stats.yesRate.byMetVia).toEqual({
        dance_or_class: EMPTY_CELL,
        app: { yes: 2, asked: 3, rate: 2 / 3 },
        friends: { yes: 0, asked: 1, rate: 0 },
        event: { yes: 0, asked: 1, rate: 0 },
        work: EMPTY_CELL,
        other: EMPTY_CELL,
      });
      expect(Object.keys(stats.yesRate.byMetVia).sort()).toEqual([...MET_VIA].sort());
    });

    it("has no rate, and all six ways of meeting, before anything counts", async () => {
      await logged(user, "not_asked");
      const stats = await getStats(t.ctx, user);
      expect(stats.yesRate.overall).toEqual(EMPTY_CELL);
      expect(stats.yesRate.byMetVia).toEqual(Object.fromEntries(MET_VIA.map((m) => [m, EMPTY_CELL])));
    });

    it("uses each date's current outcome", async () => {
      const date = await logged(user, "no");
      expect((await getStats(t.ctx, user)).yesRate.overall).toEqual({ yes: 0, asked: 1, rate: 0 });
      await updateDate(t.ctx, user, date.id, { outcome: "yes" });
      expect((await getStats(t.ctx, user)).yesRate.overall).toEqual({ yes: 1, asked: 1, rate: 1 });
      await updateDate(t.ctx, user, date.id, { outcome: "ended" });
      expect((await getStats(t.ctx, user)).yesRate.overall).toEqual({ yes: 1, asked: 1, rate: 1 });
      await updateDate(t.ctx, user, date.id, { outcome: "not_asked" });
      expect((await getStats(t.ctx, user)).yesRate.overall).toEqual(EMPTY_CELL);
    });

    it("counts dates from the last 90 days of the requester's today", async () => {
      t.clock.set("2026-11-28T02:00:00.000Z"); // Nov 27, 18:00 in Los Angeles; Nov 28 in UTC
      expect(addDaysToDay("2026-11-27", -89)).toBe("2026-08-30");
      const la = await makeRequester(t.ctx, { timeZone: "America/Los_Angeles" });
      await logged(la, "no", { dateOfDate: "2026-08-30" }); // 89 days before Nov 27: in
      await logged(la, "yes", { dateOfDate: "2026-08-29" }); // 90 days: out
      await logged(la, "yes", { dateOfDate: "2026-11-27" });
      expect((await getStats(t.ctx, la)).yesRate.overall).toEqual({ yes: 1, asked: 2, rate: 0.5 });

      // For a requester on UTC the same moment is Nov 28, so Aug 30 is 90 days back.
      await logged(user, "no", { dateOfDate: "2026-08-30" });
      await logged(user, "no", { dateOfDate: "2026-08-31" });
      expect((await getStats(t.ctx, user)).yesRate.overall).toEqual({ yes: 0, asked: 1, rate: 0 });
    });

    it("counts a waiting date as no reply by the requester's days, like the link offer", async () => {
      const la = await makeRequester(t.ctx, { timeZone: "America/Los_Angeles" });
      await logged(la, "waiting", { askedOn: "2026-11-20" });
      t.clock.set("2026-11-27T07:59:59.999Z"); // Nov 26 in Los Angeles
      expect((await getStats(t.ctx, la)).yesRate.overall).toEqual(EMPTY_CELL);
      t.clock.set("2026-11-27T08:00:00.000Z");
      expect((await getStats(t.ctx, la)).yesRate.overall).toEqual({ yes: 0, asked: 1, rate: 0 });
    });

    it("never moves because someone answered", async () => {
      const date = await logged(user, "no");
      const request = await makeRequest(t.ctx, date);
      const before = await getStats(t.ctx, user);
      await makeResponse(t.ctx, request, { items: [{ code: "conversation.work_talk", polarity: "negative" }] });
      expect(await getStats(t.ctx, user)).toEqual(before);
    });

    it("reads only the requester's own dates", async () => {
      const other = await makeRequester(t.ctx);
      await logged(other, "yes");
      expect((await getStats(t.ctx, user)).yesRate.overall).toEqual(EMPTY_CELL);
    });
  });

  it("gives the next release day and the minimum, and no count of responses", async () => {
    const stats = await getStats(t.ctx, user);
    expect(Object.keys(stats).sort()).toEqual(["links", "reports", "yesRate"]);
    expect(stats.reports).toEqual({ nextReleaseOn: "2026-12-01", minResponses: 3 });
    t.clock.set("2026-12-01T14:59:59.999Z");
    expect((await getStats(t.ctx, user)).reports.nextReleaseOn).toBe("2026-12-01");
    t.clock.set("2026-12-01T15:00:00.000Z");
    expect((await getStats(t.ctx, user)).reports.nextReleaseOn).toBe("2027-01-01");
  });

  it("gives the next release day as the requester's own calendar day of the 15:00 UTC release instant", async () => {
    // Each zone's day of the Dec 1 release, then of the Jan 1 one once Dec 1's has passed.
    const expected: Record<string, [string, string]> = {
      "America/Chicago": ["2026-12-01", "2027-01-01"], // 09:00 on the 1st
      "Etc/GMT+12": ["2026-12-01", "2027-01-01"], // UTC-12: 03:00 on the 1st
      "Australia/Eucla": ["2026-12-01", "2027-01-01"], // UTC+8:45: 23:45 on the 1st
      "Asia/Tokyo": ["2026-12-02", "2027-01-02"], // UTC+9: the midnight that starts the 2nd
      "Pacific/Kiritimati": ["2026-12-02", "2027-01-02"], // UTC+14: 05:00 on the 2nd
      "Not/AZone": ["2026-12-01", "2027-01-01"], // an unknown zone counts as UTC
    };
    const requesters = await Promise.all(Object.keys(expected).map(async (timeZone) => [timeZone, await makeRequester(t.ctx, { timeZone })] as const));
    const releaseDays = async () =>
      Object.fromEntries(await Promise.all(requesters.map(async ([zone, owner]) => [zone, (await getStats(t.ctx, owner)).reports.nextReleaseOn])));

    // 23:59:59.999 on Dec 1 in Tokyo: the release is a millisecond away there, and on its Dec 2.
    t.clock.set("2026-12-01T14:59:59.999Z");
    expect(await releaseDays()).toEqual(Object.fromEntries(Object.entries(expected).map(([zone, [first]]) => [zone, first])));
    t.clock.set("2026-12-01T15:00:00.000Z");
    expect(await releaseDays()).toEqual(Object.fromEntries(Object.entries(expected).map(([zone, [, second]]) => [zone, second])));
  });

  it("counts links made in the last 30 days, deleted dates included", async () => {
    const kept = await logged(user, "no");
    const deleted = await logged(user, "no");
    await createFeedbackLink(t.ctx, user, kept.id, { templateId: "after_no" });
    await createFeedbackLink(t.ctx, user, deleted.id, { templateId: "link_only" });
    await deleteDate(t.ctx, user, deleted.id);
    const old = new Date(t.clock.now().getTime() - 30 * DAY_MS);
    await t.ctx.db.insert(requesterEvents).values([
      { id: randomUUID(), userId: user.id, kind: "link_created", createdAt: old },
      { id: randomUUID(), userId: user.id, kind: "link_stopped", createdAt: t.clock.now() },
      { id: randomUUID(), userId: (await makeRequester(t.ctx)).id, kind: "link_created", createdAt: t.clock.now() },
    ]);

    expect((await getStats(t.ctx, user)).links).toEqual({ used: 2, limit: 12, windowDays: 30 });
    t.clock.advance(30 * DAY_MS);
    expect((await getStats(t.ctx, user)).links.used).toBe(0);
  });
});
