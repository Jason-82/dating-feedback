import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { allTimeViews, jobs, responses } from "@/server/db/schema";
import { releaseMonthlyReports } from "@/server/reports/release";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeUser } from "../helpers/fixtures";
import { answer, DEC, DEC_RELEASE, EASY, makeUnansweredLink, reportRow, resetDatabase } from "./support";

/**
 * A failure part-way through one requester's release (here, queueing the email job) must roll back
 * everything for that requester and leave everyone else's report alone. The queue is the real one,
 * wrapped so a test can make its next calls fail.
 */
const injected = vi.hoisted(() => ({ failuresLeft: 0 }));

vi.mock("@/server/jobs/queue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/jobs/queue")>();
  return {
    ...actual,
    enqueueJob: async (...args: Parameters<typeof actual.enqueueJob>) => {
      if (injected.failuresLeft > 0) {
        injected.failuresLeft -= 1;
        throw new Error("injected failure");
      }
      return actual.enqueueJob(...args);
    },
  };
});

describe("monthly release failures", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await resetDatabase(t);
    injected.failuresLeft = 0;
  });
  afterAll(async () => {
    await t.close();
  });

  async function qualifyingRequester() {
    const user = await makeUser(t.ctx);
    for (let i = 0; i < 3; i += 1) await answer(t.ctx, user.id, [EASY]);
    await makeUnansweredLink(t.ctx, user.id);
    return user;
  }

  it("rolls back a failed requester completely, releases the others, and retries on the rerun", async () => {
    const [first, second] = [await qualifyingRequester(), await qualifyingRequester()].sort((a, b) => (a.id < b.id ? -1 : 1));
    if (!first || !second) throw new Error("expected two requesters");

    // Requesters are released in id order, so the first one's email job is the one that fails.
    injected.failuresLeft = 1;
    t.clock.set(DEC_RELEASE);
    await expect(releaseMonthlyReports(t.ctx, DEC)).rejects.toThrow("Report release failed for 1 requester(s)");

    expect(await reportRow(t.ctx, first.id, DEC)).toBeUndefined();
    const firstResponses = await t.ctx.db.select().from(responses).where(eq(responses.userId, first.id));
    expect(firstResponses.map((response) => response.reportId)).toEqual([null, null, null]);
    expect(await t.ctx.db.select().from(allTimeViews).where(eq(allTimeViews.userId, first.id))).toEqual([]);
    expect(await reportRow(t.ctx, second.id, DEC)).toBeDefined();
    expect(await t.ctx.db.select().from(jobs).where(eq(jobs.kind, "send_report_ready"))).toHaveLength(1);
    expect(t.logger.entries).toContainEqual({
      level: "error",
      event: "report_release_failed",
      fields: { user_id: first.id, period: DEC, error_name: "Error" },
    });

    // The job's retry releases the one that failed and leaves the other as it was.
    const secondReport = await reportRow(t.ctx, second.id, DEC);
    expect(await releaseMonthlyReports(t.ctx, DEC)).toEqual({ released: 1, skipped: 0 });
    expect(await reportRow(t.ctx, first.id, DEC)).toBeDefined();
    expect(await reportRow(t.ctx, second.id, DEC)).toEqual(secondReport);
    expect(await t.ctx.db.select().from(jobs).where(eq(jobs.kind, "send_report_ready"))).toHaveLength(2);
  });
});
