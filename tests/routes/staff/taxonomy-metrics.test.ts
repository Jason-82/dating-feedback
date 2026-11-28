import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { GET as metricsRoute } from "@/app/api/admin/metrics/route";
import { GET as otherLabelsRoute } from "@/app/api/admin/taxonomy/other/route";
import { addDays } from "@/server/clock";
import { requesterEvents } from "@/server/db/schema";
import { LIST_ACCESS_OBJECT_ID, TAXONOMY_REVIEW_ACCESS_REASON } from "@/server/moderation";
import { createTestContext, type TestContext } from "../../helpers/context";
import { makeAnsweredLink, makeUser, type ItemSpec } from "../../helpers/fixtures";
import { callRoute, useContextForRoutes } from "../../helpers/http";
import { accessLog, signedInStaff } from "./support";

const NOW = "2026-11-10T12:00:00.000Z";

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext({ now: NOW });
  useContextForRoutes(t.ctx);
});
beforeEach(async () => {
  await t.reset(NOW);
});
afterAll(async () => {
  await t.close();
});

const fromInterview = (code: string): ItemSpec => ({ code, polarity: "negative", source: "interview" });

describe("GET /api/admin/taxonomy/other", () => {
  it("lists other.* labels with counts, most widely recurring first, and logs the read", async () => {
    const { staff, cookies } = await signedInStaff(t);
    const user = await makeUser(t.ctx);
    await makeAnsweredLink(t.ctx, user.id, { items: [fromInterview("other.talked_about_an_ex"), fromInterview("other.no_spark")] });
    await makeAnsweredLink(t.ctx, user.id, {
      items: [fromInterview("other.talked_about_an_ex"), fromInterview("other.kept_checking_the_time")],
    });

    const res = await callRoute(otherLabelsRoute, { path: "/api/admin/taxonomy/other", cookies });

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.json.labels.map((row: { code: string; count: number; responses: number }) => [row.code, row.count, row.responses])).toEqual([
      ["other.talked_about_an_ex", 2, 2],
      ["other.kept_checking_the_time", 1, 1],
    ]);
    expect(res.json.labels[0].label).toBe("talked about an ex");
    // A taxonomy code is not an open label.
    expect(res.text).not.toContain("other.no_spark");
    const log = await accessLog(t);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      staffId: staff.id,
      objectType: "taxonomy_other",
      objectId: LIST_ACCESS_OBJECT_ID,
      reason: TAXONOMY_REVIEW_ACCESS_REASON,
    });
  });

  it("answers an empty list when there are no labels", async () => {
    const { cookies } = await signedInStaff(t);

    const res = await callRoute(otherLabelsRoute, { path: "/api/admin/taxonomy/other", cookies });

    expect(res.json).toEqual({ labels: [] });
  });
});

describe("GET /api/admin/metrics", () => {
  const metrics = (cookies: Record<string, string>, query = "") => callRoute(metricsRoute, { path: `/api/admin/metrics${query}`, cookies });

  /** Two links made: one 20 days ago (answered), one 2 days ago (not answered). */
  async function seed() {
    const user = await makeUser(t.ctx);
    const old = addDays(t.clock.now(), -20);
    const recent = addDays(t.clock.now(), -2);
    await makeAnsweredLink(t.ctx, user.id, { linkCreatedAt: old, items: [{ code: "positive.fun", polarity: "positive" }] });
    for (const createdAt of [old, recent]) {
      await t.ctx.db.insert(requesterEvents).values({ id: randomUUID(), userId: user.id, kind: "link_created", createdAt });
    }
  }

  it("returns all-time gate and tracked metrics, each ratio with its numerator and denominator", async () => {
    const { cookies } = await signedInStaff(t);
    await seed();

    const res = await metrics(cookies);

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.json).toMatchObject({
      since: null,
      generatedAt: NOW,
      gate: { responseRate: { value: 0.5, numerator: 1, denominator: 2 } },
      tracked: { linksMade: 2, responsesWithContent: 1 },
    });
  });

  it("limits every metric to activity since an ISO date (UTC midnight) or date-time", async () => {
    const { cookies } = await signedInStaff(t);
    await seed();
    const tenDaysAgo = addDays(t.clock.now(), -10).toISOString();

    const byDate = await metrics(cookies, `?since=${tenDaysAgo.slice(0, 10)}`);
    const byDateTime = await metrics(cookies, `?since=${encodeURIComponent(tenDaysAgo)}`);

    expect(byDate.status).toBe(200);
    expect(byDate.json.since).toBe(`${tenDaysAgo.slice(0, 10)}T00:00:00.000Z`);
    expect(byDate.json.tracked.linksMade).toBe(1);
    expect(byDate.json.gate.responseRate).toEqual({ value: 0, numerator: 0, denominator: 1 });
    expect(byDateTime.status).toBe(200);
    expect(byDateTime.json.since).toBe(tenDaysAgo);
    expect(byDateTime.json.tracked.linksMade).toBe(1);
  });

  it("reads an empty ?since= as all time", async () => {
    const { cookies } = await signedInStaff(t);

    const res = await metrics(cookies, "?since=");

    expect(res.status).toBe(200);
    expect(res.json.since).toBeNull();
  });

  it.each(["yesterday", "2026-13-01", "2026-11-01T10:00:00", "1731196800000"])("refuses ?since=%s with 400", async (since) => {
    const { cookies } = await signedInStaff(t);

    const res = await metrics(cookies, `?since=${encodeURIComponent(since)}`);

    expect(res.status).toBe(400);
    expect(res.json).toEqual({ error: { code: "bad_request", message: "Invalid request: since." } });
  });

  it("returns aggregates only: no ids, emails or labels", async () => {
    const { cookies } = await signedInStaff(t);
    const user = await makeUser(t.ctx, { email: "requester@example.com" });
    const { request } = await makeAnsweredLink(t.ctx, user.id, { items: [{ code: "positive.fun", polarity: "positive" }] });

    const res = await metrics(cookies);

    for (const secret of [user.id, request.id, "requester@example.com", "Sam, Nov 1"]) expect(res.text).not.toContain(secret);
  });
});
