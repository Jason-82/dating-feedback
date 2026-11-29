import { sql } from "drizzle-orm";
import { isDeployed, type AppEnv } from "../config";
import type { Logger } from "../logger";
import { rowsOf, type Db } from "./client";
import { databaseEnvironment } from "./schema";

/**
 * Whose database this is. Pointed at production's database, the test environment (APP_ENV=staging)
 * would make its staff admins there, claim production's jobs (real people's emails would land in its
 * outbox and never be sent), run production's monthly reports early on a jump, and empty it on a
 * reset. So each database records the one deployed environment it belongs to.
 *
 * Production and the test environment claim a database that no environment has claimed, the first
 * time they deploy or start on it, and every environment refuses one that another has claimed.
 * Development and test never claim one. The app checks once per process when it opens Postgres
 * (context.ts), scripts/migrate.ts before and after it migrates, and the test environment's reset
 * and staff bootstrap check again right before they act.
 */

/** The environments that claim a database. */
export type DatabaseOwner = Extract<AppEnv, "production" | "staging">;

/** A database another environment has claimed. The message names both environments, which aren't secret. */
export class DatabaseEnvironmentMismatch extends Error {
  constructor(
    readonly appEnv: AppEnv,
    readonly databaseEnv: DatabaseOwner,
  ) {
    super(`This database belongs to ${databaseEnv}, so ${appEnv} won't use it. Check the database URL.`);
    this.name = "DatabaseEnvironmentMismatch";
  }
}

interface MarkerContext {
  db: Db;
  logger: Logger;
}

/** The environment that claimed this database; null if none has, or if no migration has made the table yet. */
export async function readDatabaseOwner(db: Db): Promise<DatabaseOwner | null> {
  const [table] = rowsOf<{ present: boolean }>(await db.execute(sql`select to_regclass('database_environment') is not null as present`));
  if (!table?.present) return null;
  const [row] = await db.select({ env: databaseEnvironment.env }).from(databaseEnvironment).limit(1);
  // The table's check constraint allows only the two owners.
  return (row?.env as DatabaseOwner | undefined) ?? null;
}

/**
 * Refuses a database another environment has claimed: logs database_environment_mismatch with the
 * two names, nothing else, and throws DatabaseEnvironmentMismatch. Changes nothing.
 */
export async function checkDatabaseEnvironment(ctx: MarkerContext, env: AppEnv): Promise<void> {
  refuseUnlessOwn(ctx, env, await readDatabaseOwner(ctx.db));
}

/**
 * Production and the test environment claim the database if no environment has, then every
 * environment refuses one another has claimed, as checkDatabaseEnvironment does; development and test
 * only check. A claim inserts the row only if it is still absent and reads it back, so of two claims
 * at once one loses. Another environment's database only ever gets reads.
 */
export async function claimDatabaseEnvironment(ctx: MarkerContext, env: AppEnv): Promise<void> {
  let owner = await readDatabaseOwner(ctx.db);
  if (owner === null && isDeployed({ env })) {
    await ctx.db.insert(databaseEnvironment).values({ id: 1, env }).onConflictDoNothing({ target: databaseEnvironment.id });
    owner = await readDatabaseOwner(ctx.db);
  }
  refuseUnlessOwn(ctx, env, owner);
}

function refuseUnlessOwn(ctx: MarkerContext, env: AppEnv, owner: DatabaseOwner | null): void {
  if (owner === null || owner === env) return;
  ctx.logger.error("database_environment_mismatch", { app_env: env, database_env: owner });
  throw new DatabaseEnvironmentMismatch(env, owner);
}
