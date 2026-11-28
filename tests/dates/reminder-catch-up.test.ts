import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import type { CreateDateBody } from "@/lib/contracts";
import { NO_REPLY_REMINDER_CATCH_UP_DAYS } from "@/lib/domain";
import { MINUTE_MS } from "@/server/clock";
import { queueNoReplyReminders } from "@/server/dates/reminders";
import { createDate, updateDate } from "@/server/dates/service";
import { jobs } from "@/server/db/schema";
import { runDueJobs } from "@/server/jobs/runner";
import { scheduleDueWork } from "@/server/jobs/scheduler";
import { createTestContext, type TestContext } from "../helpers/context";
import { dateRow, makeRequester, resetTestState, type Requester } from "./support";

/**
 * The no-reply reminder through the real scheduler and job runner, when a daily run doesn't get it
 * out (spec: Notifications > No-reply reminder): the next run tries again, up to
 * NO_REPLY_REMINDER_CATCH_UP_DAYS after the day it came due and never later, and the requester gets
 * at most one email whatever happened to the jobs.
 */

/** Nov 20, 12:00 in Los Angeles. */
const NOW = "2026-11-20T20:00:00.000Z";

describe("the no-reply reminder's catch-up", () => {
  let t: TestContext;
  let la: Requester;

  beforeAll(async () => {
    t = await createTestContext({ now: NOW });
  });
  beforeEach(async () => {
    await resetTestState(t, NOW);
    la = await makeRequester(t.ctx, { timeZone: "America/Los_Angeles" });
  });
  afterAll(async () => {
    await t.close();
  });

  /** Logs "No reply yet", asked today unless given (Nov 20 in Los Angeles: the offer opens Nov 27). */
  const logWaiting = (owner: Requester, extra: Partial<CreateDateBody> = {}) =>
    createDate(t.ctx, owner, { label: "Sam from salsa", dateOfDate: "2026-11-18", metVia: "dance_or_class", outcome: "waiting", ...extra });

  /**
   * The day's run as production does it: at 15:00 UTC the scheduler queues daily maintenance, then the
   * worker runs it and the reminder jobs it queued.
   */
  async function dailyRun(day: string): Promise<void> {
    t.clock.set(`${day}T15:00:00.000Z`);
    await scheduleDueWork(t.ctx);
    await runDueJobs(t.ctx, { limit: 100 });
  }

  /** The worker going on through a failing job's retries (backoff 30 s, 2, 8 and 32 minutes): five attempts in all. */
  async function runRetries(): Promise<void> {
    for (let retry = 0; retry < 4; retry += 1) {
      t.clock.advance(40 * MINUTE_MS);
      await runDueJobs(t.ctx);
    }
  }

  /** Every email fails to send until the returned function is called. */
  function emailOutage(): () => void {
    const send = vi.spyOn(t.email, "send").mockRejectedValue(new Error("provider down"));
    return () => send.mockRestore();
  }

  const reminderEmails = () => t.email.sent.filter((e) => e.tag === "no_reply_reminder");
  const reminderJobs = () =>
    t.ctx.db
      .select({ dedupeKey: jobs.dedupeKey, status: jobs.status, attempts: jobs.attempts })
      .from(jobs)
      .where(eq(jobs.kind, "send_no_reply_reminder"))
      .orderBy(asc(jobs.createdAt));
  const skipReasons = () => t.logger.entries.filter((e) => e.event === "no_reply_reminder_skipped").map((e) => e.fields.reason);

  it("sends it on the next day's run when the email provider was down for the whole run it came due on", async () => {
    const date = await logWaiting(la);

    const outageOver = emailOutage();
    await dailyRun("2026-11-27"); // 07:00 on Nov 27 in Los Angeles: the offer has opened
    await runRetries();
    outageOver();
    expect(await reminderJobs()).toEqual([{ dedupeKey: `reminder:${date.id}:2026-11-27`, status: "failed", attempts: 5 }]);
    expect(reminderEmails()).toEqual([]);

    // The failed job holds back only its own run.
    await dailyRun("2026-11-28");
    expect(reminderEmails()).toEqual([expect.objectContaining({ to: la.email, subject: "Still no reply?" })]);
    expect(reminderEmails()[0]!.text).toContain(`/dates/${date.id}`);
    expect((await dateRow(t.ctx, date.id))!.reminderSentAt).toEqual(new Date("2026-11-28T15:00:00.000Z"));

    for (const day of ["2026-11-29", "2026-11-30", "2026-12-15"]) await dailyRun(day);
    expect(reminderEmails()).toHaveLength(1);
    expect(await reminderJobs()).toEqual([
      { dedupeKey: `reminder:${date.id}:2026-11-27`, status: "failed", attempts: 5 },
      { dedupeKey: `reminder:${date.id}:2026-11-28`, status: "done", attempts: 1 },
    ]);
  });

  it("never sends it once the catch-up days are over, even when the failed jobs are long gone", async () => {
    const date = await logWaiting(la);

    // The day the offer opened and every catch-up day after it, each run's job failing for good.
    const windowDays = ["2026-11-27", "2026-11-28", "2026-11-29"];
    expect(windowDays).toHaveLength(1 + NO_REPLY_REMINDER_CATCH_UP_DAYS);
    const outageOver = emailOutage();
    for (const day of windowDays) {
      await dailyRun(day);
      await runRetries();
    }
    outageOver();
    expect((await reminderJobs()).map((job) => job.dedupeKey)).toEqual(windowDays.map((day) => `reminder:${date.id}:${day}`));

    // Nov 30 in Los Angeles is a day past the window: "It's been a week" would come too late, then or ever.
    for (const day of ["2026-11-30", "2026-12-01", "2026-12-15"]) await dailyRun(day);
    // Weeks later the failed jobs' rows are purged, so no key holds anything back.
    await t.ctx.db.delete(jobs).where(eq(jobs.kind, "send_no_reply_reminder"));
    for (const day of ["2027-01-13", "2027-01-14"]) await dailyRun(day);

    expect(reminderEmails()).toEqual([]);
    expect(await reminderJobs()).toEqual([]);
    expect((await dateRow(t.ctx, date.id))!.reminderSentAt).toBeNull();
  });

  it("sends it on the new due day when the day asked moves later between queueing and sending", async () => {
    const date = await logWaiting(la);
    t.clock.set("2026-11-27T15:00:00.000Z");
    expect(await queueNoReplyReminders(t.ctx)).toBe(1); // the Nov 27 run's reminder step
    await updateDate(t.ctx, la, date.id, { askedOn: "2026-11-22" }); // before its job runs: the offer now opens Nov 29
    await runDueJobs(t.ctx);
    expect(skipReasons()).toEqual(["not_due"]);

    await dailyRun("2026-11-28");
    expect(reminderEmails()).toEqual([]);
    await dailyRun("2026-11-29");
    expect(reminderEmails().map((e) => e.text)).toEqual([expect.stringContaining(`/dates/${date.id}`)]);
    await dailyRun("2026-11-30");
    expect(reminderEmails()).toHaveLength(1);
    expect(await reminderJobs()).toEqual([
      { dedupeKey: `reminder:${date.id}:2026-11-27`, status: "done", attempts: 1 },
      { dedupeKey: `reminder:${date.id}:2026-11-29`, status: "done", attempts: 1 },
    ]);
  });

  it("sends one email when an earlier run's job and the next run's job for the date both run", async () => {
    const date = await logWaiting(la);
    t.clock.set("2026-11-27T15:00:00.000Z");
    expect(await queueNoReplyReminders(t.ctx)).toBe(1);
    // The worker is stuck until the next day's run has queued its own job for the date.
    t.clock.set("2026-11-28T15:00:00.000Z");
    expect(await queueNoReplyReminders(t.ctx)).toBe(1);

    expect(await runDueJobs(t.ctx)).toMatchObject({ claimed: 2, done: 2 });
    expect(reminderEmails()).toHaveLength(1);
    expect(skipReasons()).toEqual(["already_sent"]);
    expect((await dateRow(t.ctx, date.id))!.reminderSentAt).toEqual(new Date("2026-11-28T15:00:00.000Z"));
  });

  describe("checks the window again when the job runs, by the requester's midnight", () => {
    it.each([
      ["2026-11-30T07:59:59.999Z", 1], // 23:59:59.999 on Nov 29 in Los Angeles: still the last catch-up day
      ["2026-11-30T08:00:00.000Z", 0], // midnight: Nov 30, a day too late
    ])("a job the last day's run queued, run by a worker catching up at %s, sends %i email", async (runAt, emails) => {
      const date = await logWaiting(la);
      t.clock.set("2026-11-29T15:00:00.000Z");
      expect(await queueNoReplyReminders(t.ctx)).toBe(1);

      t.clock.set(runAt);
      expect(await runDueJobs(t.ctx)).toMatchObject({ claimed: 1, done: 1 });

      expect(reminderEmails()).toHaveLength(emails);
      expect(skipReasons()).toEqual(emails === 1 ? [] : ["too_late"]);
      expect((await dateRow(t.ctx, date.id))!.reminderSentAt).toEqual(emails === 1 ? new Date(runAt) : null);
    });

    // Eucla is UTC+8:45, so the 15:00 UTC run comes at 23:45 there and its retries run into the next day.
    it.each([
      ["2026-11-29T15:14:59.999Z", 1], // 23:59:59.999 on Nov 29 in Eucla: still the last catch-up day
      ["2026-11-29T15:15:00.000Z", 0], // midnight there: Nov 30, a day too late
    ])("a retry of the last day's job in Eucla, run at %s, sends %i email", async (retryAt, emails) => {
      const eucla = await makeRequester(t.ctx, { timeZone: "Australia/Eucla" });
      await logWaiting(eucla, { askedOn: "2026-11-20" }); // the offer opened Nov 27 there; Nov 29 is the last catch-up day
      const outageOver = emailOutage();
      await dailyRun("2026-11-29");
      outageOver();
      expect(reminderEmails()).toEqual([]);

      t.clock.set(retryAt);
      expect(await runDueJobs(t.ctx)).toMatchObject({ claimed: 1, done: 1 });

      expect(reminderEmails()).toHaveLength(emails);
      expect(skipReasons()).toEqual(emails === 1 ? [] : ["too_late"]);
    });
  });

  // Tokyo is UTC+9 all year, so every 15:00 UTC run starts a new day there.
  it.each([
    [2, 1], // the Nov 28 UTC run comes at 00:00 on Nov 29 there: the last catch-up day
    [3, 0], // the Nov 29 UTC run starts Nov 30 there: a day too late
  ])("in Tokyo, where the run comes at midnight, after %i failed runs it sends %i email", async (failedRuns, emails) => {
    const tokyo = await makeRequester(t.ctx, { timeZone: "Asia/Tokyo" });
    // The offer opens at 00:00 on Nov 27 in Tokyo, which is the Nov 26 run at 15:00 UTC.
    const date = await logWaiting(tokyo, { askedOn: "2026-11-20" });
    const runs = ["2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29"];

    const outageOver = emailOutage();
    for (const day of runs.slice(0, failedRuns)) {
      await dailyRun(day);
      await runRetries();
    }
    outageOver();
    for (const day of runs.slice(failedRuns)) await dailyRun(day);

    expect(reminderEmails()).toHaveLength(emails);
    expect((await dateRow(t.ctx, date.id))!.reminderSentAt).toEqual(emails === 1 ? new Date(`${runs[failedRuns]}T15:00:00.000Z`) : null);
  });

  it.each([
    ["Pacific/Kiritimati", "2026-11-21", "2026-11-30T10:00:00.000Z"], // UTC+14: its Nov 30 ends at 10:00 UTC
    ["Etc/GMT+12", "2026-11-20", "2026-11-30T12:00:00.000Z"], // UTC-12: its Nov 29 ends at 12:00 UTC on Nov 30
  ])("in %s, queues a date asked on %s until its last catch-up day ends at %s", async (timeZone, askedOn, windowEnd) => {
    const owner = await makeRequester(t.ctx, { timeZone });
    await logWaiting(owner, { askedOn });

    t.clock.set(windowEnd);
    expect(await queueNoReplyReminders(t.ctx)).toBe(0);
    t.clock.set(new Date(new Date(windowEnd).getTime() - 1));
    expect(await queueNoReplyReminders(t.ctx)).toBe(1);
    expect(await runDueJobs(t.ctx)).toMatchObject({ claimed: 1, done: 1 });

    expect(reminderEmails().map((e) => e.to)).toEqual([owner.email]);
  });
});
