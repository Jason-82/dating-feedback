import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { jobs } from "@/server/db/schema";
import { enqueueJob } from "@/server/jobs/queue";
import { runCronTick, runDueJobs } from "@/server/jobs/runner";
import { runDailyMaintenance } from "@/server/retention/maintenance";
import { createTestContext, type TestContext } from "../helpers/context";
import { answerChat, answerQuickOnly, emptyCounts, testTableCounts } from "../staging/ai-support";

/**
 * Everywhere but the test environment the AI testing tools are inert (final design G1, G6, G10):
 * no recorder and no call log in the context, nothing written to a test table by a whole quick
 * answer, chat and extraction, and a stray job of the tools' kind fails at once, calling no model
 * and loading none of their code.
 */

// The tools' own modules, which only the test environment may load. Nothing in this file imports
// them, so a factory that runs means production code loaded one.
const loaded = vi.hoisted(() => new Set<string>());
vi.mock("@/server/staging/ai/recorder", () => {
  loaded.add("recorder");
  return { createTestRecorder: vi.fn(), withCallLog: vi.fn() };
});
vi.mock("@/server/staging/ai/runs", () => {
  loaded.add("runs");
  return { runTestExtractionJob: vi.fn(), failTestExtractionJob: vi.fn() };
});

describe("the AI testing tools outside the test environment", () => {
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

  it("put no recorder in the context and load none of their code", () => {
    expect(t.ctx.testRecorder).toBeUndefined();
    expect("testRecorder" in t.ctx).toBe(false);
    expect(loaded.size).toBe(0);
  });

  it("write nothing to a test table through a quick answer, a chat, its extraction, a tick and the daily run", async () => {
    await answerQuickOnly(t);
    const chat = await answerChat(t);
    expect(chat.turns.at(-1)).toMatchObject({ ended: true });
    // The chat made its model calls (three turns and the extraction) through the real context.
    expect(t.llm.calls.map((call) => call.purpose)).toEqual(["interview_turn", "interview_turn", "interview_turn", "extraction"]);
    await runCronTick(t.ctx);
    await runDailyMaintenance(t.ctx, "2026-11-02");
    expect(await testTableCounts(t.ctx)).toEqual(emptyCounts());
    expect(loaded.size).toBe(0);
  });

  it("fail a stray job of their kind at once, without a retry, a model call or their code", async () => {
    const { id } = await enqueueJob(t.ctx, { kind: "run_test_extraction", payload: { target: "experiments", id: randomUUID() }, maxAttempts: 3 });
    expect(await runDueJobs(t.ctx)).toEqual({ claimed: 1, done: 0, retried: 0, failed: 1, deferred: 0 });
    const [job] = await t.ctx.db.select().from(jobs).where(eq(jobs.id, id));
    expect(job).toMatchObject({ status: "failed", attempts: 1, lastError: "PermanentJobError" });
    expect(t.llm.calls).toEqual([]);
    expect(loaded.size).toBe(0);
    expect(await testTableCounts(t.ctx)).toEqual(emptyCounts());
  });
});
