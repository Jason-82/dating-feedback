import { systemClock } from "../src/server/clock";
import { isDeployed, loadDatabaseConfig, loadStagingStaffEmails, type DatabaseConfig } from "../src/server/config";
import { migrateDatabase, openDatabase } from "../src/server/db/client";
import { checkDatabaseEnvironment, claimDatabaseEnvironment } from "../src/server/db/environment-marker";
import { consoleLogger } from "../src/server/logger";
import { addStagingStaff } from "../src/server/staging/staff";

// Applies committed migrations (./drizzle) to the migration URL (DATABASE_MIGRATION_URL, else, in
// production and the test environment, POSTGRES_URL_NON_POOLING, else the runtime URL), or to the
// embedded PGlite database when none is set.
//
// On Vercel it runs before `next build` (npm run vercel-build), so it reads only the database's
// variables (and, in the test environment, STAFF_EMAILS), never the app's other secrets, and a failed
// migration fails the build: the previous deployment stays live. There, and wherever the app is
// deployed (production, the test environment), a missing URL is an error rather than a throwaway
// PGlite database.
//
// A database another environment has claimed (db/environment-marker.ts) is refused before anything
// is migrated, so the test environment's deploy can't change production's database, or production's
// the test environment's. After migrating, production and the test environment claim an unclaimed
// database; development and test never do.
//
// In the test environment (APP_ENV=staging) it then makes every STAFF_EMAILS address an active
// admin when it has no staff account yet, so the founder can sign in to the console after the first
// deploy. It never changes or removes an account.
async function main() {
  const config = loadDatabaseConfig();
  const staffEmails = loadStagingStaffEmails();
  const url = config.databaseMigrationUrl;
  if (!url && (process.env.VERCEL || isDeployed(config))) throw new Error(noDatabaseMessage(config));
  const handle = await openDatabase({ databaseUrl: url, pgliteDataDir: config.pgliteDataDir, sslCa: config.databaseSslCa, logger: consoleLogger });
  const marker = { db: handle.db, logger: consoleLogger };
  try {
    await checkDatabaseEnvironment(marker, config.env);
    await migrateDatabase(handle);
    console.log(`Migrations applied (${handle.kind}).`);
    await claimDatabaseEnvironment(marker, config.env);
    if (staffEmails) {
      const added = await addStagingStaff({ ...marker, clock: systemClock }, staffEmails);
      console.log(`Test environment staff: ${added} added, ${staffEmails.length - added} already there.`);
    }
  } finally {
    await handle.close();
  }
}

/** Development and test read only DATABASE_URL and DATABASE_MIGRATION_URL (config.ts), never the integration's names. */
function noDatabaseMessage(config: DatabaseConfig): string {
  return isDeployed(config)
    ? "No database to migrate: set DATABASE_MIGRATION_URL or DATABASE_URL (or connect the Supabase integration)."
    : `No database to migrate: set DATABASE_URL (the Supabase integration's variables are read only in production and staging, and this is ${config.env}).`;
}

main().catch((error) => {
  console.error("Migration failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
