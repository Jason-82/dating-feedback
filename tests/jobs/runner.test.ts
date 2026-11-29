import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { addMs, DAY_MS, MINUTE_MS, type Clock } from "@/server/clock";
import { jobs, llmCallCounters, rateLimitBuckets } from "@/server/db/schema";
import { DeferJobError, jobHandlers, type JobHandler } from "@/server/jobs/handlers";
import { claimDueJobs, completeJob, enqueueJob, JOB_KINDS, type JobKind, type JobRecord } from "@/server/jobs/queue";
import { CRON_TICK_LIMITS } from "@/server/jobs/limits";
import { JOB_TIMEOUT_MS, runCronTick, runDueJobs } from "@/server/jobs/runner";
import { markExtractionFailed, runExtraction } from "@/server/extraction/extract";
import { createTestContext, type TestContext } from "../helpers/context";

// The production registry is loaded through handlers.ts; its entry points are stubbed so these tests
// exercise only the runner (handlers.test.ts covers dispatch). Extraction keeps its real deferral
// class, which the production handler checks for.
vi.mock("@/server/extraction/extract", async (importOriginal) => ({
  ExtractionDeferredError: (await importOriginal<typeof import("@/server/extraction/extract")>()).ExtractionDeferredError,
  runExtraction: vi.fn(),
  markExtractionFailed: vi.fn(),
}));
vi.mock("@/server/dates/reminders", () => ({ queueNoReplyReminders: vi.fn(), sendNoReplyReminder: vi.fn() }));
vi.mock("@/server/reports/release", () => ({ releaseMonthlyReports: vi.fn(), sendReportReadyEmail: vi.fn() }));
vi.mock("@/server/interview/service", () => ({ sweepStaleInterviews: vi.fn() }));

