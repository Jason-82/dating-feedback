import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { addDays } from "@/server/clock";
import { interviews, reports, safetyReports } from "@/server/db/schema";
import { getMetrics, type MetricsReport } from "@/server/moderation";
import type { ResponderContext, TemplateId } from "@/lib/domain";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeDate, makeRequest, makeResponse, makeUser, type ItemSpec } from "../helpers/fixtures";
import { addEvents, appErrorOf, fileReport, hoursAfter, makeShadowResponse, resetModerationTest } from "./support";

/**
 * Metrics over a small, fully known dataset. Day n is n days after T0; "now" is day 160 and the
 * `since` cut is day 1, so only the day-0 rows fall before it.
 *
 *   link  requester  logged  template       status        pooled response
 *   L8    A          day 0   after_no       live          quick only (content)
 *   L4    B          day 10  after_ended    live          quick (content) + interview whose extraction failed
 *   L5    B          day 80  after_no       stopped       none
 *   L1    A          day 100 after_no       live          quick only (content)
 *   L2    A          day 110 after_no       live          quick + interview with a specificity-2 item
 *   L3    A          day 120 after_silence  live          interview only, specificity 1 items
 *   L6    C          day 130 link_only      wrong_person  none
 *   L7    C          day 140 after_no       live          no content (a safety form); a shadow response with content
 *
 * Plus: B logs a third date on day 150 with no link; D logs nothing; A has one fast answer (day 101);
 * safety reports filed on day 0 (closed after 100 h), day 105 (30 h), day 125 (10 h), day 155 (open);
 * reports released day 0 (rated 1, nothing new), day 120 x2 (5 new, 3 not new), day 151 (no feedback).
 */
const T0 = new Date("2026-01-01T12:00:00.000Z");
const day = (n: number) => addDays(T0, n);
const NOW = day(160).toISOString();

const quick = (code: string, polarity: ItemSpec["polarity"] = "negative"): ItemSpec => ({ code, polarity, source: "quick" });
const fromInterview = (code: string, specificity: 0 | 1 | 2): ItemSpec => ({ code, polarity: "negative", source: "interview", specificity });

