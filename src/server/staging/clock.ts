import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import { testSettings } from "../db/schema";

/**
 * The test environment's clock (APP_ENV=staging): real time plus an offset kept in test_settings, so
 * the founder can move time forward and watch links expire and reports release. Every service reads
 * it through ctx.clock as usual, so everything follows it: links, the 7-day rule, sessions, sign-in
 * links, rate-limit windows. Only a run's time limits and job locks keep to real time (realNow() in
 * clock.ts): the host's limits don't move with the offset, and neither does a runner's work.
 *
 * The offset lives in Postgres because each request may run on a different, short-lived instance.
 * Each instance reads it when its context is created and again (getAppContext, the job loops) before
 * each request, page or tick, trusting a read for CLOCK_OFFSET_CACHE_MS of real time at most, so
 * every instance agrees within a second of a jump. Only staging/time-travel.ts moves it, always
 * forward; a reset (staging/reset.ts) sets it back to zero as it deletes the data it dated.
 */

/** The test_settings key holding the offset, as { offsetMs }. */
export const CLOCK_SETTING_KEY = "clock";

/** How long an instance trusts the offset it last read, in real time. */
export const CLOCK_OFFSET_CACHE_MS = 1_000;

const ClockSetting = z.object({ offsetMs: z.number().int().nonnegative() });

/**
 * Marks an OffsetClock. A registered symbol rather than instanceof: Next.js can load this module more
 * than once in one process (pages and route handlers are bundled apart), while the context holding
 * the clock is shared through globalThis.
 */
const OFFSET_CLOCK = Symbol.for("dating-feedback.offset-clock");

export class OffsetClock implements Clock {
  readonly [OFFSET_CLOCK] = true;
  private offsetMs = 0;
  /** Real time (base clock ms) of the last read, or null before the first. */
  private readAt: number | null = null;
  /** The read in flight, which concurrent requests on this instance share. */
  private reading: Promise<void> | null = null;
  /** Counts adopt() calls, so a read that started before this instance's own jump can't undo it. */
  private generation = 0;

  /** `base` is real time: the system clock, or a test's fake clock standing in for it. */
  constructor(
    private readonly db: Db,
    private readonly base: Clock,
  ) {}

  now(): Date {
    return new Date(this.base.now().getTime() + this.offsetMs);
  }

  /** Real time, which the offset is added to (Clock.realNow). */
  realNow(): Date {
    return this.base.now();
  }

  /** How far ahead of real time the test clock runs, in ms. */
  get offset(): number {
    return this.offsetMs;
  }

  /**
   * Reads the offset again unless this instance read it under CLOCK_OFFSET_CACHE_MS ago. A base
   * clock that went backwards (a test resetting its fake clock) counts as stale.
   */
  async refresh(): Promise<void> {
    const at = this.base.now().getTime();
    if (this.readAt !== null && at >= this.readAt && at - this.readAt < CLOCK_OFFSET_CACHE_MS) return;
    this.reading ??= this.read(at).finally(() => {
      this.reading = null;
    });
    await this.reading;
  }

  /** Takes an offset this instance has just written (a jump or a reset), so it needn't read it back. */
  adopt(offsetMs: number, at: number = this.base.now().getTime()): void {
    this.generation += 1;
    this.offsetMs = offsetMs;
    this.readAt = at;
  }

  private async read(at: number): Promise<void> {
    const generation = this.generation;
    const offsetMs = await readClockOffset(this.db);
    // What this instance wrote while the read was out is newer than what the read saw.
    if (generation !== this.generation) return;
    this.offsetMs = offsetMs;
    this.readAt = at;
  }
}

export function isOffsetClock(clock: Clock): clock is OffsetClock {
  return (clock as Partial<Record<typeof OFFSET_CLOCK, unknown>>)[OFFSET_CLOCK] === true;
}

/**
 * The stored offset; 0 before the first jump. A value that isn't a whole number of ms (it can only get
 * there by hand) also reads as 0, so the test environment keeps working and the next jump or reset
 * writes a good one.
 */
export async function readClockOffset(db: Db): Promise<number> {
  const [row] = await db.select({ value: testSettings.value }).from(testSettings).where(eq(testSettings.key, CLOCK_SETTING_KEY));
  return parseClockSetting(row?.value);
}

export function parseClockSetting(value: unknown): number {
  const parsed = ClockSetting.safeParse(value);
  return parsed.success ? parsed.data.offsetMs : 0;
}

export function clockSetting(offsetMs: number): z.infer<typeof ClockSetting> {
  return { offsetMs };
}
