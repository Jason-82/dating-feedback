import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { AllTimeResponse, ReportListResponse, ReportResponse, type ReportContent } from "@/lib/contracts";
import { GET as listReportsRoute } from "@/app/api/reports/route";
import { GET as getReportRoute } from "@/app/api/reports/[id]/route";
import { POST as ratingRoute } from "@/app/api/reports/[id]/rating/route";
import { GET as allTimeRoute } from "@/app/api/reports/all-time/route";
import { allTimeViews, reports } from "@/server/db/schema";
import { releaseInstant } from "@/server/reports/periods";
import { createTestContext, type TestContext } from "../../helpers/context";
import { callRoute, useContextForRoutes } from "../../helpers/http";
import { CROSS_SITE, CROSS_SITE_ERROR, SIGN_IN_ERROR, signedInRequester } from "./support";

const NOW = "2026-12-02T12:00:00.000Z";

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

function content(period: string, nResponses = 3): ReportContent {
  return {
    version: 1,
    period,
    nResponses,
    sections: {
      works: [
        { code: "positive.easy_to_talk_to", polarity: "positive", kind: "fixable", line: "Easy to talk to", stage: null, stageLabel: null, count: 2, of: nResponses },
      ],
      workOn: [
        { code: "conversation.work_talk", polarity: "negative", kind: "fixable", line: "Talked about work a lot", stage: "during", stageLabel: "during the date", count: 2, of: nResponses },
      ],
      fit: [],
      other: [],
    },
    interestChanged: [{ stage: "during", label: "during the date", count: 2 }],
    notShown: { total: 1, fixable: 1, fit: 0 },
  };
}

async function insertReport(userId: string, period: string): Promise<string> {
  const id = randomUUID();
  await t.ctx.db.insert(reports).values({ id, userId, period, nResponses: 3, content: content(period), releasedAt: releaseInstant(period) });
  return id;
}

const listReports = (cookies?: Record<string, string>) => callRoute(listReportsRoute, { path: "/api/reports", cookies });
const getReport = (id: string, cookies?: Record<string, string>) =>
  callRoute(getReportRoute, { path: `/api/reports/${id}`, params: { id }, cookies });
const rate = (id: string, body: unknown, cookies?: Record<string, string>, origin?: string | null) =>
  callRoute(ratingRoute, { method: "POST", path: `/api/reports/${id}/rating`, params: { id }, body, cookies, origin });
const allTime = (cookies?: Record<string, string>) => callRoute(allTimeRoute, { path: "/api/reports/all-time", cookies });

describe("report routes", () => {
  it("refuse every route without a session", async () => {
    const { user } = await signedInRequester(t.ctx);
    const id = await insertReport(user.id, "2026-12");
    for (const res of [await listReports(), await getReport(id), await rate(id, { rating: 4, newInfo: true }), await allTime()]) {
      expect(res.status).toBe(401);
      expect(res.json).toEqual(SIGN_IN_ERROR);
    }
  });

  it("list only the requester's own released reports, newest first", async () => {
    const me = await signedInRequester(t.ctx);
    const other = await signedInRequester(t.ctx);
    const november = await insertReport(me.user.id, "2026-11");
    const december = await insertReport(me.user.id, "2026-12");
    await insertReport(other.user.id, "2026-12");

    const res = await listReports(me.cookies);
    expect(res.status).toBe(200);
    const body = ReportListResponse.parse(res.json);
    expect(body.reports.map((report) => report.id)).toEqual([december, november]);
    expect(body.reports[0]).toEqual({ id: december, period: "2026-12", nResponses: 3, releasedAt: "2026-12-01T15:00:00.000Z", feedbackGiven: false });
  });

  it("show one of the requester's reports, and 404 for anyone else's", async () => {
    const me = await signedInRequester(t.ctx);
    const other = await signedInRequester(t.ctx);
    const mine = await insertReport(me.user.id, "2026-12");
    const theirs = await insertReport(other.user.id, "2026-12");

    const res = await getReport(mine, me.cookies);
    expect(res.status).toBe(200);
    expect(ReportResponse.parse(res.json).report).toEqual({
      id: mine,
      period: "2026-12",
      releasedAt: "2026-12-01T15:00:00.000Z",
      content: content("2026-12"),
      feedback: null,
    });
    for (const id of [theirs, "not-a-uuid"]) {
      const refused = await getReport(id, me.cookies);
      expect(refused.status).toBe(404);
      expect(refused.json.error.code).toBe("not_found");
    }
  });

  it("save the rating and 'told me something new', and let them be changed", async () => {
    const { user, cookies } = await signedInRequester(t.ctx);
    const id = await insertReport(user.id, "2026-12");

    const first = await rate(id, { rating: 4, newInfo: true }, cookies);
    expect(first.status).toBe(200);
    expect(ReportResponse.parse(first.json).report.feedback).toEqual({ rating: 4, newInfo: true });

    const second = await rate(id, { rating: 2, newInfo: false }, cookies);
    expect(second.json.report.feedback).toEqual({ rating: 2, newInfo: false });
    expect((await getReport(id, cookies)).json.report.feedback).toEqual({ rating: 2, newInfo: false });
    expect((await listReports(cookies)).json.reports[0].feedbackGiven).toBe(true);
  });

  it("validate the rating and refuse another requester's report", async () => {
    const me = await signedInRequester(t.ctx);
    const other = await signedInRequester(t.ctx);
    const mine = await insertReport(me.user.id, "2026-12");
    const theirs = await insertReport(other.user.id, "2026-12");

    for (const body of [{}, { rating: 0, newInfo: true }, { rating: 6, newInfo: true }, { rating: 2.5, newInfo: true }, { rating: 3 }, { rating: "4", newInfo: "yes" }]) {
      expect((await rate(mine, body, me.cookies)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await rate(theirs, { rating: 5, newInfo: true }, me.cookies)).status).toBe(404);
    const [row] = await t.ctx.db.select().from(reports).where(eq(reports.id, theirs));
    expect(row).toMatchObject({ rating: null, newInfo: null, feedbackAt: null });
  });

  it("refuse a cross-site rating", async () => {
    const { user, cookies } = await signedInRequester(t.ctx);
    const id = await insertReport(user.id, "2026-12");
    for (const origin of [CROSS_SITE, null]) {
      const res = await rate(id, { rating: 1, newInfo: false }, cookies, origin);
      expect(res.status).toBe(403);
      expect(res.json).toEqual(CROSS_SITE_ERROR);
    }
    const [row] = await t.ctx.db.select().from(reports).where(eq(reports.id, id));
    expect(row!.rating).toBeNull();
  });

  it("give the all-time view from its own route: null before the first report, then the requester's own", async () => {
    const me = await signedInRequester(t.ctx);
    const other = await signedInRequester(t.ctx);
    const empty = await allTime(me.cookies);
    expect(empty.status).toBe(200);
    expect(empty.json).toEqual({ allTime: null });

    await t.ctx.db.insert(allTimeViews).values({ userId: other.user.id, nResponses: 5, content: content("all-time", 5), updatedAt: t.clock.now() });
    expect((await allTime(me.cookies)).json).toEqual({ allTime: null });

    await t.ctx.db.insert(allTimeViews).values({ userId: me.user.id, nResponses: 3, content: content("all-time"), updatedAt: t.clock.now() });
    const res = await allTime(me.cookies);
    expect(AllTimeResponse.parse(res.json).allTime).toEqual({ nResponses: 3, updatedAt: NOW, content: content("all-time") });
  });
});
