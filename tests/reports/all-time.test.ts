import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ReportContent } from "@/lib/contracts";
import { allTimeViews, requests, responses, safetyReports, themeItems } from "@/server/db/schema";
import { rebuildAllTimeView } from "@/server/reports/all-time";
import { getAllTimeView, listReports } from "@/server/reports/read";
import { releaseMonthlyReports } from "@/server/reports/release";
import { lookupLink } from "@/server/responder/link";
import { fileSafetyReport } from "@/server/responder/safety-form";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeUser, type ItemSpec } from "../helpers/fixtures";
import {
  answer,
  DEC,
  DEC_DONE,
  DEC_LINK,
  DEC_RELEASE,
  deleteDateLikeTheDatesModule,
  EASY,
  FUN,
  groupResponses,
  JAN,
  JAN_RELEASE,
  makeUnansweredLink,
  reportRow,
  resetDatabase,
  responseRow,
} from "./support";

const LATE: ItemSpec = { code: "planning.late", polarity: "negative" };
const FEB = "2027-02";
const FEB_RELEASE = "2027-02-01T15:00:00.000Z";
const JAN_LINK = new Date("2027-01-03T12:00:00.000Z");
const JAN_DONE = new Date("2027-01-10T12:00:00.000Z");

describe("all-time view", () => {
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

  async function releaseAt(period: string, at: string) {
    t.clock.set(at);
    return releaseMonthlyReports(t.ctx, period);
  }

  async function decemberReport(userId: string, first: ItemSpec[] = [EASY]) {
    await answer(t.ctx, userId, first);
    await answer(t.ctx, userId, [EASY]);
    await answer(t.ctx, userId, [EASY]);
    await makeUnansweredLink(t.ctx, userId);
    expect(await releaseAt(DEC, DEC_RELEASE)).toEqual({ released: 1, skipped: 0 });
  }

  it("the all-time view changes only at release", async () => {
    const user = await makeUser(t.ctx);
    expect(await getAllTimeView(t.ctx, user.id)).toEqual({ allTime: null });

    await decemberReport(user.id);
    const afterDecember = await getAllTimeView(t.ctx, user.id);
    expect(afterDecember.allTime).toMatchObject({ nResponses: 3, updatedAt: DEC_RELEASE });

    // Two answers during December aren't enough for January: no report, so no change either.
    await answer(t.ctx, user.id, [FUN], { linkCreatedAt: DEC_LINK, completedAt: DEC_DONE });
    await answer(t.ctx, user.id, [FUN], { linkCreatedAt: DEC_LINK, completedAt: DEC_DONE });
    t.clock.set("2026-12-20T12:00:00.000Z");
    expect(await getAllTimeView(t.ctx, user.id)).toEqual(afterDecember);
    expect(await releaseAt(JAN, JAN_RELEASE)).toEqual({ released: 0, skipped: 1 });
    expect(await getAllTimeView(t.ctx, user.id)).toEqual(afterDecember);

    // One more in January: February's report comes out, and the view moves with it.
    await answer(t.ctx, user.id, [FUN], { linkCreatedAt: JAN_LINK, completedAt: JAN_DONE });
    expect(await releaseAt(FEB, FEB_RELEASE)).toEqual({ released: 1, skipped: 0 });
    const afterFebruary = await getAllTimeView(t.ctx, user.id);
    expect(afterFebruary.allTime).toMatchObject({ nResponses: 6, updatedAt: FEB_RELEASE });
    expect(afterFebruary.allTime?.content.sections.works).toEqual([
      expect.objectContaining({ code: EASY.code, count: 3, of: 6 }),
      expect.objectContaining({ code: FUN.code, count: 3, of: 6 }),
    ]);
  });

  it("another requester's release leaves the view alone", async () => {
    const user = await makeUser(t.ctx);
    await decemberReport(user.id);
    const before = await getAllTimeView(t.ctx, user.id);

    const other = await makeUser(t.ctx);
    for (let i = 0; i < 3; i += 1) await answer(t.ctx, other.id, [FUN], { linkCreatedAt: DEC_LINK, completedAt: DEC_DONE });
    await makeUnansweredLink(t.ctx, other.id, DEC_LINK);
    expect(await releaseAt(JAN, JAN_RELEASE)).toEqual({ released: 1, skipped: 0 });
    expect(await getAllTimeView(t.ctx, user.id)).toEqual(before);
  });

  it("pools codes across months that no single month could show", async () => {
    const user = await makeUser(t.ctx);
    await decemberReport(user.id, [EASY, LATE]);
    await answer(t.ctx, user.id, [FUN, LATE], { linkCreatedAt: DEC_LINK, completedAt: DEC_DONE });
    await answer(t.ctx, user.id, [FUN], { linkCreatedAt: DEC_LINK, completedAt: DEC_DONE });
    await answer(t.ctx, user.id, [FUN], { linkCreatedAt: DEC_LINK, completedAt: DEC_DONE });
    expect(await releaseAt(JAN, JAN_RELEASE)).toEqual({ released: 1, skipped: 0 });

    for (const period of [DEC, JAN]) {
      const content = ReportContent.parse((await reportRow(t.ctx, user.id, period))?.content);
      expect(content.sections.workOn).toEqual([]);
      expect(content.notShown).toEqual({ total: 1, fixable: 1, fit: 0 });
    }
    const allTime = (await getAllTimeView(t.ctx, user.id)).allTime;
    expect(allTime?.content.period).toBe("all-time");
    expect(allTime?.content.sections.workOn).toEqual([expect.objectContaining({ code: LATE.code, count: 2, of: 6 })]);
    expect(allTime?.content.notShown).toEqual({ total: 0, fixable: 0, fit: 0 });
  });

  it("deleting a date whose response was released leaves the next all-time view exactly as if it hadn't been deleted", async () => {
    async function scenario(deleteReleasedDate: boolean) {
      await resetDatabase(t);
      const user = await makeUser(t.ctx);
      const first = await answer(t.ctx, user.id, [EASY, LATE], { turningPointStage: "during" });
      await answer(t.ctx, user.id, [EASY], { turningPointStage: "during" });
      await answer(t.ctx, user.id, [EASY, FUN]);
      await makeUnansweredLink(t.ctx, user.id);
      expect(await releaseAt(DEC, DEC_RELEASE)).toEqual({ released: 1, skipped: 0 });

      if (deleteReleasedDate) {
        t.clock.set("2026-12-05T09:00:00.000Z");
        await deleteDateLikeTheDatesModule(t.ctx, first.date.id);
      }

      await answer(t.ctx, user.id, [FUN, LATE], { linkCreatedAt: DEC_LINK, completedAt: DEC_DONE, turningPointStage: "after" });
      await answer(t.ctx, user.id, [FUN], { linkCreatedAt: DEC_LINK, completedAt: DEC_DONE, turningPointStage: "after" });
      await answer(t.ctx, user.id, [EASY], { linkCreatedAt: DEC_LINK, completedAt: DEC_DONE });
      expect(await releaseAt(JAN, JAN_RELEASE)).toEqual({ released: 1, skipped: 0 });

      const [firstLink] = await t.ctx.db.select().from(requests).where(eq(requests.id, first.request.id));
      return {
        allTime: await getAllTimeView(t.ctx, user.id),
        january: (await reportRow(t.ctx, user.id, JAN))?.content,
        firstLink,
        firstResponse: await responseRow(t.ctx, first.response.id),
      };
    }

    const kept = await scenario(false);
    const deleted = await scenario(true);

    // The deletion happened as the dates module does it: the link is detached and withdrawn, the response stays.
    expect(deleted.firstLink).toMatchObject({ status: "withdrawn", dateId: null });
    expect(deleted.firstResponse?.reportId).not.toBeNull();
    // And nothing the requester can see differs.
    expect(kept.allTime.allTime).toMatchObject({ nResponses: 6 });
    expect(kept.allTime.allTime?.content.sections.workOn).toEqual([expect.objectContaining({ code: LATE.code, count: 2, of: 6 })]);
    expect(deleted.allTime).toEqual(kept.allTime);
    expect(deleted.january).toEqual(kept.january);
  });

  it("deleting a date whose response hasn't been released yet doesn't change the next report", async () => {
    async function scenario(deletePendingDate: boolean) {
      await resetDatabase(t);
      const user = await makeUser(t.ctx);
      await decemberReport(user.id);
      // Answered late in November: too young for December, so it waits for January.
      const pending = await answer(t.ctx, user.id, [FUN], {
        linkCreatedAt: new Date("2026-11-20T12:00:00.000Z"),
        completedAt: new Date("2026-11-28T12:00:00.000Z"),
      });
      if (deletePendingDate) await deleteDateLikeTheDatesModule(t.ctx, pending.date.id);
      await answer(t.ctx, user.id, [FUN], { linkCreatedAt: DEC_LINK, completedAt: DEC_DONE });
      await answer(t.ctx, user.id, [FUN], { linkCreatedAt: DEC_LINK, completedAt: DEC_DONE });
      const outcome = await releaseAt(JAN, JAN_RELEASE);
      return { outcome, january: (await reportRow(t.ctx, user.id, JAN))?.content, allTime: await getAllTimeView(t.ctx, user.id) };
    }

    const kept = await scenario(false);
    const deleted = await scenario(true);
    expect(kept.outcome).toEqual({ released: 1, skipped: 0 });
    expect(deleted).toEqual(kept);
  });

  it("a safety report filed after a release leaves the next view exactly as it would have been without it", async () => {
    // "form": the first December responder files a report through their (by then expired) link.
    // "flags": the released response carries exclusion flags however they got there; the view still
    // takes it as it stood at its release.
    async function scenario(afterRelease: "nothing" | "form" | "flags") {
      await resetDatabase(t);
      const user = await makeUser(t.ctx);
      const reporter = await answer(t.ctx, user.id, [EASY, LATE], { turningPointStage: "during" });
      await answer(t.ctx, user.id, [EASY, LATE], { turningPointStage: "during" });
      await answer(t.ctx, user.id, [EASY]);
      await makeUnansweredLink(t.ctx, user.id);
      expect(await releaseAt(DEC, DEC_RELEASE)).toEqual({ released: 1, skipped: 0 });

      t.clock.set("2026-12-10T12:00:00.000Z");
      if (afterRelease === "form") {
        expect((await lookupLink(t.ctx, reporter.request.token)).status).toBe("expired");
        expect(await fileSafetyReport(t.ctx, reporter.request.token, {}, { category: "felt_unsafe" })).toEqual({ ok: true });
      } else if (afterRelease === "flags") {
        await t.ctx.db
          .update(responses)
          .set({ excludedReason: "safety", safetyFlag: true, completedAt: null, hasContent: false })
          .where(eq(responses.id, reporter.response.id));
      }

      for (let i = 0; i < 3; i += 1) await answer(t.ctx, user.id, [FUN], { linkCreatedAt: DEC_LINK, completedAt: DEC_DONE });
      await makeUnansweredLink(t.ctx, user.id, DEC_LINK);
      expect(await releaseAt(JAN, JAN_RELEASE)).toEqual({ released: 1, skipped: 0 });

      return {
        allTime: await getAllTimeView(t.ctx, user.id),
        reports: (await listReports(t.ctx, user.id)).reports.map((report) => [report.period, report.nResponses]),
        reporter: await responseRow(t.ctx, reporter.response.id),
        reporterItems: (await t.ctx.db.select().from(themeItems).where(eq(themeItems.responseId, reporter.response.id))).length,
        safetyReports: (await t.ctx.db.select().from(safetyReports).where(eq(safetyReports.requestId, reporter.request.id))).length,
      };
    }

    const control = await scenario("nothing");
    expect(control.allTime.allTime).toMatchObject({ nResponses: 6 });
    expect(control.allTime.allTime?.content.sections.works).toEqual([
      expect.objectContaining({ code: EASY.code, count: 3, of: 6 }),
      expect.objectContaining({ code: FUN.code, count: 3, of: 6 }),
    ]);
    expect(control.allTime.allTime?.content.sections.workOn).toEqual([expect.objectContaining({ code: LATE.code, count: 2, of: 6 })]);

    const reported = await scenario("form");
    // Moderation has the report; the released response stays exactly as it was released.
    expect(reported.safetyReports).toBe(1);
    expect(reported.reporter).toMatchObject({
      excludedReason: null,
      safetyFlag: false,
      hasContent: true,
      completedAt: control.reporter!.completedAt,
      turningPointStage: "during",
      reportId: expect.any(String),
    });
    expect(reported.reporterItems).toBe(2);
    expect(reported.allTime).toEqual(control.allTime);
    expect(reported.reports).toEqual(control.reports);

    expect((await scenario("flags")).allTime).toEqual(control.allTime);
  });

  it("removes the view rather than keep one below the thresholds", async () => {
    const user = await makeUser(t.ctx);
    await decemberReport(user.id);
    // The branch is defensive: released responses are frozen (items, turning point and group id), so
    // in production a rebuild always meets the thresholds. Merging their groups directly here is the
    // only way to reach it.
    const released = await t.ctx.db.select({ id: responses.id }).from(responses).where(eq(responses.userId, user.id));
    await groupResponses(t.ctx, released.map((row) => row.id));

    expect(await rebuildAllTimeView(t.ctx, user.id)).toBeNull();
    expect(await t.ctx.db.select().from(allTimeViews).where(eq(allTimeViews.userId, user.id))).toEqual([]);
    expect(await getAllTimeView(t.ctx, user.id)).toEqual({ allTime: null });
  });
});
