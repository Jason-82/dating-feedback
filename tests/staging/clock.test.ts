import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GET as clockRoute } from "@/app/api/staff/test/clock/route";
import { DAY_MS } from "@/server/clock";
import { testSettings } from "@/server/db/schema";
import { runCronTick } from "@/server/jobs/runner";
import {
  CLOCK_OFFSET_CACHE_MS,
  CLOCK_SETTING_KEY,
  isOffsetClock,
  jumpTestClock,
  MAX_TEST_CLOCK_OFFSET_DAYS,
  readClockOffset,
  testClockState,
} from "@/server/staging";
import { createStagingTestContext, STAGING_URL, type StagingTestContext } from "../helpers/context";
import { callRoute, useContextForRoutes } from "../helpers/http";
import { secondInstance, signedInStaff } from "./support";

/**
 * The test environment's clock: real time plus an offset kept in Postgres, which every instance
 * reads at most a second late, and which only ever moves forward (a reset aside, see reset.test.ts).
 */

const REAL_NOW = "2026-11-20T10:00:00.000Z";
const at = (iso: string) => new Date(iso).getTime();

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

describe("the offset clock", () => {
  it("is the context's clock in the test environment, on real time until the first jump", async () => {
    expect(isOffsetClock(t.ctx.clock)).toBe(true);
    expect(t.ctx.clock.now().toISOString()).toBe(REAL_NOW);
    expect(testClockState(t.ctx)).toEqual({ now: REAL_NOW, offsetMs: 0, nextReleaseAt: "2026-12-01T15:00:00.000Z" });
    t.clock.advance(90_000);
    expect(t.ctx.clock.now().toISOString()).toBe("2026-11-20T10:01:30.000Z");
  });

  it("trusts a read for a second of real time, then reads the stored offset again", async () => {
    await t.ctx.clock.refresh!();
    await t.ctx.db.insert(testSettings).values({ key: CLOCK_SETTING_KEY, value: { offsetMs: 3 * DAY_MS } });
    await t.ctx.clock.refresh!();
    expect(t.ctx.clock.now().toISOString()).toBe(REAL_NOW);
    t.clock.advance(CLOCK_OFFSET_CACHE_MS);
    await t.ctx.clock.refresh!();
    expect(t.ctx.clock.now().toISOString()).toBe("2026-11-23T10:00:01.000Z");
  });

  it("keeps a jump this instance made over a read that was already under way, so it never goes back", async () => {
    const clock = (await secondInstance(t)).clock;
    t.clock.advance(CLOCK_OFFSET_CACHE_MS);
    const reading = clock.refresh();
    clock.adopt(5 * DAY_MS);
    await reading;
    expect(clock.offset).toBe(5 * DAY_MS);
  });

  it("reads a stored value it can't use as real time, so the environment keeps working", async () => {
    await t.ctx.db.insert(testSettings).values({ key: CLOCK_SETTING_KEY, value: { offsetMs: -5 } });
    expect(await readClockOffset(t.ctx.db)).toBe(0);
  });
});

