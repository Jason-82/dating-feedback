import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ReportContent } from "@/lib/contracts";
import { interviews, jobs, reports, responses, safetyReports, users } from "@/server/db/schema";
import { eligibilityCutoff, releaseInstant } from "@/server/reports/periods";
import { loadEligiblePoolResponses } from "@/server/reports/pooling";
import { releaseMonthlyReports, sendReportReadyEmail } from "@/server/reports/release";
import { renderReportText } from "@/server/reports/render";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeResponse, makeUser, type ItemSpec } from "../helpers/fixtures";
import {
  answer,
  DEC,
  DEC_CUTOFF,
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
  NOV_DONE,
  reportRow,
  resetDatabase,
  responseRow,
  WORK_TALK,
} from "./support";

const LATE: ItemSpec = { code: "planning.late", polarity: "negative" };

describe("monthly release", () => {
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

  function contentOf(row: { content: unknown } | undefined): ReportContent {
    if (!row) throw new Error("expected a report");
    return ReportContent.parse(row.content);
  }

  /** Three answered links plus one nobody answered, so the "everyone answered" guard passes. */
  async function threeOfFour(userId: string, items: ItemSpec[] = [EASY]) {
    const answered = [];
    for (let i = 0; i < 3; i += 1) answered.push(await answer(t.ctx, userId, items));
    await makeUnansweredLink(t.ctx, userId);
    return answered;
  }

  describe("acceptance criteria", () => {
    it("2 responses produce no report", async () => {
      const user = await makeUser(t.ctx);
      const first = await answer(t.ctx, user.id, [EASY]);
      const second = await answer(t.ctx, user.id, [EASY]);
      await makeUnansweredLink(t.ctx, user.id);
      await makeUnansweredLink(t.ctx, user.id);

      expect(await releaseAt(DEC, DEC_RELEASE)).toEqual({ released: 0, skipped: 1 });
      expect(await reportRow(t.ctx, user.id, DEC)).toBeUndefined();
      expect((await responseRow(t.ctx, first.response.id))?.reportId).toBeNull();
      expect((await responseRow(t.ctx, second.response.id))?.reportId).toBeNull();
    });

    it("a code from 1 responder is hidden", async () => {
      const user = await makeUser(t.ctx);
      await answer(t.ctx, user.id, [EASY, WORK_TALK]);
      await answer(t.ctx, user.id, [EASY]);
      await answer(t.ctx, user.id, [EASY]);
      await makeUnansweredLink(t.ctx, user.id);

      expect(await releaseAt(DEC, DEC_RELEASE)).toEqual({ released: 1, skipped: 0 });
      const content = contentOf(await reportRow(t.ctx, user.id, DEC));
      expect(content.sections.works).toEqual([expect.objectContaining({ code: EASY.code, count: 3, of: 3 })]);
      expect(content.sections.workOn).toEqual([]);
      expect(JSON.stringify(content)).not.toContain(WORK_TALK.code);
      expect(content.notShown).toEqual({ total: 1, fixable: 1, fit: 0 });
    });

    it("a 6-day-old response waits for the next month", async () => {
      const user = await makeUser(t.ctx);
      for (let i = 0; i < 3; i += 1) await answer(t.ctx, user.id, [EASY]);
      // Completed 6 days before December's release instant: too young for December.
      const young = await answer(t.ctx, user.id, [FUN], {
        linkCreatedAt: new Date("2026-11-20T12:00:00.000Z"),
        completedAt: new Date("2026-11-25T15:00:00.000Z"),
      });
      await makeUnansweredLink(t.ctx, user.id);

      expect(await releaseAt(DEC, DEC_RELEASE)).toEqual({ released: 1, skipped: 0 });
      expect((await reportRow(t.ctx, user.id, DEC))?.nResponses).toBe(3);
      expect((await responseRow(t.ctx, young.response.id))?.reportId).toBeNull();

      // Two more answers during December: the waiting response goes out with them in January.
      await answer(t.ctx, user.id, [FUN], { linkCreatedAt: DEC_LINK, completedAt: DEC_DONE });
      await answer(t.ctx, user.id, [FUN], { linkCreatedAt: DEC_LINK, completedAt: DEC_DONE });
      expect(await releaseAt(JAN, JAN_RELEASE)).toEqual({ released: 1, skipped: 0 });
      const january = await reportRow(t.ctx, user.id, JAN);
      expect(january?.nResponses).toBe(3);
      expect((await responseRow(t.ctx, young.response.id))?.reportId).toBe(january?.id);
      expect(contentOf(january).sections.works).toEqual([expect.objectContaining({ code: FUN.code, count: 3, of: 3 })]);
    });

    it("a code one responder raised in both the quick option and the interview counts once", async () => {
      const both: ItemSpec[] = [WORK_TALK, { ...WORK_TALK, source: "interview", stage: "during" }];
      const alone = await makeUser(t.ctx);
      await answer(t.ctx, alone.id, [...both, EASY]);
      await answer(t.ctx, alone.id, [EASY]);
      await answer(t.ctx, alone.id, [EASY]);
      await makeUnansweredLink(t.ctx, alone.id);
      const withAnother = await makeUser(t.ctx);
      await answer(t.ctx, withAnother.id, [...both, EASY]);
      await answer(t.ctx, withAnother.id, [WORK_TALK]);
      await answer(t.ctx, withAnother.id, [EASY]);
      await makeUnansweredLink(t.ctx, withAnother.id);

      expect(await releaseAt(DEC, DEC_RELEASE)).toEqual({ released: 2, skipped: 0 });
      // Raised twice by one responder: still one responder, so hidden, and one hidden comment.
      const aloneContent = contentOf(await reportRow(t.ctx, alone.id, DEC));
      expect(aloneContent.sections.workOn).toEqual([]);
      expect(aloneContent.notShown).toEqual({ total: 1, fixable: 1, fit: 0 });
      // With a second responder it shows as 2 of 3, not 3 of 3.
      const pairedContent = contentOf(await reportRow(t.ctx, withAnother.id, DEC));
      expect(pairedContent.sections.workOn).toEqual([expect.objectContaining({ code: WORK_TALK.code, count: 2, of: 3 })]);
    });

    it("3 links and 3 responses produce no report; 4 links and 3 responses do", async () => {
      const everyoneAnswered = await makeUser(t.ctx);
      for (let i = 0; i < 3; i += 1) await answer(t.ctx, everyoneAnswered.id, [EASY]);
      const oneDidNot = await makeUser(t.ctx);
      await threeOfFour(oneDidNot.id);

      expect(await releaseAt(DEC, DEC_RELEASE)).toEqual({ released: 1, skipped: 1 });
      expect(await reportRow(t.ctx, everyoneAnswered.id, DEC)).toBeUndefined();
      expect((await reportRow(t.ctx, oneDidNot.id, DEC))?.nResponses).toBe(3);
    });

    it("a code raised by 2 responders, one with stage during and one from a quick tap, shows no stage", async () => {
      const user = await makeUser(t.ctx);
      await answer(t.ctx, user.id, [{ ...WORK_TALK, source: "interview", stage: "during" }]);
      await answer(t.ctx, user.id, [WORK_TALK]);
      await answer(t.ctx, user.id, [EASY]);
      await makeUnansweredLink(t.ctx, user.id);

      await releaseAt(DEC, DEC_RELEASE);
      const content = contentOf(await reportRow(t.ctx, user.id, DEC));
      expect(content.sections.workOn).toEqual([
        expect.objectContaining({ code: WORK_TALK.code, count: 2, of: 3, stage: null, stageLabel: null }),
      ]);
      expect(renderReportText(content)).toContain("\n  Talked about work a lot (2 of 3), fixable");
    });
  });

  describe("the everyone-answered guard", () => {
    it("counts withdrawn links and links made up to the cutoff, but not wrong-person links or later links", async () => {
      const withWrongPerson = await makeUser(t.ctx);
      for (let i = 0; i < 3; i += 1) await answer(t.ctx, withWrongPerson.id, [EASY]);
      await makeUnansweredLink(t.ctx, withWrongPerson.id, undefined, "wrong_person");

      const withDeletedDate = await makeUser(t.ctx);
      for (let i = 0; i < 3; i += 1) await answer(t.ctx, withDeletedDate.id, [EASY]);
      const deleted = await makeUnansweredLink(t.ctx, withDeletedDate.id);
      await deleteDateLikeTheDatesModule(t.ctx, deleted.dateId);

      const withLinkAtCutoff = await makeUser(t.ctx);
      for (let i = 0; i < 3; i += 1) await answer(t.ctx, withLinkAtCutoff.id, [EASY]);
      await makeUnansweredLink(t.ctx, withLinkAtCutoff.id, DEC_CUTOFF);

      const withLinkAfterCutoff = await makeUser(t.ctx);
      for (let i = 0; i < 3; i += 1) await answer(t.ctx, withLinkAfterCutoff.id, [EASY]);
      await makeUnansweredLink(t.ctx, withLinkAfterCutoff.id, new Date(DEC_CUTOFF.getTime() + 1));

      expect(await releaseAt(DEC, DEC_RELEASE)).toEqual({ released: 2, skipped: 2 });
      expect(await reportRow(t.ctx, withWrongPerson.id, DEC)).toBeUndefined();
      expect(await reportRow(t.ctx, withDeletedDate.id, DEC)).toBeDefined();
      expect(await reportRow(t.ctx, withLinkAtCutoff.id, DEC)).toBeDefined();
      expect(await reportRow(t.ctx, withLinkAfterCutoff.id, DEC)).toBeUndefined();
    });

    it("doesn't count links already answered into an earlier report", async () => {
      const user = await makeUser(t.ctx);
      const december = [];
      for (let i = 0; i < 4; i += 1) december.push(await answer(t.ctx, user.id, [EASY]));
      // Two of December's four answers came from one browser: 3 responders, 4 links.
      await groupResponses(t.ctx, [december[2]!.response.id, december[3]!.response.id]);
      expect(await releaseAt(DEC, DEC_RELEASE)).toEqual({ released: 1, skipped: 0 });

      // January's 3 responders answered every link still open, so January is held.
      for (let i = 0; i < 3; i += 1) await answer(t.ctx, user.id, [FUN], { linkCreatedAt: DEC_LINK, completedAt: DEC_DONE });
      expect(await releaseAt(JAN, JAN_RELEASE)).toEqual({ released: 0, skipped: 1 });
    });
  });

  describe("who counts", () => {
    it("counts grouped responses as one responder", async () => {
      const user = await makeUser(t.ctx);
      const a = await answer(t.ctx, user.id, [EASY, LATE]);
      const b = await answer(t.ctx, user.id, [EASY, LATE, FUN]);
      await answer(t.ctx, user.id, [EASY, FUN]);
      await answer(t.ctx, user.id, [EASY]);
      await groupResponses(t.ctx, [a.response.id, b.response.id]);

      // 3 responders behind 4 links: released, and N is 3.
      expect(await releaseAt(DEC, DEC_RELEASE)).toEqual({ released: 1, skipped: 0 });
      const row = await reportRow(t.ctx, user.id, DEC);
      expect(row?.nResponses).toBe(3);
      const content = contentOf(row);
      expect(content.sections.works).toEqual([
        expect.objectContaining({ code: EASY.code, count: 3, of: 3 }),
        expect.objectContaining({ code: FUN.code, count: 2, of: 3 }),
      ]);
      // Only the grouped responder mentioned arriving late (twice): hidden.
      expect(content.sections.workOn).toEqual([]);
      expect(content.notShown).toEqual({ total: 1, fixable: 1, fit: 0 });
      // Both grouped responses were used, so neither waits for a later report.
      expect((await responseRow(t.ctx, a.response.id))?.reportId).toBe(row?.id);
      expect((await responseRow(t.ctx, b.response.id))?.reportId).toBe(row?.id);
    });

    it("never counts shadows, excluded responses, flagged ones or ones behind a safety report", async () => {
      const user = await makeUser(t.ctx);
      for (let i = 0; i < 2; i += 1) await answer(t.ctx, user.id, [EASY]);
      // A link answered on two devices: the second device's answers are a shadow beside the pooled response.
      const sharedLink = await makeUnansweredLink(t.ctx, user.id);
      const shadowBeside = await makeResponse(t.ctx, sharedLink, { items: [FUN], completedAt: NOV_DONE });
      await t.ctx.db.update(responses).set({ isShadow: true }).where(eq(responses.id, shadowBeside.id));
      await makeResponse(t.ctx, sharedLink, { items: [EASY], completedAt: NOV_DONE });

      // Every one of these raised positive.fun; if any two counted, it would show.
      const bad = [
        await answer(t.ctx, user.id, [FUN], { excludedReason: "safety", safetyFlag: true }),
        await answer(t.ctx, user.id, [FUN], { excludedReason: "self_harm" }),
        await answer(t.ctx, user.id, [FUN], { excludedReason: "minor", minorFlag: true }),
        await answer(t.ctx, user.id, [FUN], { safetyFlag: true }),
        await answer(t.ctx, user.id, [FUN], { minorFlag: true }),
      ];
      // A flagged interview keeps its response out even if the response itself wasn't marked.
      const flaggedInterview = await answer(t.ctx, user.id, [{ ...FUN, source: "interview" }]);
      await t.ctx.db.update(interviews).set({ selfHarmFlag: true }).where(eq(interviews.responseId, flaggedInterview.response.id));
      bad.push(flaggedInterview);
      // A safety report sent through the link keeps its response out, even if nothing marked the response.
      const reported = await answer(t.ctx, user.id, [FUN]);
      await t.ctx.db.insert(safetyReports).values({
        id: randomUUID(),
        requestId: reported.request.id,
        userId: user.id,
        source: "form",
        category: "felt_unsafe",
        createdAt: t.clock.now(),
        contentPurgeAfter: new Date("2027-02-01T00:00:00.000Z"),
      });
      bad.push(reported);
      // A shadow on a link with no pooled response (the first device's answers were deleted).
      const shadowOnly = await answer(t.ctx, user.id, [FUN]);
      await t.ctx.db.update(responses).set({ isShadow: true }).where(eq(responses.id, shadowOnly.response.id));
      bad.push(shadowOnly);

      expect(await releaseAt(DEC, DEC_RELEASE)).toEqual({ released: 1, skipped: 0 });
      const row = await reportRow(t.ctx, user.id, DEC);
      expect(row?.nResponses).toBe(3);
      const content = contentOf(row);
      expect(content.sections.works).toEqual([expect.objectContaining({ code: EASY.code, count: 3, of: 3 })]);
      expect(JSON.stringify(content)).not.toContain(FUN.code);
      expect(content.notShown.total).toBe(0);
      const untouched = [shadowBeside.id, ...bad.map((response) => response.response.id)];
      for (const id of untouched) expect((await responseRow(t.ctx, id))?.reportId).toBeNull();
    });

    it("doesn't count a response without theme items", async () => {
      const user = await makeUser(t.ctx);
      await answer(t.ctx, user.id, [EASY]);
      await answer(t.ctx, user.id, [EASY]);
      const empty = await answer(t.ctx, user.id, [], { turningPointStage: "during", hasContent: true });
      await makeUnansweredLink(t.ctx, user.id);

      expect(await releaseAt(DEC, DEC_RELEASE)).toEqual({ released: 0, skipped: 1 });
      expect((await responseRow(t.ctx, empty.response.id))?.reportId).toBeNull();
    });

    it("loads eligible responses in completion order, with the group id as the identity", async () => {
      const user = await makeUser(t.ctx);
      const later = await answer(t.ctx, user.id, [EASY, { ...WORK_TALK, source: "interview", stage: "during", kind: "fit" }], {
        completedAt: new Date("2026-11-12T00:00:00.000Z"),
        turningPointStage: "during",
      });
      const earlier = await answer(t.ctx, user.id, [FUN], { completedAt: new Date("2026-11-08T00:00:00.000Z") });
      const groupId = await groupResponses(t.ctx, [later.response.id]);
      await answer(t.ctx, user.id, [FUN], { completedAt: new Date("2026-11-30T00:00:00.000Z") }); // too young for December
      const elsewhere = await makeUser(t.ctx);
      await answer(t.ctx, elsewhere.id, [FUN]);

      const pool = await loadEligiblePoolResponses(t.ctx, user.id, DEC);
      expect(pool.map((response) => response.responseId)).toEqual([earlier.response.id, later.response.id]);
      expect(pool[0]).toEqual({
        responseId: earlier.response.id,
        requestId: earlier.request.id,
        identity: earlier.response.id,
        turningPointStage: null,
        items: [{ code: FUN.code, polarity: "positive", kind: "fixable", stage: "unspecified", source: "quick" }],
      });
      expect(pool[1]).toMatchObject({ requestId: later.request.id, identity: groupId, turningPointStage: "during" });
      expect(pool[1]?.items).toHaveLength(2);
      expect(pool[1]?.items).toEqual(
        expect.arrayContaining([
          { code: EASY.code, polarity: "positive", kind: "fixable", stage: "unspecified", source: "quick" },
          { code: WORK_TALK.code, polarity: "negative", kind: "fit", stage: "during", source: "interview" },
        ]),
      );
    });

    it("gives banned requesters no report; suspended requesters still get theirs", async () => {
      const banned = await makeUser(t.ctx, { status: "banned" });
      await threeOfFour(banned.id);
      const suspended = await makeUser(t.ctx, { status: "suspended" });
      await threeOfFour(suspended.id);

      expect(await releaseAt(DEC, DEC_RELEASE)).toEqual({ released: 1, skipped: 1 });
      expect(await reportRow(t.ctx, banned.id, DEC)).toBeUndefined();
      expect(await reportRow(t.ctx, suspended.id, DEC)).toBeDefined();
    });
  });

  describe("timing and idempotency", () => {
    it("the release instant is 15:00 UTC on the 1st", async () => {
      expect(releaseInstant(DEC).toISOString()).toBe("2026-12-01T15:00:00.000Z");
      expect(eligibilityCutoff(DEC).toISOString()).toBe("2026-11-24T15:00:00.000Z");

      const user = await makeUser(t.ctx);
      const onTheCutoff = await answer(t.ctx, user.id, [EASY], { completedAt: DEC_CUTOFF });
      const justAfter = await answer(t.ctx, user.id, [EASY], { completedAt: new Date(DEC_CUTOFF.getTime() + 1) });
      await answer(t.ctx, user.id, [EASY]);
      await answer(t.ctx, user.id, [EASY]);

      // Running early would release responses that aren't yet 7 days old: refused.
      t.clock.set("2026-12-01T14:59:59.999Z");
      await expect(releaseMonthlyReports(t.ctx, DEC)).rejects.toMatchObject({ code: "not_allowed_yet" });
      expect(await reportRow(t.ctx, user.id, DEC)).toBeUndefined();

      expect(await releaseAt(DEC, DEC_RELEASE)).toEqual({ released: 1, skipped: 0 });
      const row = await reportRow(t.ctx, user.id, DEC);
      expect(row?.releasedAt.toISOString()).toBe(DEC_RELEASE);
      expect(row?.nResponses).toBe(3);
      expect((await responseRow(t.ctx, onTheCutoff.response.id))?.reportId).toBe(row?.id);
      expect((await responseRow(t.ctx, justAfter.response.id))?.reportId).toBeNull();
    });

    it("measures the 7 days from the release instant, so a late run releases the same responses", async () => {
      const user = await makeUser(t.ctx);
      await threeOfFour(user.id);
      // Old enough by the time the late run happens, but not at December's release instant.
      const notByTheInstant = await answer(t.ctx, user.id, [EASY], { completedAt: new Date("2026-11-26T12:00:00.000Z") });

      expect(await releaseAt(DEC, "2026-12-09T08:00:00.000Z")).toEqual({ released: 1, skipped: 0 });
      expect((await reportRow(t.ctx, user.id, DEC))?.nResponses).toBe(3);
      expect((await responseRow(t.ctx, notByTheInstant.response.id))?.reportId).toBeNull();
    });

    it("is idempotent: a rerun releases nothing twice", async () => {
      const user = await makeUser(t.ctx);
      await threeOfFour(user.id);
      expect(await releaseAt(DEC, DEC_RELEASE)).toEqual({ released: 1, skipped: 0 });
      const first = await reportRow(t.ctx, user.id, DEC);

      t.clock.set("2026-12-01T16:00:00.000Z");
      expect(await releaseMonthlyReports(t.ctx, DEC)).toEqual({ released: 0, skipped: 0 });

      // A November response whose processing finished only now is eligible for December, but
      // December is already out: it waits for January rather than making a second report.
      const late = await answer(t.ctx, user.id, [EASY]);
      expect(await releaseMonthlyReports(t.ctx, DEC)).toEqual({ released: 0, skipped: 1 });

      const all = await t.ctx.db.select().from(reports).where(eq(reports.userId, user.id));
      expect(all).toEqual([first]);
      expect((await responseRow(t.ctx, late.response.id))?.reportId).toBeNull();
      const readyJobs = await t.ctx.db.select().from(jobs).where(eq(jobs.kind, "send_report_ready"));
      expect(readyJobs).toHaveLength(1);
    });

    it("rolls responses over until a month qualifies", async () => {
      const user = await makeUser(t.ctx);
      const early = [await answer(t.ctx, user.id, [EASY]), await answer(t.ctx, user.id, [EASY])];
      await makeUnansweredLink(t.ctx, user.id);
      expect(await releaseAt(DEC, DEC_RELEASE)).toEqual({ released: 0, skipped: 1 });

      await answer(t.ctx, user.id, [EASY], { linkCreatedAt: DEC_LINK, completedAt: DEC_DONE });
      expect(await releaseAt(JAN, JAN_RELEASE)).toEqual({ released: 1, skipped: 0 });
      const january = await reportRow(t.ctx, user.id, JAN);
      expect(january?.nResponses).toBe(3);
      for (const response of early) expect((await responseRow(t.ctx, response.response.id))?.reportId).toBe(january?.id);
      expect(await reportRow(t.ctx, user.id, DEC)).toBeUndefined();
    });
  });

  describe("privacy of what is stored and logged", () => {
    it("stores no ids, labels, timestamps or anything about a single response in the content", async () => {
      const user = await makeUser(t.ctx);
      const other: ItemSpec = { code: "other.kept_checking_the_time", polarity: "negative", source: "interview", kind: "fixable" };
      const answered = [];
      for (let i = 0; i < 3; i += 1) answered.push(await answer(t.ctx, user.id, [EASY, other], { turningPointStage: "during" }));
      const groupId = await groupResponses(t.ctx, [answered[0]!.response.id]);
      await makeUnansweredLink(t.ctx, user.id);

      await releaseAt(DEC, DEC_RELEASE);
      const json = JSON.stringify((await reportRow(t.ctx, user.id, DEC))?.content);
      for (const { response, request, date } of answered) {
        const ids = [response.id, request.id, date.id, response.interviewId].filter((id): id is string => id !== null);
        for (const id of ids) expect(json).not.toContain(id);
      }
      expect(json).not.toContain(user.id);
      expect(json).not.toContain(groupId);
      expect(json).not.toContain("kept_checking");
      expect(json).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    });

    it("logs only ids and counts", async () => {
      const user = await makeUser(t.ctx, { email: "private-requester@example.com" });
      await threeOfFour(user.id);
      await releaseAt(DEC, DEC_RELEASE);
      const report = await reportRow(t.ctx, user.id, DEC);
      if (!report) throw new Error("expected a report");
      await sendReportReadyEmail(t.ctx, report.id);

      const logged = JSON.stringify(t.logger.entries);
      expect(logged).not.toContain("private-requester@example.com");
      expect(logged).not.toContain("Easy to talk to");
      expect(logged).not.toContain(EASY.code);
      expect(t.logger.entries.find((entry) => entry.event === "monthly_reports_done")?.fields).toEqual({
        period: DEC,
        released: 1,
        not_released: 0,
        failed: 0,
      });
    });
  });

  describe("report-ready email", () => {
    it("queues one email per report and sends only the month and a link", async () => {
      const user = await makeUser(t.ctx, { email: "requester@example.com" });
      await threeOfFour(user.id);
      await releaseAt(DEC, DEC_RELEASE);
      const report = await reportRow(t.ctx, user.id, DEC);
      if (!report) throw new Error("expected a report");

      const readyJobs = await t.ctx.db.select().from(jobs).where(eq(jobs.kind, "send_report_ready"));
      expect(readyJobs).toEqual([
        expect.objectContaining({ payload: { reportId: report.id }, dedupeKey: `report_ready:${report.id}`, status: "queued" }),
      ]);
      expect(readyJobs[0]?.runAt.toISOString()).toBe(DEC_RELEASE);
      expect(t.email.sent).toHaveLength(0);

      await sendReportReadyEmail(t.ctx, report.id);
      expect(t.email.sent).toHaveLength(1);
      const [mail] = t.email.sent;
      expect(mail).toMatchObject({ to: "requester@example.com", tag: "report_ready", subject: "Your December report is ready" });
      expect(mail?.text).toContain(`http://localhost:3000/reports/${report.id}`);
      for (const leak of ["Easy to talk to", EASY.code, "3 of 3", "one-off"]) expect(mail?.text).not.toContain(leak);
    });

    it("sends nothing to a banned requester, or for a report or account that's gone", async () => {
      const user = await makeUser(t.ctx);
      await threeOfFour(user.id);
      await releaseAt(DEC, DEC_RELEASE);
      const report = await reportRow(t.ctx, user.id, DEC);
      if (!report) throw new Error("expected a report");

      await t.ctx.db.update(users).set({ status: "banned" }).where(eq(users.id, user.id));
      await sendReportReadyEmail(t.ctx, report.id);
      await sendReportReadyEmail(t.ctx, randomUUID());
      await sendReportReadyEmail(t.ctx, "not-a-report-id");
      await t.ctx.db.delete(users).where(eq(users.id, user.id));
      await sendReportReadyEmail(t.ctx, report.id);
      expect(t.email.sent).toHaveLength(0);
    });
  });
});
