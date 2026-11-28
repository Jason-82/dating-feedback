import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addDays, DAY_MS, MINUTE_MS } from "@/server/clock";
import { runCronTick } from "@/server/jobs/runner";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeDate, makeRequest, makeResponse, makeUser } from "../helpers/fixtures";
import { interviewRow, makeInterview } from "./support";

// Acceptance criterion: "Transcripts are gone 14 days after the interview (deletion job plus a test)".
// This drives the real scheduler, runner and job handlers; only entry points owned by other modules
// that the scheduled jobs also call are stubbed.
vi.mock("@/server/dates/reminders", () => ({ queueNoReplyReminders: vi.fn(async () => 0), sendNoReplyReminder: vi.fn() }));
vi.mock("@/server/interview/service", () => ({ sweepStaleInterviews: vi.fn(async () => 0) }));
vi.mock("@/server/reports/release", () => ({
  releaseMonthlyReports: vi.fn(async () => ({ released: 0, skipped: 0 })),
  sendReportReadyEmail: vi.fn(),
}));
vi.mock("@/server/extraction/extract", () => ({ runExtraction: vi.fn(), markExtractionFailed: vi.fn() }));

describe("acceptance: transcripts are gone 14 days after the interview", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset("2026-11-10T16:20:00.000Z");
  });
  afterAll(async () => {
    await t.close();
  });

  async function interviewEndingNow(purgeAfter?: Date | null) {
    const user = await makeUser(t.ctx);
    const request = await makeRequest(t.ctx, await makeDate(t.ctx, user.id));
    const response = await makeResponse(t.ctx, request, { items: [{ code: "positive.fun", polarity: "positive" }] });
    const endedAt = t.clock.now();
    return makeInterview(t.ctx, { id: response.id, requestId: request.id }, { startedAt: new Date(endedAt.getTime() - 6 * MINUTE_MS), endedAt, purgeAfter });
  }

  it("the scheduled jobs delete a transcript within a minute of its 14 days, not before", async () => {
    // As the interview service sets it when the chat ends.
    const interview = await interviewEndingNow();
    const fourteenDaysLater = addDays(t.clock.now(), 14);

    t.clock.set(new Date(fourteenDaysLater.getTime() - MINUTE_MS));
    await runCronTick(t.ctx);
    expect((await interviewRow(t.ctx, interview.id))?.transcriptEnc).not.toBeNull();

    t.clock.set(new Date(fourteenDaysLater.getTime() + 1000));
    const tick = await runCronTick(t.ctx);
    expect(tick.failed).toBe(0);
    expect(await interviewRow(t.ctx, interview.id)).toMatchObject({ transcriptEnc: null, transcriptDeletedAt: t.clock.now() });
  });

  it("the daily job deletes a transcript that never got a purge time, by the first run after its 14 days", async () => {
    const interview = await interviewEndingNow(null);

    t.clock.set(new Date(addDays(t.clock.now(), 14).getTime() - MINUTE_MS));
    await runCronTick(t.ctx);
    expect((await interviewRow(t.ctx, interview.id))?.transcriptEnc).not.toBeNull();

    // The next daily run, at 15:00 UTC.
    t.clock.set(new Date(Date.UTC(2026, 10, 25, 15, 0, 30)));
    expect(t.clock.now().getTime() - (await interviewRow(t.ctx, interview.id))!.endedAt!.getTime()).toBeLessThan(15 * DAY_MS);
    await runCronTick(t.ctx);
    expect((await interviewRow(t.ctx, interview.id))?.transcriptEnc).toBeNull();
  });
});
