import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { addMs, DAY_MS, HOUR_MS, MINUTE_MS, type Clock } from "@/server/clock";
import { jobs } from "@/server/db/schema";
import { claimDueJobs, completeJob, deferJob, enqueueJob, failJob } from "@/server/jobs/queue";
import { JOB_TIMEOUT_MS } from "@/server/jobs/runner";
import { createTestContext, type TestContext } from "../helpers/context";

/**
 * A job's claim (queue.ts): the lock a runner takes, which only a crashed runner's job loses, and the
 * rule that a runner records an outcome only while the job is still its claim.
 */

/** The runner's lock: a job's time limit and a minute (runner.ts). */
const LOCK_MS = JOB_TIMEOUT_MS + MINUTE_MS;

describe("job claims", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset("2026-11-27T12:00:00.000Z");
  });
  afterAll(async () => {
    await t.close();
  });

  async function jobRow(id: string) {
    const [row] = await t.ctx.db.select().from(jobs).where(eq(jobs.id, id));
    return row!;
  }

  /** An app clock running ahead of real time (t.clock), as the test environment's does after a jump. */
  function clockAhead(aheadMs: number): Clock & { aheadMs: number } {
    return {
      aheadMs,
      now() {
        return addMs(t.clock.now(), this.aheadMs);
      },
      realNow: () => t.clock.now(),
    };
  }

  describe("the lock", () => {
    it("is taken on real time, so a clock that jumps ahead never makes a running job look crashed", async () => {
      const clock = clockAhead(0);
      const deps = { db: t.ctx.db, clock };
      const { id } = await enqueueJob(deps, { kind: "send_report_ready", payload: {} });
      const [held] = await claimDueJobs(deps, { limit: 1, lockTimeoutMs: LOCK_MS });
      expect((await jobRow(id)).lockedAt).toEqual(t.clock.now());

      // The app's clock jumps a week ahead while the job runs: its runner still holds it.
      clock.aheadMs = 7 * DAY_MS;
      expect(await claimDueJobs(deps, { limit: 1, lockTimeoutMs: LOCK_MS })).toEqual([]);

      // A runner that really stopped still loses the job, once its lock is stale in real time.
      t.clock.advance(LOCK_MS + 1);
      const [taken] = await claimDueJobs(deps, { limit: 1, lockTimeoutMs: LOCK_MS });
      expect(taken).toMatchObject({ id, attempts: held!.attempts + 1 });
      expect((await jobRow(id)).lockedAt).toEqual(t.clock.now());
    });

    it("holds for the runner's lock by default: a job's time limit and a minute", async () => {
      const { id } = await enqueueJob(t.ctx, { kind: "send_report_ready", payload: {} });
      await claimDueJobs(t.ctx, { limit: 1 });
      t.clock.advance(JOB_TIMEOUT_MS + 1);
      expect(await claimDueJobs(t.ctx, { limit: 1 })).toEqual([]);
      t.clock.advance(MINUTE_MS);
      expect(await claimDueJobs(t.ctx, { limit: 1 })).toMatchObject([{ id, attempts: 2 }]);
    });

    it("takes over a lock more than a timeout ahead: one a runner left in test time before locks moved to real time", async () => {
      const { id } = await enqueueJob(t.ctx, { kind: "send_report_ready", payload: {} });
      // A runner crashed holding the job while locks still followed a test clock 30 days ahead.
      await t.ctx.db.update(jobs).set({ status: "running", attempts: 1, lockedAt: addMs(t.clock.now(), 30 * DAY_MS) }).where(eq(jobs.id, id));
      const [taken] = await claimDueJobs(t.ctx, { limit: 1, lockTimeoutMs: LOCK_MS });
      expect(taken).toMatchObject({ id, attempts: 2 });
      expect((await jobRow(id)).lockedAt).toEqual(t.clock.now());
    });

    it("leaves a lock a little ahead alone: another instance's clock may run a few seconds fast", async () => {
      const { id } = await enqueueJob(t.ctx, { kind: "send_report_ready", payload: {} });
      await t.ctx.db.update(jobs).set({ status: "running", attempts: 1, lockedAt: addMs(t.clock.now(), LOCK_MS) }).where(eq(jobs.id, id));
      expect(await claimDueJobs(t.ctx, { limit: 1, lockTimeoutMs: LOCK_MS })).toEqual([]);
      expect(await claimDueJobs(t.ctx, { limit: 1 })).toEqual([]);
    });

    it("leaves whether a job is due to the app's clock", async () => {
      const deps = { db: t.ctx.db, clock: clockAhead(DAY_MS) };
      // Due in an hour of real time, which the app's clock is already past.
      await enqueueJob(deps, { kind: "send_report_ready", payload: {}, runAt: addMs(t.clock.now(), HOUR_MS) });
      expect(await claimDueJobs(deps, { limit: 1 })).toHaveLength(1);
    });
  });

  describe("an outcome after the claim was lost", () => {
    /** One runner claims the job, stalls past its lock, and a second runner takes the job over. */
    async function takenOver() {
      const { id } = await enqueueJob(t.ctx, { kind: "send_report_ready", payload: {} });
      const [stale] = await claimDueJobs(t.ctx, { limit: 1, lockTimeoutMs: LOCK_MS });
      t.clock.advance(LOCK_MS + 1);
      const [current] = await claimDueJobs(t.ctx, { limit: 1, lockTimeoutMs: LOCK_MS });
      expect(current).toMatchObject({ id, attempts: 2 });
      return { id, stale: stale!, current: current! };
    }

    it("a stale runner's completion writes nothing: the new claim stays running and records its own outcome", async () => {
      const { id, stale, current } = await takenOver();
      expect(await completeJob(t.ctx, stale)).toBe(false);
      expect(await jobRow(id)).toMatchObject({ status: "running", attempts: 2, finishedAt: null });

      expect(await completeJob(t.ctx, current)).toBe(true);
      expect(await jobRow(id)).toMatchObject({ status: "done", attempts: 2, finishedAt: t.clock.now() });
    });

    it("a stale runner's failure after the new claim finished never queues the job again", async () => {
      const { id, stale, current } = await takenOver();
      expect(await completeJob(t.ctx, current)).toBe(true);
      expect(await failJob(t.ctx, stale, "TypeError")).toBe("claim_lost");
      expect(await failJob(t.ctx, stale, "TypeError", { final: true })).toBe("claim_lost");
      expect(await jobRow(id)).toMatchObject({ status: "done", attempts: 2, lastError: null });
    });

    it("a stale runner's deferral writes nothing either", async () => {
      const { id, stale } = await takenOver();
      expect(await deferJob(t.ctx, stale, addMs(t.clock.now(), HOUR_MS))).toBe(false);
      expect(await jobRow(id)).toMatchObject({ status: "running", attempts: 2 });
    });

    it("writes nothing for a job whose row is gone (a test-environment reset deletes them)", async () => {
      const { id } = await enqueueJob(t.ctx, { kind: "send_report_ready", payload: {} });
      const [held] = await claimDueJobs(t.ctx, { limit: 1 });
      await t.ctx.db.delete(jobs).where(eq(jobs.id, id));
      expect(await completeJob(t.ctx, held!)).toBe(false);
      expect(await deferJob(t.ctx, held!, addMs(t.clock.now(), HOUR_MS))).toBe(false);
      expect(await failJob(t.ctx, held!, "TypeError")).toBe("claim_lost");
      expect(await t.ctx.db.select().from(jobs)).toEqual([]);
    });

    it("still records the claim's own outcomes: retry, then fail for good, as before", async () => {
      const { id } = await enqueueJob(t.ctx, { kind: "send_report_ready", payload: {}, maxAttempts: 2 });
      const [first] = await claimDueJobs(t.ctx, { limit: 1 });
      expect(await failJob(t.ctx, first!, "TypeError")).toBe("retrying");
      t.clock.advance(30_000);
      const [second] = await claimDueJobs(t.ctx, { limit: 1 });
      expect(await failJob(t.ctx, second!, "RangeError")).toBe("failed");
      expect(await jobRow(id)).toMatchObject({ status: "failed", attempts: 2, lastError: "RangeError" });
    });
  });
});
