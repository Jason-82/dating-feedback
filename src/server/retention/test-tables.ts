import { sql } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import type { AppContext } from "../context";
import { isStaging } from "../config";
import { rowsOf } from "../db/client";
import { TEST_ENVIRONMENT_TABLES } from "../db/schema";
import { errorFields } from "../logger";

/**
 * Only the test environment writes its tables (the outbox, its settings, the AI testing tools'
 * recordings and test cases). Anywhere else they must stay empty, so a test environment's database
 * handed to production (README: `delete from database_environment;`) never keeps a test case, a
 * recorded reply or a pretend email. The daily maintenance empties them there (final design G10).
 */

/** Thrown after every table was tried when at least one couldn't be emptied, so the daily run retries. */
export class TestTablesNotEmptiedError extends Error {
  constructor() {
    super("Some test environment tables couldn't be emptied.");
    this.name = "TestTablesNotEmptiedError";
  }
}

/**
 * Outside the test environment, deletes every row of every test table, children first, each in its
 * own statement so one failure doesn't hold back the rest. Returns how many rows went: 0 in the test
 * environment, which keeps them, and 0 elsewhere on every normal day.
 */
export async function emptyTestTablesOutsideTestEnvironment(ctx: Pick<AppContext, "db" | "config" | "logger">): Promise<number> {
  if (isStaging(ctx.config)) return 0;
  let rows = 0;
  let failed = false;
  for (const table of TEST_ENVIRONMENT_TABLES) {
    try {
      const result = await ctx.db.execute(sql`with gone as (delete from ${table} returning 1) select count(*)::int as n from gone`);
      rows += Number(rowsOf<{ n: number }>(result)[0]?.n ?? 0);
    } catch (error) {
      failed = true;
      ctx.logger.warn("test_table_empty_failed", { table: getTableConfig(table).name, ...errorFields(error) });
    }
  }
  if (rows > 0) ctx.logger.info("test_tables_emptied", { rows });
  if (failed) throw new TestTablesNotEmptiedError();
  return rows;
}
