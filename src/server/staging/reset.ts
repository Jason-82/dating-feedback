import { inArray, is, sql } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import type { TestClockState } from "@/lib/contracts";
import { createSession, type CreatedSession } from "../auth/sessions";
import { realNow } from "../clock";
import type { AppContext } from "../context";
import { claimDatabaseEnvironment } from "../db/environment-marker";
import * as schema from "../db/schema";
import { AppError } from "../errors";
import { assertStaging, passcodeMatches } from "./environment";
import { offsetClockOf, testClockState } from "./time-travel";

/**
 * The test panel's reset: every table emptied but the staff accounts (so the founder can sign straight
 * back in), the taxonomy (a migration's seed) and the mark saying the database is the test
 * environment's (db/environment-marker.ts), and the clock back on real time. The migration history
 * lives in the "drizzle" schema, which this never touches.
 *
 * The AI testing tools' test cases stay too, with their runs and results: they are copies staff
 * saved on purpose, kept until staff delete them (CLAUDE.md invariant 6). Everything else those tools
 * recorded goes with the chats it was about.
 *
 * The tables come from the schema itself, so a table added later is emptied too. One TRUNCATE takes
 * them all at once, which their foreign keys require; the kept tables reference only the staff
 * accounts and each other. Sessions go with everything else, since they were dated by the clock that
 * is going back, so the staff member who reset gets a fresh one.
 */

const KEPT_TABLES = new Set(
  [schema.staffUsers, schema.taxonomy, schema.databaseEnvironment, schema.testCases, schema.testCaseRuns, schema.testCaseResults].map(
    (table) => getTableConfig(table).name,
  ),
);

/** Every table a reset empties. */
export const RESET_TABLES: readonly string[] = Object.values(schema as Record<string, unknown>)
  .filter((value): value is PgTable => is(value, PgTable))
  .map((table) => getTableConfig(table).name)
  .filter((name) => !KEPT_TABLES.has(name))
  .sort();

export const WRONG_PASSCODE_MESSAGE = "That isn't the test environment's passcode.";

export async function resetTestEnvironment(
  ctx: AppContext,
  input: { passcode: string; staffId: string },
): Promise<{ session: CreatedSession; clock: TestClockState }> {
  assertStaging(ctx);
  if (!passcodeMatches(ctx.config, input.passcode)) throw new AppError("forbidden", WRONG_PASSCODE_MESSAGE);
  // Again, right before emptying it: the database must still be the test environment's own.
  await claimDatabaseEnvironment(ctx, "staging");
  const clock = offsetClockOf(ctx);
  await ctx.db.transaction(async (db) => {
    await db.execute(sql.raw(`truncate table ${RESET_TABLES.map(quoteIdentifier).join(", ")}`));
    await cancelUnfinishedTestCaseRuns({ db, clock });
  });
  clock.adopt(0);
  const session = await createSession(ctx, { staffId: input.staffId });
  ctx.logger.info("test_environment_reset", { staff_id: input.staffId, tables: RESET_TABLES.length });
  return { session, clock: testClockState(ctx) };
}

/**
 * The TRUNCATE deleted the jobs that would have run what was still to run, so it never will: it is
 * cancelled (a batch still running elsewhere then finds that and keeps nothing). Real time, as the
 * kept tables are.
 */
async function cancelUnfinishedTestCaseRuns(ctx: Pick<AppContext, "db" | "clock">): Promise<void> {
  const now = realNow(ctx.clock);
  const unfinished = ["queued", "running"];
  await ctx.db
    .update(schema.testCaseResults)
    .set({ status: "cancelled", finishedAt: now })
    .where(inArray(schema.testCaseResults.status, unfinished));
  await ctx.db
    .update(schema.testCaseRuns)
    .set({ status: "cancelled", waiting: null, finishedAt: now })
    .where(inArray(schema.testCaseRuns.status, unfinished));
}

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}
