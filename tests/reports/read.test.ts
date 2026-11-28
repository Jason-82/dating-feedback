import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { AllTimeResponse, ReportListResponse, ReportResponse, type ReportContent } from "@/lib/contracts";
import { allTimeViews, reports } from "@/server/db/schema";
import { releaseInstant } from "@/server/reports/periods";
import { getAllTimeView, getReport, listReports, submitReportFeedback } from "@/server/reports/read";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeUser } from "../helpers/fixtures";
import { DEC, DEC_RELEASE, resetDatabase } from "./support";

/** Requester-facing reads. Reports are inserted directly, so these tests don't depend on the release. */

function sampleContent(period: string): ReportContent {
  return {
    version: 1,
    period,
    nResponses: 3,
    sections: {
      works: [
        {
          code: "positive.easy_to_talk_to",
          polarity: "positive",
          kind: "fixable",
          line: "Easy to talk to",
          stage: null,
          stageLabel: null,
          count: 3,
          of: 3,
        },
      ],
      workOn: [],
      fit: [],
      other: [],
    },
    interestChanged: [{ stage: "during", label: "during the date", count: 2 }],
    notShown: { total: 1, fixable: 1, fit: 0 },
  };
}

describe("report reads and feedback", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await resetDatabase(t);
  });
  afterAll(async () => {
    await t.close();
  });

  async function insertReport(userId: string, period: string, content: unknown = sampleContent(period)): Promise<string> {
    const id = randomUUID();
    await t.ctx.db.insert(reports).values({ id, userId, period, nResponses: 3, content, releasedAt: releaseInstant(period) });
    return id;
  }

  async function storedFeedback(reportId: string) {
    const [row] = await t.ctx.db
      .select({ rating: reports.rating, newInfo: reports.newInfo, feedbackAt: reports.feedbackAt })
      .from(reports)
      .where(eq(reports.id, reportId));
    return row;
  }

  it("lists only the requester's own reports, newest first", async () => {
    const me = await makeUser(t.ctx);
    const other = await makeUser(t.ctx);
    const november = await insertReport(me.id, "2026-11");
    const december = await insertReport(me.id, DEC);
    await insertReport(other.id, DEC);

    const list = await listReports(t.ctx, me.id);
    expect(ReportListResponse.parse(list)).toEqual(list);
    expect(list.reports.map((report) => report.id)).toEqual([december, november]);
    expect(list.reports[0]).toEqual({ id: december, period: DEC, nResponses: 3, releasedAt: DEC_RELEASE, feedbackGiven: false });
    expect(await listReports(t.ctx, (await makeUser(t.ctx)).id)).toEqual({ reports: [] });
  });

  it("returns one report in the contract shape", async () => {
    const me = await makeUser(t.ctx);
    const id = await insertReport(me.id, DEC);
    const view = await getReport(t.ctx, me.id, id);
    expect(ReportResponse.parse(view)).toEqual(view);
    expect(view).toEqual({ report: { id, period: DEC, releasedAt: DEC_RELEASE, content: sampleContent(DEC), feedback: null } });
  });

  it("access control: someone else's report reads as not found", async () => {
    const owner = await makeUser(t.ctx);
    const intruder = await makeUser(t.ctx);
    const id = await insertReport(owner.id, DEC);

    await expect(getReport(t.ctx, intruder.id, id)).rejects.toMatchObject({ code: "not_found", status: 404 });
    await expect(submitReportFeedback(t.ctx, intruder.id, id, { rating: 1, newInfo: false })).rejects.toMatchObject({ code: "not_found" });
    expect(await storedFeedback(id)).toEqual({ rating: null, newInfo: null, feedbackAt: null });

    // Unknown and malformed ids read the same way, without reaching the database as errors.
    await expect(getReport(t.ctx, owner.id, randomUUID())).rejects.toMatchObject({ code: "not_found" });
    await expect(getReport(t.ctx, owner.id, "not-a-uuid")).rejects.toMatchObject({ code: "not_found" });
    await expect(submitReportFeedback(t.ctx, owner.id, "../reports", { rating: 4, newInfo: true })).rejects.toMatchObject({ code: "not_found" });

    // The all-time view is per requester too.
    await t.ctx.db.insert(allTimeViews).values({ userId: owner.id, nResponses: 3, content: sampleContent("all-time"), updatedAt: new Date(DEC_RELEASE) });
    expect(await getAllTimeView(t.ctx, intruder.id)).toEqual({ allTime: null });
  });

  it("feedback validation: refuses anything but a 1-to-5 rating and a yes or no", async () => {
    const me = await makeUser(t.ctx);
    const id = await insertReport(me.id, DEC);
    const invalid: unknown[] = [
      { rating: 0, newInfo: true },
      { rating: 6, newInfo: true },
      { rating: 2.5, newInfo: false },
      { rating: "5", newInfo: true },
      { rating: 4 },
      { rating: 4, newInfo: "yes" },
      { newInfo: true },
      null,
    ];
    for (const body of invalid) {
      await expect(submitReportFeedback(t.ctx, me.id, id, body as never)).rejects.toMatchObject({ code: "bad_request", status: 400 });
    }
    expect(await storedFeedback(id)).toEqual({ rating: null, newInfo: null, feedbackAt: null });
  });

  it("records feedback and lets the requester change it", async () => {
    const me = await makeUser(t.ctx);
    const id = await insertReport(me.id, DEC);

    t.clock.set("2026-12-02T10:00:00.000Z");
    const first = await submitReportFeedback(t.ctx, me.id, id, { rating: 4, newInfo: true });
    expect(ReportResponse.parse(first)).toEqual(first);
    expect(first.report.feedback).toEqual({ rating: 4, newInfo: true });

    t.clock.set("2026-12-03T10:00:00.000Z");
    const second = await submitReportFeedback(t.ctx, me.id, id, { rating: 2, newInfo: false });
    expect(second.report.feedback).toEqual({ rating: 2, newInfo: false });
    expect(await storedFeedback(id)).toEqual({ rating: 2, newInfo: false, feedbackAt: new Date("2026-12-03T10:00:00.000Z") });
    expect((await getReport(t.ctx, me.id, id)).report.feedback).toEqual({ rating: 2, newInfo: false });
    expect((await listReports(t.ctx, me.id)).reports[0]?.feedbackGiven).toBe(true);
  });

  it("returns the all-time view in the contract shape, or null before the first report", async () => {
    const me = await makeUser(t.ctx);
    expect(await getAllTimeView(t.ctx, me.id)).toEqual({ allTime: null });

    await t.ctx.db.insert(allTimeViews).values({ userId: me.id, nResponses: 3, content: sampleContent("all-time"), updatedAt: new Date(DEC_RELEASE) });
    const view = await getAllTimeView(t.ctx, me.id);
    expect(AllTimeResponse.parse(view)).toEqual(view);
    expect(view).toEqual({ allTime: { nResponses: 3, updatedAt: DEC_RELEASE, content: sampleContent("all-time") } });
  });

  it("passes stored content back through the contract, so nothing outside it reaches the requester", async () => {
    const me = await makeUser(t.ctx);
    const base = sampleContent(DEC);
    const withExtras = {
      ...base,
      responseIds: [randomUUID()],
      sections: { ...base.sections, works: [{ ...base.sections.works[0], paraphrase: "secret words" }] },
    };
    const id = await insertReport(me.id, DEC, withExtras);
    const view = await getReport(t.ctx, me.id, id);
    expect(view.report.content).toEqual(base);
    expect(JSON.stringify(view)).not.toContain("secret words");
    expect(JSON.stringify(view)).not.toContain("responseIds");

    // Content that doesn't match the contract is never shown raw.
    const broken = await insertReport(me.id, "2026-11", { version: 1, period: "2026-11", quotes: ["their words"] });
    const failure = getReport(t.ctx, me.id, broken);
    await expect(failure).rejects.toMatchObject({ code: "internal" });
    await expect(failure).rejects.not.toThrow(/their words/);
  });
});