describe("job runner", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset("2026-11-27T12:00:00.000Z");
    vi.clearAllMocks();
  });
  afterAll(async () => {
    await t.close();
  });

  async function jobRow(id: string) {
    const [row] = await t.ctx.db.select().from(jobs).where(eq(jobs.id, id));
    if (!row) throw new Error("job row missing");
    return row;
  }

  function enqueueReportReady(maxAttempts?: number) {
    return enqueueJob(t.ctx, { kind: "send_report_ready", payload: { reportId: randomUUID() }, maxAttempts });
  }

  /** A handler for every kind, each a spy that succeeds. */
  function succeedingHandlers(): Record<JobKind, JobHandler & { run: ReturnType<typeof vi.fn> }> {
    return Object.fromEntries(JOB_KINDS.map((kind) => [kind, { run: vi.fn(async () => {}) }])) as never;
  }

  describe("runDueJobs", () => {
    it("runs a due job and marks it done", async () => {
      const { id } = await enqueueReportReady();
      const run = vi.fn(async (_ctx: unknown, _job: JobRecord) => {});

      expect(await runDueJobs(t.ctx, { handlers: { send_report_ready: { run } } })).toEqual({ claimed: 1, done: 1, retried: 0, failed: 0, deferred: 0 });
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0]![1]).toMatchObject({ id, kind: "send_report_ready", attempts: 1 });
      expect(await jobRow(id)).toMatchObject({ status: "done", finishedAt: t.clock.now(), lockedAt: null, lastError: null });
    });

    it("logs the job's kind, id, outcome and attempts, and nothing else", async () => {
      const { id } = await enqueueReportReady();
      await runDueJobs(t.ctx, { handlers: { send_report_ready: { run: async () => {} } } });
      expect(t.logger.entries).toEqual([
        { level: "info", event: "job_finished", fields: { job_kind: "send_report_ready", job_id: id, outcome: "done", attempts: 1 } },
      ]);
    });

    it("retries a failure with backoff and stores only the error's class name", async () => {
      const { id } = await enqueueReportReady();
      const run = async () => {
        throw new TypeError("Sam said the date felt rushed");
      };

      expect(await runDueJobs(t.ctx, { handlers: { send_report_ready: { run } } })).toEqual({ claimed: 1, done: 0, retried: 1, failed: 0, deferred: 0 });
      const row = await jobRow(id);
      expect(row).toMatchObject({ status: "queued", attempts: 1, lastError: "TypeError", runAt: new Date(t.clock.now().getTime() + 30_000) });
      expect(JSON.stringify(row)).not.toContain("rushed");
      expect(JSON.stringify(t.logger.entries)).not.toContain("rushed");
      expect(t.logger.entries).toEqual([
        { level: "warn", event: "job_finished", fields: { job_kind: "send_report_ready", job_id: id, outcome: "retried", attempts: 1 } },
      ]);

      // Not due again until its backoff has passed.
      expect((await runDueJobs(t.ctx, { handlers: { send_report_ready: { run } } })).claimed).toBe(0);
    });

    it("calls the final-failure hook once, after the last attempt", async () => {
      const { id } = await enqueueReportReady(2);
      const onFinalFailure = vi.fn(async (_ctx: unknown, _job: JobRecord) => {});
      const handlers = { send_report_ready: { run: async () => Promise.reject(new RangeError("x")), onFinalFailure } };

      expect((await runDueJobs(t.ctx, { handlers })).retried).toBe(1);
      expect(onFinalFailure).not.toHaveBeenCalled();

      t.clock.advance(30_000);
      expect(await runDueJobs(t.ctx, { handlers })).toEqual({ claimed: 1, done: 0, retried: 0, failed: 1, deferred: 0 });
      expect(onFinalFailure).toHaveBeenCalledTimes(1);
      expect(onFinalFailure.mock.calls[0]![1]).toMatchObject({ id, attempts: 2 });
      expect(await jobRow(id)).toMatchObject({ status: "failed", lastError: "RangeError", finishedAt: t.clock.now() });

      t.clock.advanceDays(1);
      expect((await runDueJobs(t.ctx, { handlers })).claimed).toBe(0);
      expect(onFinalFailure).toHaveBeenCalledTimes(1);
    });

    it("keeps the job failed when the final-failure hook itself fails, and logs only the outcome", async () => {
      const { id } = await enqueueReportReady(1);
      const handlers = {
        send_report_ready: {
          run: async () => Promise.reject(new Error("boom")),
          onFinalFailure: async () => Promise.reject(new Error("hook says alex@example.com")),
        },
      };

      expect((await runDueJobs(t.ctx, { handlers })).failed).toBe(1);
      expect((await jobRow(id)).status).toBe("failed");
      expect(t.logger.entries.map((entry) => [entry.event, entry.fields.outcome])).toEqual([
        ["job_failure_hook_failed", "hook_failed"],
        ["job_finished", "failed"],
      ]);
      expect(JSON.stringify(t.logger.entries)).not.toContain("alex@example.com");
    });

    it("fails a malformed payload at once, without retries or the final-failure hook", async () => {
      // The production handler for extraction: the bad id never reaches the extraction worker.
      const { id } = await enqueueJob(t.ctx, { kind: "extract_interview", payload: { interviewId: "not-a-uuid" } });

      expect(await runDueJobs(t.ctx, { handlers: jobHandlers })).toEqual({ claimed: 1, done: 0, retried: 0, failed: 1, deferred: 0 });
      expect(await jobRow(id)).toMatchObject({ status: "failed", attempts: 1, lastError: "InvalidJobPayloadError" });
      expect(runExtraction).not.toHaveBeenCalled();
      expect(markExtractionFailed).not.toHaveBeenCalled();
    });

    it("runs the production final-failure hook for extraction after its last attempt", async () => {
      const interviewId = randomUUID();
      vi.mocked(runExtraction).mockRejectedValue(new Error("model reply unusable"));
      const { id } = await enqueueJob(t.ctx, { kind: "extract_interview", payload: { interviewId }, maxAttempts: 1 });

      expect((await runDueJobs(t.ctx)).failed).toBe(1);
      expect(markExtractionFailed).toHaveBeenCalledWith(expect.objectContaining({ db: t.ctx.db }), interviewId);
      expect((await jobRow(id)).status).toBe("failed");
    });

    it("fails a job of a kind no handler knows at once", async () => {
      const { id } = await enqueueReportReady();
      expect(await runDueJobs(t.ctx, { handlers: {} })).toEqual({ claimed: 1, done: 0, retried: 0, failed: 1, deferred: 0 });
      expect(await jobRow(id)).toMatchObject({ status: "failed", lastError: "UnknownJobKindError" });
    });

    it("gives up on a job that runs past its time limit and retries it", async () => {
      const { id } = await enqueueReportReady();
      const run = () => new Promise<void>(() => {});

      expect(await runDueJobs(t.ctx, { handlers: { send_report_ready: { run } }, timeoutMs: 20 })).toEqual({
        claimed: 1,
        done: 0,
        retried: 1,
        failed: 0,
        deferred: 0,
      });
      expect(await jobRow(id)).toMatchObject({ status: "queued", lastError: "JobTimeoutError" });
    });

    it("queues a deferred job again for the time it names, giving its attempt back", async () => {
      const { id } = await enqueueReportReady(1);
      const runAt = new Date(t.clock.now().getTime() + 45 * MINUTE_MS);
      const run = vi.fn<() => Promise<void>>(async () => {
        throw new DeferJobError(runAt);
      });

      expect(await runDueJobs(t.ctx, { handlers: { send_report_ready: { run } } })).toEqual({ claimed: 1, done: 0, retried: 0, failed: 0, deferred: 1 });
      expect(await jobRow(id)).toMatchObject({ status: "queued", attempts: 0, runAt, lockedAt: null, lastError: null });
      expect(t.logger.entries).toEqual([
        { level: "info", event: "job_finished", fields: { job_kind: "send_report_ready", job_id: id, outcome: "deferred", attempts: 1 } },
      ]);
      // Deferrals never bring the job closer to failing: its one attempt is still there when it runs.
      t.clock.set(runAt);
      run.mockResolvedValueOnce(undefined);
      expect((await runDueJobs(t.ctx, { handlers: { send_report_ready: { run } } })).done).toBe(1);
      expect(await jobRow(id)).toMatchObject({ status: "done", attempts: 1 });
    });

    it("defers by a minute when the time named isn't in the future, so the run can't claim it again", async () => {
      const { id } = await enqueueReportReady();
      const run = vi.fn(async () => {
        throw new DeferJobError(t.clock.now());
      });
      expect((await runDueJobs(t.ctx, { handlers: { send_report_ready: { run } } })).deferred).toBe(1);
      expect(run).toHaveBeenCalledTimes(1);
      expect((await jobRow(id)).runAt).toEqual(new Date(t.clock.now().getTime() + MINUTE_MS));
    });

    it("cuts a job's time limit to what is left before the deadline, and claims nothing after it", async () => {
      const { id } = await enqueueReportReady();
      const hang = () => new Promise<void>(() => {});
      const deadlineAt = t.clock.now().getTime() + 30;
      expect(await runDueJobs(t.ctx, { handlers: { send_report_ready: { run: hang } }, deadlineAt })).toMatchObject({ claimed: 1, retried: 1 });
      expect(await jobRow(id)).toMatchObject({ status: "queued", lastError: "JobTimeoutError" });

      await enqueueReportReady();
      expect((await runDueJobs(t.ctx, { handlers: { send_report_ready: { run: async () => {} } }, deadlineAt: t.clock.now().getTime() })).claimed).toBe(0);
    });

    it("catches a handler that throws before returning a promise", async () => {
      await enqueueReportReady();
      const run = (() => {
        throw new SyntaxError("sync");
      }) as unknown as JobHandler["run"];
      expect((await runDueJobs(t.ctx, { handlers: { send_report_ready: { run } } })).retried).toBe(1);
    });

    it("runs at most `limit` jobs, oldest first, and leaves jobs that aren't due", async () => {
      const now = t.clock.now().getTime();
      const order: string[] = [];
      const run = async (_ctx: unknown, job: JobRecord) => {
        order.push(String(job.payload.n));
      };
      for (const [n, offset] of [["b", -1000], ["a", -2000], ["c", -500], ["later", 60_000]] as const) {
        await enqueueJob(t.ctx, { kind: "send_report_ready", payload: { n }, runAt: new Date(now + offset) });
      }

      expect(await runDueJobs(t.ctx, { limit: 2, handlers: { send_report_ready: { run } } })).toMatchObject({ claimed: 2, done: 2 });
      expect(await runDueJobs(t.ctx, { limit: 20, handlers: { send_report_ready: { run } } })).toMatchObject({ claimed: 1, done: 1 });
      expect(order).toEqual(["a", "b", "c"]);
    });

    it("stops claiming as soon as shouldContinue says so", async () => {
      for (let i = 0; i < 3; i += 1) await enqueueReportReady();
      let checks = 0;
      const result = await runDueJobs(t.ctx, {
        handlers: { send_report_ready: { run: async () => {} } },
        shouldContinue: () => (checks += 1) <= 1,
      });
      expect(result.claimed).toBe(1);
    });

    it("claims each job separately, so a long job never leaves others locked behind it", async () => {
      await enqueueReportReady();
      const second = await enqueueReportReady();
      let secondLockedWhileFirstRan: Date | null | undefined;
      const run = async (_ctx: unknown, job: JobRecord) => {
        if (job.id !== second.id) secondLockedWhileFirstRan = (await jobRow(second.id)).lockedAt;
      };
      await runDueJobs(t.ctx, { handlers: { send_report_ready: { run } } });
      expect(secondLockedWhileFirstRan).toBeNull();
    });

    it("measures the deadline on real time, so an app clock running ahead (the test environment's) can't use it up", async () => {
      await enqueueReportReady();
      const ahead: Clock = { now: () => addMs(t.clock.now(), DAY_MS), realNow: () => t.clock.now() };
      const run = vi.fn(async () => {});
      const deadlineAt = t.clock.now().getTime() + 30_000;
      expect(await runDueJobs({ ...t.ctx, clock: ahead }, { handlers: { send_report_ready: { run } }, deadlineAt })).toMatchObject({ claimed: 1, done: 1 });
    });
  });

  describe("a claim lost while the job ran", () => {
    /** The job's first runner stalls past its lock, so the next claim takes the job over as a crashed runner's. */
    function stallPastLock() {
      t.clock.advance(JOB_TIMEOUT_MS + 2 * MINUTE_MS);
    }

    it("a stale runner's failure after another runner finished the job queues nothing and runs no final-failure hook", async () => {
      const { id } = await enqueueReportReady(1);
      const onFinalFailure = vi.fn(async () => {});
      const handlers: Partial<Record<JobKind, JobHandler>> = {};
      handlers.send_report_ready = {
        async run(_ctx, job) {
          if (job.attempts > 1) return; // The runner that took the job over finishes it at once.
          stallPastLock();
          expect(await runDueJobs(t.ctx, { handlers })).toMatchObject({ claimed: 1, done: 1 });
          throw new TypeError("the stale runner fails late");
        },
        onFinalFailure,
      };

      expect(await runDueJobs(t.ctx, { handlers })).toEqual({ claimed: 1, done: 0, retried: 0, failed: 0, deferred: 0 });
      expect(await jobRow(id)).toMatchObject({ status: "done", attempts: 2, lastError: null });
      expect(onFinalFailure).not.toHaveBeenCalled();
      // The job is reported once, by its owner; the stale runner logs only its lost claim.
      expect(t.logger.entries).toEqual([
        { level: "info", event: "job_finished", fields: { job_kind: "send_report_ready", job_id: id, outcome: "done", attempts: 2 } },
        { level: "warn", event: "job_claim_lost", fields: { job_kind: "send_report_ready", job_id: id, attempt: 1 } },
      ]);
    });

    it("a stale runner's completion after a takeover leaves the job to the new claim, which records its own outcome", async () => {
      const { id } = await enqueueReportReady();
      let current: JobRecord | undefined;
      const run = async () => {
        stallPastLock();
        // Another runner takes the job over and is still on it when this one finishes.
        [current] = await claimDueJobs(t.ctx, { limit: 1, lockTimeoutMs: JOB_TIMEOUT_MS + MINUTE_MS });
      };

      expect(await runDueJobs(t.ctx, { handlers: { send_report_ready: { run } } })).toEqual({ claimed: 1, done: 0, retried: 0, failed: 0, deferred: 0 });
      expect(current).toMatchObject({ id, attempts: 2 });
      expect(await jobRow(id)).toMatchObject({ status: "running", attempts: 2, finishedAt: null });
      expect(await completeJob(t.ctx, current!)).toBe(true);
      expect(await jobRow(id)).toMatchObject({ status: "done", attempts: 2 });
    });

    it("a stale runner's deferral after a takeover doesn't queue the job again", async () => {
      const { id } = await enqueueReportReady();
      const run = async () => {
        stallPastLock();
        await claimDueJobs(t.ctx, { limit: 1, lockTimeoutMs: JOB_TIMEOUT_MS + MINUTE_MS });
        throw new DeferJobError(addMs(t.clock.now(), 45 * MINUTE_MS));
      };
      expect(await runDueJobs(t.ctx, { handlers: { send_report_ready: { run } } })).toMatchObject({ claimed: 1, deferred: 0 });
      expect(await jobRow(id)).toMatchObject({ status: "running", attempts: 2 });
    });

    it("records nothing for a job a reset deleted while it ran, and logs only the job's kind, id and attempt", async () => {
      const { id } = await enqueueReportReady();
      const run = async () => {
        await t.ctx.db.delete(jobs).where(eq(jobs.id, id));
      };
      expect(await runDueJobs(t.ctx, { handlers: { send_report_ready: { run } } })).toEqual({ claimed: 1, done: 0, retried: 0, failed: 0, deferred: 0 });
      expect(await t.ctx.db.select().from(jobs)).toEqual([]);
      expect(t.logger.entries).toEqual([{ level: "warn", event: "job_claim_lost", fields: { job_kind: "send_report_ready", job_id: id, attempt: 1 } }]);
    });
  });

  describe("runCronTick", () => {
    it("schedules due work, then runs jobs until none is due", async () => {
      t.clock.set("2026-11-27T15:04:00.000Z");
      const handlers = succeedingHandlers();

      expect(await runCronTick(t.ctx, { handlers })).toEqual({ scheduled: 3, claimed: 3, done: 3, retried: 0, failed: 0, deferred: 0 });
      expect(handlers.sweep_stale_interviews.run).toHaveBeenCalledTimes(1);
      expect(handlers.daily_maintenance.run.mock.calls[0]![1]).toMatchObject({ payload: { day: "2026-11-27" } });
      expect(handlers.monthly_reports.run.mock.calls[0]![1]).toMatchObject({ payload: { period: "2026-11" } });

      // Same minute: nothing new is due.
      expect(await runCronTick(t.ctx, { handlers })).toEqual({ scheduled: 0, claimed: 0, done: 0, retried: 0, failed: 0, deferred: 0 });
    });

    it("first deletes rate-limit buckets whose window has ended and model-call counts over a week old", async () => {
      const now = t.clock.now().getTime();
      await t.ctx.db.insert(rateLimitBuckets).values([
        { key: "test:ended", count: 3, resetAt: new Date(now) },
        { key: "test:open", count: 3, resetAt: new Date(now + 1) },
      ]);
      await t.ctx.db.insert(llmCallCounters).values([
        { hour: new Date("2026-11-20T11:00:00.000Z"), calls: 5 },
        { hour: new Date("2026-11-20T12:00:00.000Z"), calls: 5 },
      ]);

      await runCronTick(t.ctx, { handlers: succeedingHandlers() });
      expect((await t.ctx.db.select().from(rateLimitBuckets)).map((row) => row.key)).toEqual(["test:open"]);
      expect((await t.ctx.db.select().from(llmCallCounters)).map((row) => row.hour)).toEqual([new Date("2026-11-20T12:00:00.000Z")]);
      expect(t.logger.entries.find((entry) => entry.event === "cron_tick_done")?.fields).toMatchObject({
        rate_limit_buckets_purged: 1,
        grouping_signals_purged: 0,
        llm_call_counters_purged: 1,
      });
    });

    it(`stops after ${CRON_TICK_LIMITS.maxJobs} jobs`, async () => {
      for (let i = 0; i < CRON_TICK_LIMITS.maxJobs + 5; i += 1) await enqueueReportReady();
      const result = await runCronTick(t.ctx, { handlers: succeedingHandlers() });
      expect(result.claimed).toBe(CRON_TICK_LIMITS.maxJobs);
      const left = await t.ctx.db.select({ id: jobs.id }).from(jobs).where(eq(jobs.status, "queued"));
      expect(left).toHaveLength(result.scheduled + 5);
    });

    it(`stops claiming once ${CRON_TICK_LIMITS.maxMs / 1000} seconds have passed`, async () => {
      for (let i = 0; i < 5; i += 1) await enqueueReportReady();
      const handlers = succeedingHandlers();
      // Each job takes 10 s of (fake) time.
      for (const kind of JOB_KINDS) handlers[kind].run.mockImplementation(async () => t.clock.advance(10_000));

      const result = await runCronTick(t.ctx, { handlers });
      expect(result.claimed).toBe(3);
    });
  });
});