describe("staff metrics", () => {
  let t: TestContext;
  let ids: string[] = [];
  beforeAll(async () => {
    t = await createTestContext({ now: NOW });
  });
  beforeEach(async () => {
    await resetModerationTest(t, NOW);
    ids = [];
  });
  afterAll(async () => {
    await t.close();
  });

  /** A logged date with its link made an hour later, and the link_created event the link cap reads. */
  async function link(
    userId: string,
    loggedOn: number,
    options: { templateId?: TemplateId; status?: "live" | "stopped" | "wrong_person"; context?: ResponderContext } = {},
  ) {
    const date = await makeDate(t.ctx, userId, { createdAt: day(loggedOn) });
    const createdAt = hoursAfter(day(loggedOn), 1);
    const request = await makeRequest(t.ctx, date, { createdAt, templateId: options.templateId ?? "after_no", status: options.status, context: options.context });
    await addEvents(t.ctx, userId, "link_created", [createdAt]);
    ids.push(request.id, date.id);
    return request;
  }

  async function failedInterview(request: { id: string }, responseId: string): Promise<void> {
    await t.ctx.db.insert(interviews).values({
      id: randomUUID(),
      responseId,
      requestId: request.id,
      promptVersion: "test",
      context: "ended_after_dates",
      startedAt: t.clock.now(),
      endedAt: t.clock.now(),
      endReason: "completed",
      turns: 3,
      state: {},
      extractionStatus: "failed",
    });
  }

  async function closedReport(userId: string, filedAt: Date, hoursToClose: number): Promise<void> {
    const id = await fileReport(t, { userId, at: filedAt });
    await t.ctx.db
      .update(safetyReports)
      .set({ status: "closed", resolvedAt: hoursAfter(filedAt, hoursToClose), resolution: "no_action" })
      .where(eq(safetyReports.id, id));
  }

  async function releasedReport(userId: string, period: string, releasedAt: Date, feedback: { rating: number; newInfo: boolean } | null) {
    await t.ctx.db.insert(reports).values({
      id: randomUUID(),
      userId,
      period,
      nResponses: 3,
      content: {},
      releasedAt,
      rating: feedback?.rating ?? null,
      newInfo: feedback?.newInfo ?? null,
      feedbackAt: feedback ? releasedAt : null,
    });
  }

  async function seed(): Promise<{ users: string[] }> {
    const a = await makeUser(t.ctx);
    const b = await makeUser(t.ctx);
    const c = await makeUser(t.ctx);
    const d = await makeUser(t.ctx);

    const l8 = await link(a.id, 0);
    await makeResponse(t.ctx, l8, { items: [quick("positive.fun", "positive")] });
    const l4 = await link(b.id, 10, { templateId: "after_ended", context: "ended_after_dates" });
    const r4 = await makeResponse(t.ctx, l4, { items: [quick("planning.late")] });
    await failedInterview(l4, r4.id);
    await link(b.id, 80, { status: "stopped" });
    const l1 = await link(a.id, 100);
    await makeResponse(t.ctx, l1, { items: [quick("conversation.work_talk")] });
    const l2 = await link(a.id, 110);
    await makeResponse(t.ctx, l2, { items: [quick("positive.easy_to_talk_to", "positive"), fromInterview("conversation.work_talk", 2)] });
    const l3 = await link(a.id, 120, { templateId: "after_silence" });
    await makeResponse(t.ctx, l3, { items: [fromInterview("fit.life_stage", 1), fromInterview("other.no_spark", 1)] });
    await link(c.id, 130, { templateId: "link_only", status: "wrong_person" });
    const l7 = await link(c.id, 140);
    await makeResponse(t.ctx, l7, { completedAt: null, hasContent: false });
    await makeShadowResponse(t.ctx, l7, [{ code: "positive.fun", polarity: "positive" }]);
    await makeDate(t.ctx, b.id, { createdAt: day(150) });

    await addEvents(t.ctx, a.id, "fast_answer", [day(101)]);

    await closedReport(a.id, hoursAfter(day(0), 2), 100);
    await closedReport(a.id, day(105), 30);
    await closedReport(b.id, day(125), 10);
    await fileReport(t, { userId: c.id, at: day(155) });

    await releasedReport(a.id, "2026-01", day(0), { rating: 1, newInfo: false });
    await releasedReport(a.id, "2026-05", day(120), { rating: 5, newInfo: true });
    await releasedReport(b.id, "2026-05", day(120), { rating: 3, newInfo: false });
    await releasedReport(c.id, "2026-06", day(151), null);
    return { users: [a.id, b.id, c.id, d.id] };
  }

  const template = (metrics: MetricsReport, id: TemplateId) => metrics.tracked.byTemplate.find((row) => row.templateId === id);

  it("computes every gate and tracked metric over all time", async () => {
    await seed();

    const m = await getMetrics(t.ctx);

    expect(m.since).toBeNull();
    expect(m.generatedAt).toBe(NOW);
    // 8 links; pooled responses with content: L8, L1, L2, L3, L4 (L7's has none, its shadow never counts).
    expect(m.tracked.linksMade).toBe(8);
    expect(m.tracked.responsesWithContent).toBe(5);
    expect(m.gate.responseRate).toEqual({ value: 5 / 8, numerator: 5, denominator: 8 });
    // Interviews extracted with content: L2 and L3 (L4's extraction failed).
    expect(m.gate.interviewShare).toEqual({ value: 2 / 5, numerator: 2, denominator: 5 });
    // Of those, only L2 has a specificity-2 item.
    expect(m.gate.specificInterviews).toEqual({ value: 1 / 2, numerator: 1, denominator: 2 });
    // Ratings 1, 5, 3 over 4 released reports; "something new" 1 of the 3 answers.
    expect(m.gate.reportRating).toEqual({ average: 3, ratedReports: 3, releasedReports: 4 });
    expect(m.gate.newInformation).toEqual({ value: 1 / 3, numerator: 1, denominator: 3 });
    // 9 logged dates (A 4, B 3, C 2); all but B's day-150 date have a link.
    expect(m.tracked.datesWithLink).toEqual({ value: 8 / 9, numerator: 8, denominator: 9 });
    expect(m.tracked.fastAnswers).toEqual({ value: 1 / 8, numerator: 1, denominator: 8 });
    // 4 safety reports over 8 links; closed after 100, 30 and 10 hours.
    expect(m.tracked.safetyReportsPer100Links).toEqual({ value: 50, safetyReports: 4, links: 8 });
    expect(m.tracked.hoursToResolve).toEqual({ median: 30, resolved: 3 });
    // A logged 3 dates within 60 days (days 100 to 120); B's 3 dates span 140 days; C logged 2; D none.
    expect(m.tracked.requesterRetention).toEqual({ value: 1 / 3, numerator: 1, denominator: 3 });

    expect(m.tracked.byTemplate.map((row) => row.templateId)).toEqual(["after_no", "after_silence", "after_ended", "link_only"]);
    // after_no: L8, L1, L2, L5 (stopped), L7; responses with content L8, L1, L2.
    expect(template(m, "after_no")).toEqual({
      templateId: "after_no",
      links: 5,
      stopped: 1,
      wrongPerson: 0,
      responsesWithContent: 3,
      stopRate: 0.2,
      responseRate: 0.6,
    });
    expect(template(m, "after_silence")).toMatchObject({ links: 1, stopped: 0, responsesWithContent: 1, stopRate: 0, responseRate: 1 });
    expect(template(m, "after_ended")).toMatchObject({ links: 1, stopped: 0, responsesWithContent: 1, stopRate: 0, responseRate: 1 });
    expect(template(m, "link_only")).toMatchObject({ links: 1, stopped: 0, wrongPerson: 1, responsesWithContent: 0, responseRate: 0 });
  });

  it("limits every metric to activity from `since` on", async () => {
    await seed();
    const since = day(1);

    const m = await getMetrics(t.ctx, { since });

    expect(m.since).toBe(since.toISOString());
    // L8, its response, the day-0 safety report and the day-0 report fall before the cut.
    expect(m.gate.responseRate).toEqual({ value: 4 / 7, numerator: 4, denominator: 7 });
    expect(m.gate.interviewShare).toEqual({ value: 2 / 4, numerator: 2, denominator: 4 });
    expect(m.gate.specificInterviews).toEqual({ value: 1 / 2, numerator: 1, denominator: 2 });
    expect(m.gate.reportRating).toEqual({ average: 4, ratedReports: 2, releasedReports: 3 });
    expect(m.gate.newInformation).toEqual({ value: 1 / 2, numerator: 1, denominator: 2 });
    expect(m.tracked.datesWithLink).toEqual({ value: 7 / 8, numerator: 7, denominator: 8 });
    expect(m.tracked.fastAnswers).toEqual({ value: 1 / 7, numerator: 1, denominator: 7 });
    expect(m.tracked.safetyReportsPer100Links.safetyReports).toBe(3);
    expect(m.tracked.safetyReportsPer100Links.value).toBeCloseTo(300 / 7, 10);
    expect(m.tracked.hoursToResolve).toEqual({ median: 20, resolved: 2 });
    expect(m.tracked.requesterRetention).toEqual({ value: 1 / 3, numerator: 1, denominator: 3 });
    expect(template(m, "after_no")).toMatchObject({ links: 4, stopped: 1, responsesWithContent: 2, stopRate: 0.25, responseRate: 0.5 });
  });

  it("returns aggregates only: no ids, labels or theme codes", async () => {
    await seed();

    const text = JSON.stringify(await getMetrics(t.ctx));

    for (const id of ids) expect(text).not.toContain(id);
    for (const secret of ["Sam, Nov 1", "positive.fun", "conversation.work_talk", "wouldn't let me leave"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("reports null ratios, not zero, when there is nothing to divide by", async () => {
    const m = await getMetrics(t.ctx);

    expect(m.gate.responseRate).toEqual({ value: null, numerator: 0, denominator: 0 });
    expect(m.gate.interviewShare.value).toBeNull();
    expect(m.gate.specificInterviews.value).toBeNull();
    expect(m.gate.reportRating).toEqual({ average: null, ratedReports: 0, releasedReports: 0 });
    expect(m.gate.newInformation.value).toBeNull();
    expect(m.tracked.datesWithLink.value).toBeNull();
    expect(m.tracked.safetyReportsPer100Links).toEqual({ value: null, safetyReports: 0, links: 0 });
    expect(m.tracked.hoursToResolve).toEqual({ median: null, resolved: 0 });
    expect(m.tracked.requesterRetention.value).toBeNull();
    expect(m.tracked.byTemplate.every((row) => row.links === 0 && row.stopRate === null && row.responseRate === null)).toBe(true);
  });

  it("refuses an invalid since", async () => {
    expect((await appErrorOf(getMetrics(t.ctx, { since: new Date("not a date") }))).code).toBe("bad_request");
  });
});
