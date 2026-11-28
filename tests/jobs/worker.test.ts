import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { AppContext } from "@/server/context";
import { jobs } from "@/server/db/schema";
import type { JobHandler } from "@/server/jobs/handlers";
import { JOB_KINDS, type JobKind } from "@/server/jobs/queue";
import { startInProcessJobLoop, startJobLoop, type StopJobLoop } from "@/server/jobs/worker";
import { createTestContext, type TestContext } from "../helpers/context";

// The loop is given its own handlers; the production registry's entry points are stubbed so loading
// it doesn't depend on other modules.
vi.mock("@/server/extraction/extract", () => ({ runExtraction: vi.fn(), markExtractionFailed: vi.fn() }));
vi.mock("@/server/dates/reminders", () => ({ queueNoReplyReminders: vi.fn(), sendNoReplyReminder: vi.fn() }));
vi.mock("@/server/reports/release", () => ({ releaseMonthlyReports: vi.fn(), sendReportReadyEmail: vi.fn() }));
vi.mock("@/server/interview/service", () => ({ sweepStaleInterviews: vi.fn() }));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function handlersRunning(run: JobHandler["run"]): Record<JobKind, JobHandler> {
  return Object.fromEntries(JOB_KINDS.map((kind) => [kind, { run }])) as Record<JobKind, JobHandler>;
}

describe("job loop", () => {
  let t: TestContext;
  let stopLoop: StopJobLoop | null = null;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset("2026-11-27T15:04:00.000Z");
  });
  afterEach(async () => {
    await stopLoop?.();
    stopLoop = null;
  });
  afterAll(async () => {
    await t.close();
  });

  it("schedules due work and runs due jobs on every tick", async () => {
    const ran: JobKind[] = [];
    stopLoop = startJobLoop(t.ctx, { intervalMs: 5, handlers: handlersRunning(async (_ctx, job) => void ran.push(job.kind)) });

    await vi.waitFor(() => expect([...ran].sort()).toEqual(["daily_maintenance", "monthly_reports", "sweep_stale_interviews"]));
    t.clock.advance(60_000);
    await vi.waitFor(() => expect(ran.filter((kind) => kind === "sweep_stale_interviews")).toHaveLength(2));
    const done = await t.ctx.db.select({ id: jobs.id }).from(jobs).where(eq(jobs.status, "done"));
    expect(done).toHaveLength(4);
  });

  it("never runs two ticks at once, even when a tick takes longer than the interval", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let runs = 0;
    const run = async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(15);
      // A new minute, so the next tick has a fresh sweep to run.
      t.clock.advance(60_000);
      runs += 1;
      inFlight -= 1;
    };
    stopLoop = startJobLoop(t.ctx, { intervalMs: 1, handlers: handlersRunning(run) });

    await vi.waitFor(() => expect(runs).toBeGreaterThanOrEqual(6), { timeout: 5000 });
    expect(maxInFlight).toBe(1);
  });

  it("stopping lets the job in progress finish, claims nothing more and starts no new tick", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    let started = 0;
    let finished = 0;
    const run = async () => {
      started += 1;
      await blocked;
      finished += 1;
    };
    stopLoop = startJobLoop(t.ctx, { intervalMs: 5, handlers: handlersRunning(run) });
    await vi.waitFor(() => expect(started).toBe(1));

    let stopped = false;
    const stopping = stopLoop().then(() => (stopped = true));
    await sleep(20);
    expect(stopped).toBe(false);

    release();
    await stopping;
    expect(finished).toBe(1);

    // The other two scheduled jobs were never claimed, and no tick runs after the stop.
    t.clock.advance(60_000);
    await sleep(30);
    expect(started).toBe(1);
    const queued = await t.ctx.db.select({ id: jobs.id }).from(jobs).where(eq(jobs.status, "queued"));
    expect(queued).toHaveLength(2);
  });

  it("logs a failed tick by error class and carries on", async () => {
    let calls = 0;
    const flakyClock = {
      now: () => {
        calls += 1;
        if (calls === 1) throw new RangeError("clock source hiccup");
        return t.clock.now();
      },
    };
    const ctx: AppContext = { ...t.ctx, clock: flakyClock };
    const ran: JobKind[] = [];
    stopLoop = startJobLoop(ctx, { intervalMs: 5, handlers: handlersRunning(async (_ctx, job) => void ran.push(job.kind)) });

    await vi.waitFor(() => expect(ran).toContain("sweep_stale_interviews"));
    const failure = t.logger.entries.find((entry) => entry.event === "job_loop_tick_failed");
    expect(failure?.fields).toEqual({ error_name: "RangeError" });
  });
});

