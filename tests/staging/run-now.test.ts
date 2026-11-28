import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { addDays, MINUTE_MS } from "@/server/clock";
import { jobs, reports, requests } from "@/server/db/schema";
import { listOutboxEmails } from "@/server/email/outbox";
import { jobHandlers, type JobHandler } from "@/server/jobs/handlers";
import { enqueueJob } from "@/server/jobs/queue";
import { jumpTestClock, runDueWorkNow, RUN_NOW_LIMITS } from "@/server/staging";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { makeDate, makeRequest, makeUser } from "../helpers/fixtures";
import { answer, EASY, FUN, makeUnansweredLink, NOV_DONE, NOV_LINK, reportRow, WORK_TALK } from "../reports/support";

/**
 * "Run background jobs now", and the run after every jump: a cron tick's work, repeated until nothing
 * is due, within the route's time limit. A jump to the release instant releases the month's reports.
 */

const REAL_NOW = "2026-11-20T10:00:00.000Z";

let t: StagingTestContext;
beforeAll(async () => {
  t = await createStagingTestContext({ now: REAL_NOW });
});
beforeEach(async () => {
  await t.reset(REAL_NOW);
});
afterAll(async () => {
  await t.close();
});

describe("running due work now", () => {
  it("does a cron tick's work at once (a week-old link expires), then stops when nothing more is due", async () => {
    const user = await makeUser(t.ctx);
    const date = await makeDate(t.ctx, user.id, { outcome: "no" });
    const link = await makeRequest(t.ctx, date, { createdAt: addDays(t.ctx.clock.now(), -8) });

    const ran = await runDueWorkNow(t.ctx);
    expect(ran).toEqual({ scheduled: 3, claimed: 3, done: 3, retried: 0, failed: 0, deferred: 0 });
    const [stored] = await t.ctx.db.select({ status: requests.status }).from(requests).where(eq(requests.id, link.id));
    expect(stored?.status).toBe("expired");

    expect(await runDueWorkNow(t.ctx)).toEqual({ scheduled: 0, claimed: 0, done: 0, retried: 0, failed: 0, deferred: 0 });
  });

  it("releases a month's report when the clock jumps to its release, and sends the email in the same run", async () => {
    const user = await makeUser(t.ctx, { email: "pretend-requester@example.com" });
    await answer(t.ctx, user.id, [EASY, WORK_TALK]);
    await answer(t.ctx, user.id, [EASY, FUN]);
    await answer(t.ctx, user.id, [FUN, WORK_TALK]);
    await makeUnansweredLink(t.ctx, user.id, NOV_LINK);
    expect(NOV_DONE.getTime()).toBeLessThan(t.ctx.clock.now().getTime());

    const { clock, ran } = await jumpTestClock(t.ctx, { jump: "next_release" });
    expect(clock.now).toBe("2026-12-01T15:01:00.000Z");
    expect(ran.failed).toBe(0);
    const report = await reportRow(t.ctx, user.id, "2026-12");
    expect(report).toMatchObject({ nResponses: 3, releasedAt: new Date("2026-12-01T15:01:00.000Z") });
    const [email] = await listOutboxEmails(t.ctx);
    expect(email).toMatchObject({ to: "pretend-requester@example.com", subject: "Your December report is ready" });
    expect(email!.text).toContain(`/reports/${report!.id}`);
    expect((await t.ctx.db.select({ kind: jobs.kind, status: jobs.status }).from(jobs)).filter((job) => job.status !== "done")).toEqual([]);
  });

  it("holds back what the rules hold back: an answer finished under 7 days before the release waits a month", async () => {
    const user = await makeUser(t.ctx);
    const late = addDays(new Date("2026-12-01T15:00:00.000Z"), -6);
    for (const items of [[EASY, WORK_TALK], [EASY, FUN], [FUN, WORK_TALK]]) await answer(t.ctx, user.id, items, { completedAt: late });
    await makeUnansweredLink(t.ctx, user.id, NOV_LINK);

    await jumpTestClock(t.ctx, { jump: "next_release" });
    expect(await t.ctx.db.select().from(reports)).toEqual([]);
    await jumpTestClock(t.ctx, { jump: "next_release" });
    expect(await reportRow(t.ctx, user.id, "2027-01")).toMatchObject({ nResponses: 3 });
  });

  it("stops taking jobs once its time is up, and leaves the rest for the next tick", async () => {
    // Each of these jobs takes 25 seconds of the clock's time.
    const slow: JobHandler = {
      async run() {
        t.clock.advance(25_000);
      },
    };
    for (let i = 0; i < 3; i += 1) {
      await enqueueJob(t.ctx, { kind: "send_report_ready", payload: { reportId: "00000000-0000-4000-8000-00000000000" + i }, runAt: new Date(t.ctx.clock.now().getTime() - MINUTE_MS) });
    }
    const ran = await runDueWorkNow(t.ctx, { handlers: { ...jobHandlers, send_report_ready: slow } });
    expect(ran.claimed).toBe(2);
    expect(2 * 25_000).toBeGreaterThanOrEqual(RUN_NOW_LIMITS.maxMs);
    const queued = await t.ctx.db.select({ kind: jobs.kind }).from(jobs).where(eq(jobs.status, "queued"));
    expect(queued.filter((job) => job.kind === "send_report_ready")).toHaveLength(1);
  });
});

describe("running due work now anywhere else", () => {
  let other: TestContext;
  beforeAll(async () => {
    other = await createTestContext();
  });
  afterAll(async () => {
    await other.close();
  });

  it("is refused, as if it didn't exist", async () => {
    await expect(runDueWorkNow(other.ctx)).rejects.toMatchObject({ code: "not_found" });
    await expect(jumpTestClock(other.ctx, { jump: "one_day" })).rejects.toMatchObject({ code: "not_found" });
    expect(await other.ctx.db.select().from(jobs)).toEqual([]);
  });
});