describe("jumping", () => {
  it("moves forward a day, a week, to a minute past the next release, or to a chosen time, and runs what came due", async () => {
    const day = await jumpTestClock(t.ctx, { jump: "one_day" });
    expect(day.clock).toMatchObject({ now: "2026-11-21T10:00:00.000Z", offsetMs: DAY_MS });
    expect(day.ran.scheduled).toBeGreaterThan(0);
    expect((await jumpTestClock(t.ctx, { jump: "seven_days" })).clock.now).toBe("2026-11-28T10:00:00.000Z");
    expect((await jumpTestClock(t.ctx, { jump: "next_release" })).clock.now).toBe("2026-12-01T15:01:00.000Z");
    expect((await jumpTestClock(t.ctx, { jump: "next_release" })).clock.now).toBe("2027-01-01T15:01:00.000Z");
    const chosen = await jumpTestClock(t.ctx, { jump: "to", at: "2027-02-14T09:30:00.000Z" });
    expect(chosen.clock).toEqual({
      now: "2027-02-14T09:30:00.000Z",
      offsetMs: at("2027-02-14T09:30:00.000Z") - at(REAL_NOW),
      nextReleaseAt: "2027-03-01T15:00:00.000Z",
    });
    expect(await readClockOffset(t.ctx.db)).toBe(chosen.clock.offsetMs);
  });

  it("never goes back, or nowhere: a time that isn't later than the test time is refused", async () => {
    await jumpTestClock(t.ctx, { jump: "seven_days" });
    for (const target of ["2026-11-27T10:00:00.000Z", "2026-11-27T10:00:00.000Z", "2026-11-20T10:00:00.000Z"]) {
      await expect(jumpTestClock(t.ctx, { jump: "to", at: target })).rejects.toMatchObject({ code: "bad_request" });
    }
    await expect(jumpTestClock(t.ctx, { jump: "to", at: "2026-11-27T10:00:00.000Z" })).rejects.toThrow(
      "Pick a time after the test environment's current time.",
    );
    expect(await readClockOffset(t.ctx.db)).toBe(7 * DAY_MS);
    expect(t.ctx.clock.now().toISOString()).toBe("2026-11-27T10:00:00.000Z");
  });

  it("refuses to run more than ten years ahead of real time", async () => {
    await expect(jumpTestClock(t.ctx, { jump: "to", at: "2207-01-01T00:00:00.000Z" })).rejects.toMatchObject({ code: "bad_request" });
    const farthest = new Date(at(REAL_NOW) + MAX_TEST_CLOCK_OFFSET_DAYS * DAY_MS).toISOString();
    expect((await jumpTestClock(t.ctx, { jump: "to", at: farthest })).clock.now).toBe(farthest);
  });
});

describe("every instance agrees", () => {
  it("another instance sees a jump within a second, and its cron tick works at the new time", async () => {
    const other = await secondInstance(t);
    await jumpTestClock(t.ctx, { jump: "seven_days" });
    await other.clock.refresh();
    expect(other.clock.now().toISOString()).toBe(REAL_NOW);
    t.clock.advance(CLOCK_OFFSET_CACHE_MS);
    await runCronTick(other);
    expect(other.clock.now().toISOString()).toBe("2026-11-27T10:00:01.000Z");
  });

  it("route() reads the clock afresh, so a page or API answer on a stale instance shows the jump", async () => {
    const other = await secondInstance(t);
    const { cookies } = await signedInStaff(t.ctx);
    useContextForRoutes(other);
    try {
      // Two hours: a staff session lasts 12 hours of test time, so a longer jump would end this one.
      await jumpTestClock(t.ctx, { jump: "to", at: "2026-11-20T12:00:00.000Z" });
      t.clock.advance(CLOCK_OFFSET_CACHE_MS);
      const res = await callRoute(clockRoute, { path: "/api/staff/test/clock", cookies, origin: STAGING_URL });
      expect(res.status).toBe(200);
      expect(res.json.clock).toMatchObject({ now: "2026-11-20T12:00:01.000Z", offsetMs: 2 * 60 * 60 * 1000 });
    } finally {
      useContextForRoutes(t.ctx);
    }
  });

  it("jumps from two instances at once both land, and a stale instance can't take time back", async () => {
    const other = await secondInstance(t);
    await Promise.all([jumpTestClock(t.ctx, { jump: "one_day" }), jumpTestClock(other, { jump: "one_day" })]);
    expect(await readClockOffset(t.ctx.db)).toBe(2 * DAY_MS);

    // `other` last read the offset before this jump; its idea of "the future" is now the past.
    const stale = await secondInstance(t);
    await jumpTestClock(t.ctx, { jump: "seven_days" });
    await expect(jumpTestClock(stale, { jump: "to", at: "2026-11-25T10:00:00.000Z" })).rejects.toMatchObject({ code: "bad_request" });
    expect(await readClockOffset(t.ctx.db)).toBe(9 * DAY_MS);
    const later = await jumpTestClock(stale, { jump: "one_day" });
    expect(later.clock).toMatchObject({ now: "2026-11-30T10:00:00.000Z", offsetMs: 10 * DAY_MS });
  });
});
