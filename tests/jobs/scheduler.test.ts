import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asc } from "drizzle-orm";
import { jobs } from "@/server/db/schema";
import { enqueueJob } from "@/server/jobs/queue";
import { isUtcDay, latestMaintenanceDay, latestReleasedPeriod, scheduleDueWork } from "@/server/jobs/scheduler";
import { createTestContext, type TestContext } from "../helpers/context";

describe("scheduler", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset();
  });
  afterAll(async () => {
    await t.close();
  });

  async function keys(): Promise<string[]> {
    const rows = await t.ctx.db.select({ key: jobs.dedupeKey }).from(jobs).orderBy(asc(jobs.dedupeKey));
    return rows.map((row) => row.key ?? "");
  }

  async function scheduleAt(at: string) {
    t.clock.set(at);
    return scheduleDueWork(t.ctx);
  }

  it("enqueues the minute's sweep, the day's maintenance and the period's release, with ids-only payloads", async () => {
    expect(await scheduleAt("2026-11-27T15:04:30.000Z")).toEqual(["sweep_stale_interviews", "daily_maintenance", "monthly_reports"]);
    const rows = await t.ctx.db
      .select({ kind: jobs.kind, key: jobs.dedupeKey, payload: jobs.payload, runAt: jobs.runAt, status: jobs.status })
      .from(jobs)
      .orderBy(asc(jobs.dedupeKey));
    const now = new Date("2026-11-27T15:04:30.000Z");
    expect(rows).toEqual([
      { kind: "daily_maintenance", key: "daily:2026-11-27", payload: { day: "2026-11-27" }, runAt: now, status: "queued" },
      { kind: "monthly_reports", key: "reports:2026-11", payload: { period: "2026-11" }, runAt: now, status: "queued" },
      { kind: "sweep_stale_interviews", key: "sweep:2026-11-27T15:04", payload: {}, runAt: now, status: "queued" },
    ]);
  });

  it("is idempotent: scheduling again in the same minute creates nothing", async () => {
    await scheduleAt("2026-11-27T15:04:00.000Z");
    expect(await scheduleAt("2026-11-27T15:04:59.999Z")).toEqual([]);
    expect(await keys()).toHaveLength(3);
  });

  it("stays idempotent after the jobs have run", async () => {
    await scheduleAt("2026-11-27T15:04:00.000Z");
    await t.ctx.db.update(jobs).set({ status: "done", finishedAt: t.clock.now() });
    expect(await scheduleAt("2026-11-27T15:04:30.000Z")).toEqual([]);
  });

  it("adds one sweep per minute", async () => {
    await scheduleAt("2026-11-27T15:04:59.000Z");
    expect(await scheduleAt("2026-11-27T15:05:00.000Z")).toEqual(["sweep_stale_interviews"]);
    expect(await scheduleAt("2026-11-27T15:05:20.000Z")).toEqual([]);
    expect((await keys()).filter((key) => key.startsWith("sweep:"))).toEqual(["sweep:2026-11-27T15:04", "sweep:2026-11-27T15:05"]);
  });

  it("doesn't retry a failed sweep: the next minute's sweep is its retry", async () => {
    await scheduleAt("2026-11-27T15:04:00.000Z");
    const [sweep] = await t.ctx.db.select({ kind: jobs.kind, maxAttempts: jobs.maxAttempts }).from(jobs).orderBy(asc(jobs.dedupeKey)).offset(2);
    expect(sweep).toEqual({ kind: "sweep_stale_interviews", maxAttempts: 1 });
  });

  describe("daily maintenance", () => {
    it("runs once per UTC day, from 15:00 UTC", async () => {
      // Yesterday's run happened on time.
      await enqueueJob(t.ctx, { kind: "daily_maintenance", payload: { day: "2026-11-26" }, dedupeKey: "daily:2026-11-26" });

      expect(await scheduleAt("2026-11-27T14:59:59.999Z")).not.toContain("daily_maintenance");
      expect(await scheduleAt("2026-11-27T15:00:00.000Z")).toContain("daily_maintenance");
      expect(await scheduleAt("2026-11-27T23:59:59.999Z")).not.toContain("daily_maintenance");
      expect((await keys()).filter((key) => key.startsWith("daily:"))).toEqual(["daily:2026-11-26", "daily:2026-11-27"]);
    });

    it("catches up a day whose run was missed because nothing was running at 15:00", async () => {
      expect(await scheduleAt("2026-11-28T02:00:00.000Z")).toContain("daily_maintenance");
      const [row] = await t.ctx.db.select({ payload: jobs.payload }).from(jobs).orderBy(asc(jobs.dedupeKey)).limit(1);
      expect(row?.payload).toEqual({ day: "2026-11-27" });
    });

    it("names the latest due day across month and year boundaries", () => {
      expect(latestMaintenanceDay(new Date("2027-01-01T14:59:59.999Z"))).toBe("2026-12-31");
      expect(latestMaintenanceDay(new Date("2027-01-01T15:00:00.000Z"))).toBe("2027-01-01");
      expect(latestMaintenanceDay(new Date("2028-03-01T03:00:00.000Z"))).toBe("2028-02-29");
    });
  });

  describe("monthly reports", () => {
    it("enqueues a period's release only from its release instant (15:00 UTC on the 1st)", async () => {
      await enqueueJob(t.ctx, { kind: "monthly_reports", payload: { period: "2026-11" }, dedupeKey: "reports:2026-11" });

      expect(await scheduleAt("2026-12-01T14:59:59.999Z")).not.toContain("monthly_reports");
      expect(await scheduleAt("2026-12-01T15:00:00.000Z")).toContain("monthly_reports");
      expect(await scheduleAt("2026-12-20T09:00:00.000Z")).not.toContain("monthly_reports");
      expect((await keys()).filter((key) => key.startsWith("reports:"))).toEqual(["reports:2026-11", "reports:2026-12"]);
    });

    it("gives a release more attempts than the default, so a transient outage on the 1st still releases that day", async () => {
      await scheduleAt("2026-12-01T15:00:00.000Z");
      const rows = await t.ctx.db.select({ kind: jobs.kind, maxAttempts: jobs.maxAttempts }).from(jobs);
      expect(rows.find((row) => row.kind === "monthly_reports")?.maxAttempts).toBe(7);
      expect(rows.find((row) => row.kind === "daily_maintenance")?.maxAttempts).toBe(5);
    });

    it("names the latest released period across a year boundary", () => {
      expect(latestReleasedPeriod(new Date("2027-01-01T14:59:59.999Z"))).toBe("2026-12");
      expect(latestReleasedPeriod(new Date("2027-01-01T15:00:00.000Z"))).toBe("2027-01");
      expect(latestReleasedPeriod(new Date("2027-01-31T23:59:59.999Z"))).toBe("2027-01");
    });
  });

  it("recognizes real UTC calendar days only", () => {
    expect(isUtcDay("2026-11-27")).toBe(true);
    expect(isUtcDay("2028-02-29")).toBe(true);
    for (const value of ["2026-02-30", "2026-13-01", "2026-11-27T00:00", "27-11-2026", "", null, 20261127]) {
      expect(isUtcDay(value)).toBe(false);
    }
  });
});
