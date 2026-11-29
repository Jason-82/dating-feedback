import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { jobs } from "@/server/db/schema";
import { EXTRACTION_ATTEMPTS } from "@/server/extraction/extract";
import { EXTRACTION_TIMEOUT_MS } from "@/server/extraction/prompt";
import { jobHandlers, type JobHandler } from "@/server/jobs/handlers";
import { enqueueJob, JOB_KINDS, type JobKind } from "@/server/jobs/queue";
import { CRON_TICK_LIMITS } from "@/server/jobs/limits";
import { runCronTick } from "@/server/jobs/runner";
import type { LlmJsonResult } from "@/server/llm/types";
import { createTestContext, type TestContext } from "../helpers/context";
import { interviewItems, interviewRow, makeEndedInterview, reply } from "../extraction/helpers";

/**
 * On Vercel, jobs run only inside the cron tick (/api/cron/tick). The tick cuts every job off at
 * CRON_TICK_LIMITS.deadlineMs from its start, and once it answers, the host freezes whatever is still
 * running: a model call cut off there never comes back, though it was paid for. So an extraction's
 * model attempts must fit in what a tick leaves a job, however late in the tick it is claimed.
 *
 * Model replies are slowed with fake timers (setTimeout and clearTimeout only), advanced a second at
 * a time until the tick answers. ctx.clock, which the tick's own budget reads, moves only when a test
 * moves it.
 */

describe("an extraction inside one cron tick", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset();
  });
  afterAll(async () => {
    vi.useRealTimers();
    await t.close();
  });

  /** The production extraction handler; every other kind succeeds at once, so the tick runs only what a test adds. */
  function tickHandlers(overrides: Partial<Record<JobKind, JobHandler>> = {}): Record<JobKind, JobHandler> {
    const quick = Object.fromEntries(JOB_KINDS.map((kind) => [kind, { run: async () => {} }])) as unknown as Record<JobKind, JobHandler>;
    return { ...quick, extract_interview: jobHandlers.extract_interview, ...overrides };
  }

  function after<T>(ms: number, value: T): Promise<T> {
    return new Promise((resolve) => setTimeout(() => resolve(value), ms));
  }

  /** Lets pending database work finish (setImmediate isn't faked), so only the model's replies take fake time. */
  async function settle(): Promise<void> {
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  }

  /** Runs one tick, moving fake time on a second at a time until it answers; returns how long that took. */
  async function runTick(handlers: Record<JobKind, JobHandler>) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let answered = false;
      const running = runCronTick(t.ctx, { handlers }).finally(() => {
        answered = true;
      });
      let elapsedMs = 0;
      for (; elapsedMs <= CRON_TICK_LIMITS.deadlineMs; elapsedMs += 1_000) {
        await settle();
        if (answered) break;
        await vi.advanceTimersByTimeAsync(1_000);
      }
      if (!answered) throw new Error("The tick didn't answer by its deadline.");
      return { result: await running, elapsedMs };
    } finally {
      // The invocation is over: whatever it left running never comes back.
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  }

  async function jobRow(id: string) {
    const [row] = await t.ctx.db.select().from(jobs).where(eq(jobs.id, id));
    return row!;
  }

  it("finishes a 100-second extraction inside its tick, on one attempt and one paid call", async () => {
    const fx = await makeEndedInterview(t);
    const { id } = await enqueueJob(t.ctx, { kind: "extract_interview", payload: { interviewId: fx.interviewId } });
    // Longer than the 50 seconds a tick used to give a job: then every tick cut it off, five times.
    t.llm.setHandler("extraction", () => after(100_000, reply()));

    const { result, elapsedMs } = await runTick(tickHandlers());

    expect(result).toMatchObject({ claimed: 4, done: 4, retried: 0, failed: 0, deferred: 0 });
    expect(elapsedMs).toBeGreaterThanOrEqual(100_000);
    expect(elapsedMs).toBeLessThan(CRON_TICK_LIMITS.deadlineMs);
    expect(await jobRow(id)).toMatchObject({ status: "done", attempts: 1, lastError: null });
    expect((await interviewRow(t, fx.interviewId)).extractionStatus).toBe("done");
    expect(await interviewItems(t, fx.interviewId)).toHaveLength(1);
    const calls = t.llm.calls.filter((call) => call.purpose === "extraction");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.timeoutMs).toBe(EXTRACTION_TIMEOUT_MS);
  });

  it("gives an extraction claimed at the tick's last moment both its model attempts, and records the outcome", async () => {
    // A job ahead of it uses the tick's claiming time all but a millisecond.
    const runAt = new Date(t.clock.now().getTime() - 60_000);
    await enqueueJob(t.ctx, { kind: "send_report_ready", payload: {}, runAt });
    const fx = await makeEndedInterview(t);
    const { id } = await enqueueJob(t.ctx, { kind: "extract_interview", payload: { interviewId: fx.interviewId }, runAt: new Date(runAt.getTime() + 1) });
    const takesClaimingTime: JobHandler = {
      async run() {
        t.clock.advance(CRON_TICK_LIMITS.maxMs - 1);
      },
    };
    // Each attempt runs to its timeout: the longest an extraction can take.
    const timedOut: LlmJsonResult = { ok: false, reason: "timeout", latencyMs: EXTRACTION_TIMEOUT_MS, detail: "APIConnectionTimeoutError" };
    t.llm.setHandler("extraction", () => after(EXTRACTION_TIMEOUT_MS, timedOut));

    const { result, elapsedMs } = await runTick(tickHandlers({ send_report_ready: takesClaimingTime }));

    // Both attempts ran to the end and the failure was recorded as the extraction's own, to be retried
    // with backoff, rather than the tick cutting the job off.
    expect(t.llm.calls.filter((call) => call.purpose === "extraction")).toHaveLength(EXTRACTION_ATTEMPTS);
    expect(elapsedMs).toBeGreaterThanOrEqual(EXTRACTION_ATTEMPTS * EXTRACTION_TIMEOUT_MS);
    expect(elapsedMs).toBeLessThan(CRON_TICK_LIMITS.deadlineMs - (CRON_TICK_LIMITS.maxMs - 1));
    expect(result).toMatchObject({ retried: 1, failed: 0 });
    expect(await jobRow(id)).toMatchObject({ status: "queued", attempts: 1, lastError: "ExtractionError" });
  });
});
