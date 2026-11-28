import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { StatsResponse } from "@/lib/contracts";
import { GET as statsRoute } from "@/app/api/stats/route";
import { createTestContext, type TestContext } from "../../helpers/context";
import { makeDate, makeRequest, makeResponse } from "../../helpers/fixtures";
import { callRoute, useContextForRoutes } from "../../helpers/http";
import { keysDeep, SIGN_IN_ERROR, signedInRequester } from "./support";

const NOW = "2026-11-28T15:00:00.000Z";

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

function stats(cookies?: Record<string, string>) {
  return callRoute(statsRoute, { path: "/api/stats", cookies });
}

/** Every key StatsResponse may have. Nothing about responses, at any depth. */
const STATS_KEYS = new Set([
  "yesRate",
  "windowDays",
  "overall",
  "byMetVia",
  "dance_or_class",
  "app",
  "friends",
  "event",
  "work",
  "other",
  "yes",
  "asked",
  "rate",
  "reports",
  "nextReleaseOn",
  "minResponses",
  "links",
  "used",
  "limit",
]);

describe("GET /api/stats", () => {
  it("refuses without a session", async () => {
    const res = await stats();
    expect(res.status).toBe(401);
    expect(res.json).toEqual(SIGN_IN_ERROR);
  });

  it("gives the yes rate from the requester's own log, the next release day and link usage", async () => {
    const { user, cookies } = await signedInRequester(t.ctx);
    const other = await signedInRequester(t.ctx);
    await makeDate(t.ctx, user.id, { outcome: "yes", metVia: "app", dateOfDate: "2026-11-20" });
    await makeDate(t.ctx, user.id, { outcome: "no", metVia: "app", dateOfDate: "2026-11-21" });
    await makeDate(t.ctx, user.id, { outcome: "ended", metVia: "friends", dateOfDate: "2026-11-01" });
    await makeDate(t.ctx, user.id, { outcome: "not_asked", metVia: "work", dateOfDate: "2026-11-02" });
    await makeDate(t.ctx, other.user.id, { outcome: "no", metVia: "work", dateOfDate: "2026-11-02" });

    const res = await stats(cookies);
    expect(res.status).toBe(200);
    const body = StatsResponse.parse(res.json);
    expect(body.yesRate.overall).toEqual({ yes: 2, asked: 3, rate: 2 / 3 });
    expect(body.yesRate.byMetVia.app).toEqual({ yes: 1, asked: 2, rate: 0.5 });
    expect(body.yesRate.byMetVia.work).toEqual({ yes: 0, asked: 0, rate: null });
    expect(body.reports).toEqual({ nextReleaseOn: "2026-12-01", minResponses: 3 });
    expect(body.links).toEqual({ used: 0, limit: 12, windowDays: 30 });
  });

  it("has no count of responses, and doesn't move when someone answers", async () => {
    const { user, cookies } = await signedInRequester(t.ctx);
    const date = await makeDate(t.ctx, user.id, { outcome: "no" });
    const link = await makeRequest(t.ctx, date);
    const before = await stats(cookies);

    await makeResponse(t.ctx, link, { items: [{ code: "positive.fun", polarity: "positive" }] });
    const after = await stats(cookies);

    expect(after.text).toBe(before.text);
    for (const key of keysDeep(after.json)) expect(STATS_KEYS.has(key), key).toBe(true);
    expect(after.text).not.toMatch(/respons(e|es)Count|answered|opened/i);
  });
});