describe("in-process job loop (Next.js server)", () => {
  const fakeLoop: StopJobLoop = async () => {};
  const ctx = {} as AppContext;
  const enabled = () => ({ runJobsInProcess: true });

  it("starts one loop per process, however often it is called", async () => {
    const holder = {};
    const getContext = vi.fn(async () => ctx);
    const startLoop = vi.fn(() => fakeLoop);
    const options = { env: {}, loadConfig: enabled, getContext, startLoop, holder };

    const loops = await Promise.all([startInProcessJobLoop(options), startInProcessJobLoop(options), startInProcessJobLoop(options)]);
    expect(await startInProcessJobLoop(options)).toBe(fakeLoop);
    expect(loops).toEqual([fakeLoop, fakeLoop, fakeLoop]);
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(startLoop).toHaveBeenCalledTimes(1);
    expect(startLoop).toHaveBeenCalledWith(ctx);
  });

  it("does nothing while `next build` runs", async () => {
    const getContext = vi.fn(async () => ctx);
    const result = await startInProcessJobLoop({
      env: { NEXT_PHASE: "phase-production-build" },
      loadConfig: enabled,
      getContext,
      startLoop: () => fakeLoop,
      holder: {},
    });
    expect(result).toBeNull();
    expect(getContext).not.toHaveBeenCalled();
  });

  it("follows RUN_JOBS_IN_PROCESS through the real config", async () => {
    const getContext = vi.fn(async () => ctx);
    const startLoop = vi.fn(() => fakeLoop);
    const base = { APP_ENV: "development", PGLITE_DATA_DIR: "memory://" };

    expect(await startInProcessJobLoop({ env: { ...base, RUN_JOBS_IN_PROCESS: "false" }, getContext, startLoop, holder: {} })).toBeNull();
    expect(getContext).not.toHaveBeenCalled();

    expect(await startInProcessJobLoop({ env: { ...base, RUN_JOBS_IN_PROCESS: "true" }, getContext, startLoop, holder: {} })).toBe(fakeLoop);
    expect(startLoop).toHaveBeenCalledTimes(1);
  });

  it("stays off with a database URL unless RUN_JOBS_IN_PROCESS says otherwise, the integration's POSTGRES_URL included", async () => {
    const getContext = vi.fn(async () => ctx);
    const startLoop = vi.fn(() => fakeLoop);
    for (const env of [
      { APP_ENV: "development", DATABASE_URL: "postgres://app:pw@db.example.com:5432/app" },
      { APP_ENV: "development", POSTGRES_URL: "postgres://app:pw@pooler.example.com:6543/postgres" },
    ]) {
      expect(await startInProcessJobLoop({ env, getContext, startLoop, holder: {} })).toBeNull();
    }
    expect(getContext).not.toHaveBeenCalled();
  });

  it("never starts on Vercel, whose instances don't outlive their requests, whatever RUN_JOBS_IN_PROCESS says", async () => {
    const getContext = vi.fn(async () => ctx);
    const startLoop = vi.fn(() => fakeLoop);
    const vercel = { APP_ENV: "development", VERCEL: "1", POSTGRES_URL: "postgres://app:pw@pooler.example.com:6543/postgres" };

    expect(await startInProcessJobLoop({ env: vercel, getContext, startLoop, holder: {} })).toBeNull();
    expect(await startInProcessJobLoop({ env: { ...vercel, RUN_JOBS_IN_PROCESS: "true" }, getContext, startLoop, holder: {} })).toBeNull();
    expect(getContext).not.toHaveBeenCalled();
    expect(startLoop).not.toHaveBeenCalled();
    // And there is no embedded database to fall back to: a deployment without a URL fails at once.
    await expect(startInProcessJobLoop({ env: { APP_ENV: "development", VERCEL: "1" }, getContext, startLoop, holder: {} })).rejects.toThrow(
      "required on Vercel",
    );
  });

  it("forgets a start that failed, so a later call can try again", async () => {
    const holder = {};
    const getContext = vi.fn<() => Promise<AppContext>>().mockRejectedValueOnce(new Error("database did not open")).mockResolvedValue(ctx);
    const options = { env: {}, loadConfig: enabled, getContext, startLoop: () => fakeLoop, holder };

    await expect(startInProcessJobLoop(options)).rejects.toThrow();
    expect(await startInProcessJobLoop(options)).toBe(fakeLoop);
    expect(getContext).toHaveBeenCalledTimes(2);
  });

  it("keeps its guard on globalThis under a registered symbol, shared by every copy of the module", async () => {
    const key = Symbol.for("dating-feedback.in-process-job-loop");
    const g = globalThis as Record<symbol, unknown>;
    try {
      const startLoop = vi.fn(() => fakeLoop);
      await startInProcessJobLoop({ env: {}, loadConfig: enabled, getContext: async () => ctx, startLoop });
      expect(await g[key]).toBe(fakeLoop);
      await startInProcessJobLoop({ env: {}, loadConfig: enabled, getContext: async () => ctx, startLoop });
      expect(startLoop).toHaveBeenCalledTimes(1);
    } finally {
      delete g[key];
    }
  });
});
