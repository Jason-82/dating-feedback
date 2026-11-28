import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { TestClockJumpBody, TestClockState } from "@/lib/contracts";
import { addMs, DAY_MS, MINUTE_MS } from "../clock";
import type { AppContext } from "../context";
import type { Db } from "../db/client";
import { interviews, testSettings, themeItems } from "../db/schema";
import { AppError } from "../errors";
import { nextReleaseInstant } from "../reports/periods";
import { CLOCK_SETTING_KEY, clockSetting, isOffsetClock, parseClockSetting, type OffsetClock } from "./clock";
import { assertStaging } from "./environment";
import { runDueWorkNow, type JobsRun } from "./jobs";

/**
 * Moving the test environment's clock forward (the test panel's jump buttons). Time only ever moves
 * forward here: every jump is checked against the stored offset under a row lock, so two jumps at
 * once (two instances, two tabs) both land and neither undoes the other. After a jump, due work runs
 * at once (runDueWorkNow), so links expire, reminders queue and reports release straight away.
 *
 * Transcripts and paraphrases keep to real time. Their 14- and 90-day limits (CLAUDE.md invariant 6)
 * protect people, and a responder in the test environment may be a real one despite the banner, so a
 * jump moves their purge times forward by the jump too: jumping never deletes them, so the founder can
 * still review them, and each still goes 14 or 90 days of real time after its interview. For the
 * same reason the retention jobs' age-based backstops take only rows with no purge time here
 * (retention/maintenance.ts).
 */

/** The farthest the test clock may run ahead of real time, so a mistyped year can't break everything. */
export const MAX_TEST_CLOCK_OFFSET_DAYS = 3650;

export interface TestClockJumpResult {
  clock: TestClockState;
  ran: JobsRun;
}

/** The test time, how far ahead it runs, and the next release. Staging only. */
export function testClockState(ctx: Pick<AppContext, "config" | "clock">): TestClockState {
  assertStaging(ctx);
  const clock = offsetClockOf(ctx);
  const now = clock.now();
  return { now: now.toISOString(), offsetMs: clock.offset, nextReleaseAt: nextReleaseInstant(now).toISOString() };
}

/**
 * Moves the clock forward as `jump` says, then runs due work. A target that isn't later than the test
 * time (another tab may have jumped past it) is refused.
 */
export async function jumpTestClock(ctx: AppContext, jump: TestClockJumpBody): Promise<TestClockJumpResult> {
  assertStaging(ctx);
  const clock = offsetClockOf(ctx);
  const offsetMs = await ctx.db.transaction(async (tx) => {
    const current = await lockClockOffset(tx);
    const realNow = clock.realNow().getTime();
    const target = jumpTarget(jump, new Date(realNow + current)).getTime();
    if (target <= realNow + current) throw new AppError("bad_request", "Pick a time after the test environment's current time.");
    const next = target - realNow;
    if (next > MAX_TEST_CLOCK_OFFSET_DAYS * DAY_MS) {
      throw new AppError("bad_request", `The test clock can run at most ${MAX_TEST_CLOCK_OFFSET_DAYS / 365} years ahead of real time.`);
    }
    await tx.update(testSettings).set({ value: clockSetting(next) }).where(eq(testSettings.key, CLOCK_SETTING_KEY));
    await keepRetentionOnRealTime(tx, next - current);
    return next;
  });
  clock.adopt(offsetMs);
  ctx.logger.info("test_clock_moved", { offset_ms: offsetMs, jump: jump.jump });
  const ran = await runDueWorkNow(ctx);
  return { clock: testClockState(ctx), ran };
}

/** The clock of a test environment's context; anything else is a wiring mistake. */
export function offsetClockOf(ctx: Pick<AppContext, "clock">): OffsetClock {
  if (!isOffsetClock(ctx.clock)) throw new Error("The test environment's context has no offset clock");
  return ctx.clock;
}

function jumpTarget(jump: TestClockJumpBody, testNow: Date): Date {
  switch (jump.jump) {
    case "one_day":
      return addMs(testNow, DAY_MS);
    case "seven_days":
      return addMs(testNow, 7 * DAY_MS);
    case "next_release":
      // A minute past the release instant, so the monthly job is due when the run starts.
      return addMs(nextReleaseInstant(testNow), MINUTE_MS);
    case "to":
      return new Date(jump.at);
  }
}

/** The stored offset, its row locked until the transaction ends (created at 0 the first time). */
async function lockClockOffset(tx: Db): Promise<number> {
  await tx.insert(testSettings).values({ key: CLOCK_SETTING_KEY, value: clockSetting(0) }).onConflictDoNothing();
  const [row] = await tx
    .select({ value: testSettings.value })
    .from(testSettings)
    .where(eq(testSettings.key, CLOCK_SETTING_KEY))
    .for("update");
  return parseClockSetting(row?.value);
}

/**
 * Moves every transcript's and paraphrase's purge time forward by the jump, so it still falls 14 or
 * 90 days of real time after the interview. A purge time written by another instance during the jump
 * may miss the shift; that content then goes early, never late.
 */
async function keepRetentionOnRealTime(tx: Db, deltaMs: number): Promise<void> {
  const later = (column: AnyPgColumn) => sql`${column} + ${deltaMs}::double precision * interval '1 millisecond'`;
  await tx
    .update(interviews)
    .set({ transcriptPurgeAfter: later(interviews.transcriptPurgeAfter) })
    .where(and(isNotNull(interviews.transcriptEnc), isNotNull(interviews.transcriptPurgeAfter)));
  await tx
    .update(themeItems)
    .set({ paraphrasePurgeAfter: later(themeItems.paraphrasePurgeAfter) })
    .where(and(isNotNull(themeItems.paraphraseEnc), isNotNull(themeItems.paraphrasePurgeAfter)));
}
