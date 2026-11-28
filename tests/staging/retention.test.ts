import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { RETENTION } from "@/lib/domain";
import { addDays, DAY_MS } from "@/server/clock";
import { themeItems } from "@/server/db/schema";
import { jumpTestClock, runDueWorkNow } from "@/server/staging";
import { createStagingTestContext, type StagingTestContext } from "../helpers/context";
import { makeDate, makeRequest, makeResponse, makeUser } from "../helpers/fixtures";
import { interviewRow, makeInterview, makeItem } from "../retention/support";

/**
 * Transcripts and paraphrases in the test environment: kept for review however far the clock jumps,
 * yet still deleted 14 and 90 days of real time after the interview (CLAUDE.md invariant 6). A jump
 * moves their purge times forward with it, and the retention jobs' age backstops there take only
 * rows that never got a purge time.
 */

const REAL_NOW = "2026-11-02T15:00:00.000Z";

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

/** A finished interview with its transcript and one paraphrased theme item, as extraction leaves them. */
async function interviewed(spec: { purgeAfter?: Date | null; paraphrasePurgeAfter?: Date | null } = {}) {
  const now = t.ctx.clock.now();
  const user = await makeUser(t.ctx);
  const request = await makeRequest(t.ctx, await makeDate(t.ctx, user.id));
  const response = await makeResponse(t.ctx, request);
  const interview = await makeInterview(t.ctx, { id: response.id, requestId: request.id }, { startedAt: now, endedAt: now, purgeAfter: spec.purgeAfter });
  const item = await makeItem(t.ctx, response.id, {
    interviewId: interview.id,
    paraphrasePurgeAfter: spec.paraphrasePurgeAfter === undefined ? addDays(now, RETENTION.paraphraseDays) : spec.paraphrasePurgeAfter,
  });
  return { interviewId: interview.id, itemId: item.id };
}

async function itemRow(id: string) {
  const [row] = await t.ctx.db.select().from(themeItems).where(eq(themeItems.id, id));
  return row;
}

describe("transcripts and paraphrases in the test environment", () => {
  it("survive any jump: their purge times move forward with the clock", async () => {
    const { interviewId, itemId } = await interviewed();
    await jumpTestClock(t.ctx, { jump: "to", at: "2027-03-01T15:00:00.000Z" });
    await runDueWorkNow(t.ctx);

    const interview = await interviewRow(t.ctx, interviewId);
    expect(interview?.transcriptEnc).not.toBeNull();
    const shift = new Date("2027-03-01T15:00:00.000Z").getTime() - new Date(REAL_NOW).getTime();
    expect(interview?.transcriptPurgeAfter?.getTime()).toBe(addDays(new Date(REAL_NOW), RETENTION.transcriptDays).getTime() + shift);
    const item = await itemRow(itemId);
    expect(item?.paraphraseEnc).not.toBeNull();
    expect(item?.paraphrasePurgeAfter?.getTime()).toBe(addDays(new Date(REAL_NOW), RETENTION.paraphraseDays).getTime() + shift);
  });

  it("still go 14 and 90 days of real time after the interview, jumps or not", async () => {
    const { interviewId, itemId } = await interviewed();
    await jumpTestClock(t.ctx, { jump: "seven_days" });
    await jumpTestClock(t.ctx, { jump: "next_release" });

    t.clock.advance(RETENTION.transcriptDays * DAY_MS - 60_000);
    await runDueWorkNow(t.ctx);
    expect((await interviewRow(t.ctx, interviewId))?.transcriptEnc).not.toBeNull();

    t.clock.advance(60_000);
    await runDueWorkNow(t.ctx);
    expect((await interviewRow(t.ctx, interviewId))?.transcriptEnc).toBeNull();
    expect((await itemRow(itemId))?.paraphraseEnc).not.toBeNull();

    t.clock.set(addDays(new Date(REAL_NOW), RETENTION.paraphraseDays));
    await runDueWorkNow(t.ctx);
    expect((await itemRow(itemId))?.paraphraseEnc).toBeNull();
  });

  it("are still caught by the backstops when they never got a purge time", async () => {
    const { interviewId, itemId } = await interviewed({ purgeAfter: null, paraphrasePurgeAfter: null });
    await jumpTestClock(t.ctx, { jump: "to", at: "2027-03-01T15:00:00.000Z" });
    expect((await interviewRow(t.ctx, interviewId))?.transcriptEnc).toBeNull();
    expect((await itemRow(itemId))?.paraphraseEnc).toBeNull();
  });
});
