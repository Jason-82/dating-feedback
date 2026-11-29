import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { addDays, addMs, DAY_MS, MINUTE_MS } from "@/server/clock";
import { jobs, reports, requests, testSettings } from "@/server/db/schema";
import { listOutboxEmails } from "@/server/email/outbox";
import { jobHandlers, type JobHandler, type JobHandlers } from "@/server/jobs/handlers";
import { claimDueJobs, completeJob, enqueueJob, JOB_KINDS } from "@/server/jobs/queue";
import { JOB_TIMEOUT_MS } from "@/server/jobs/runner";
import { CLOCK_OFFSET_CACHE_MS, CLOCK_SETTING_KEY, jumpTestClock, offsetClockOf, runDueWorkNow, RUN_NOW_LIMITS } from "@/server/staging";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { makeDate, makeRequest, makeStaff, makeUser } from "../helpers/fixtures";
import { answer, EASY, FUN, makeUnansweredLink, NOV_DONE, NOV_LINK, reportRow, WORK_TALK } from "../reports/support";
import { secondInstance } from "./support";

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
    // The periodic jobs include November's release, caught up on the first run: nothing to release.
    const november = { period: "2026-11", released: 0, tooFew: 0, held: 0 };
    expect(ran).toEqual({ scheduled: 3, claimed: 3, done: 3, retried: 0, failed: 0, deferred: 0, releases: [november], extractionsPending: 0 });
    const [stored] = await t.ctx.db.select({ status: requests.status }).from(requests).where(eq(requests.id, link.id));
    expect(stored?.status).toBe("expired");

    expect(await runDueWorkNow(t.ctx)).toEqual({ scheduled: 0, claimed: 0, done: 0, retried: 0, failed: 0, deferred: 0, releases: [], extractionsPending: 0 });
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

  describe("says what each monthly release did, in counts across every requester", () => {
    it("a report released", async () => {
      const user = await makeUser(t.ctx);
      for (const items of [[EASY, WORK_TALK], [EASY, FUN], [FUN, WORK_TALK]]) await answer(t.ctx, user.id, items);
      await makeUnansweredLink(t.ctx, user.id, NOV_LINK);
      const { ran } = await jumpTestClock(t.ctx, { jump: "next_release" });
      expect(ran.releases).toEqual([{ period: "2026-12", released: 1, tooFew: 0, held: 0 }]);
      expect(ran.extractionsPending).toBe(0);
    });

    it("too few answers: two people, so they carry over", async () => {
      const user = await makeUser(t.ctx);
      for (const items of [[EASY, WORK_TALK], [EASY, FUN]]) await answer(t.ctx, user.id, items);
      await makeUnansweredLink(t.ctx, user.id, NOV_LINK);
      const { ran } = await jumpTestClock(t.ctx, { jump: "next_release" });
      expect(ran.releases).toEqual([{ period: "2026-12", released: 0, tooFew: 1, held: 0 }]);
    });

    it("enough answers, held because every link that could feed the report was answered", async () => {
      const user = await makeUser(t.ctx);
      for (const items of [[EASY, WORK_TALK], [EASY, FUN], [FUN, WORK_TALK]]) await answer(t.ctx, user.id, items);
      const { ran } = await jumpTestClock(t.ctx, { jump: "next_release" });
      expect(ran.releases).toEqual([{ period: "2026-12", released: 0, tooFew: 0, held: 1 }]);
    });

    it("answers too recent to count: nobody waits on this release, and nothing is said about runs without one", async () => {
      const user = await makeUser(t.ctx);
      const late = addDays(new Date("2026-12-01T15:00:00.000Z"), -6);
      for (const items of [[EASY, WORK_TALK], [EASY, FUN], [FUN, WORK_TALK]]) await answer(t.ctx, user.id, items, { completedAt: late });
      expect((await jumpTestClock(t.ctx, { jump: "next_release" })).ran.releases).toEqual([{ period: "2026-12", released: 0, tooFew: 0, held: 0 }]);
      expect((await jumpTestClock(t.ctx, { jump: "one_day" })).ran.releases).toEqual([]);
    });

    it("an interview still waiting for its themes", async () => {
      const user = await makeUser(t.ctx);
      await answer(t.ctx, user.id, [EASY]);
      await enqueueJob(t.ctx, { kind: "extract_interview", payload: { interviewId: randomUUID() }, runAt: addDays(t.ctx.clock.now(), 60) });
      expect((await runDueWorkNow(t.ctx)).extractionsPending).toBe(1);
    });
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

describe("running due work now, on real time", () => {
  /** Every kind succeeds at once; a test replaces the one it watches. */
  function quickHandlers(): JobHandlers {
    return Object.fromEntries(JOB_KINDS.map((kind) => [kind, { run: async () => {} }])) as unknown as JobHandlers;
  }

  async function queueSignInJobs(count: number, runAt: Date): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      await enqueueJob(t.ctx, { kind: "send_staff_sign_in_link", payload: { staffUserId: randomUUID() }, runAt });
    }
  }

  /** What another instance's jump or reset leaves in Postgres, read by a request on this instance. */
  async function offsetMovedElsewhere(offsetMs: number): Promise<void> {
    await t.ctx.db.delete(testSettings);
    if (offsetMs > 0) await t.ctx.db.insert(testSettings).values({ key: CLOCK_SETTING_KEY, value: { offsetMs } });
    t.clock.advance(CLOCK_OFFSET_CACHE_MS);
    await offsetClockOf(t.ctx).refresh();
  }

  it("stops claiming once its time is up in real time, even when a reset elsewhere moves the test clock back mid-run", async () => {
    // The test clock runs a day ahead, as after a jump; four jobs were queued before it, at real time.
    const realStart = t.clock.now();
    await queueSignInJobs(4, realStart);
    await t.ctx.db.insert(testSettings).values({ key: CLOCK_SETTING_KEY, value: { offsetMs: DAY_MS } });
    offsetClockOf(t.ctx).adopt(DAY_MS);
    let ran = 0;
    const handlers = quickHandlers();
    handlers.send_staff_sign_in_link = {
      async run() {
        ran += 1;
        if (ran === 1) await offsetMovedElsewhere(0);
        t.clock.advance(20_000); // 20 s of real work
      },
    };

    await runDueWorkNow(t.ctx, { handlers });
    // Claimed at 0 s and 21 s of real time; at 41 s its 30 s were up. Measured on the test clock, the
    // reset made the time used a day less than nothing, and it went on claiming past the host's limit.
    expect(ran).toBe(2);
    expect(t.clock.now().getTime() - realStart.getTime()).toBeLessThan(RUN_NOW_LIMITS.deadlineMs);
  });

  it("isn't cut short when a jump elsewhere moves the test clock forward mid-run", async () => {
    await queueSignInJobs(3, addMs(t.clock.now(), -MINUTE_MS));
    let ran = 0;
    const handlers = quickHandlers();
    handlers.send_staff_sign_in_link = {
      async run() {
        ran += 1;
        if (ran === 1) await offsetMovedElsewhere(7 * DAY_MS);
        t.clock.advance(1_000);
      },
    };

    const result = await runDueWorkNow(t.ctx, { handlers });
    expect(ran).toBe(3);
    expect(result).toMatchObject({ retried: 0, failed: 0 });
  });

  it("never takes over a job another instance is still running when the clock jumps, so it runs once", async () => {
    const staff = await makeStaff(t.ctx, { email: "founder@example.com" });
    const { id } = await enqueueJob(t.ctx, { kind: "send_staff_sign_in_link", payload: { staffUserId: staff.id } });
    // Instance A (a cron tick) claims the job and is working on it.
    const [held] = await claimDueJobs(t.ctx, { limit: 1, lockTimeoutMs: JOB_TIMEOUT_MS + MINUTE_MS });

    // Ten real seconds later, the founder's jump lands on instance B, and B runs what came due.
    t.clock.advance(10_000);
    const b = await secondInstance(t);
    const { ran } = await jumpTestClock(b, { jump: "one_day" });
    expect(ran.claimed).toBeGreaterThan(0);
    const [row] = await t.ctx.db.select().from(jobs).where(eq(jobs.id, id));
    expect(row).toMatchObject({ status: "running", attempts: 1 });

    // A finishes: one sign-in link for one request.
    await jobHandlers.send_staff_sign_in_link.run(t.ctx, held!);
    expect(await completeJob(t.ctx, held!)).toBe(true);
    const [done] = await t.ctx.db.select().from(jobs).where(eq(jobs.id, id));
    expect(done).toMatchObject({ status: "done", attempts: 1 });
    expect((await listOutboxEmails(t.ctx)).filter((email) => email.to === "founder@example.com")).toHaveLength(1);
  });

  it("still takes over the job of a runner that really stopped, once its lock is stale in real time", async () => {
    const staff = await makeStaff(t.ctx, { email: "founder@example.com" });
    const { id } = await enqueueJob(t.ctx, { kind: "send_staff_sign_in_link", payload: { staffUserId: staff.id } });
    await claimDueJobs(t.ctx, { limit: 1, lockTimeoutMs: JOB_TIMEOUT_MS + MINUTE_MS });

    // Its runner crashed; seven real minutes later a jump's run takes the job over and finishes it.
    t.clock.advance(7 * MINUTE_MS);
    await jumpTestClock(await secondInstance(t), { jump: "one_day" });
    const [row] = await t.ctx.db.select().from(jobs).where(eq(jobs.id, id));
    expect(row).toMatchObject({ status: "done", attempts: 2 });
    expect((await listOutboxEmails(t.ctx)).filter((email) => email.to === "founder@example.com")).toHaveLength(1);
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
