import { systemClock } from "../src/server/clock";
import { isDeployed, loadDatabaseConfig, loadStagingStaffEmails } from "../src/server/config";
import { migrateDatabase, openDatabase } from "../src/server/db/client";
import { consoleLogger } from "../src/server/logger";
import { addStagingStaff } from "../src/server/staging/staff";

// Applies committed migrations (./drizzle) to the migration URL (DATABASE_MIGRATION_URL, else
// POSTGRES_URL_NON_POOLING, else the runtime URL), or to the embedded PGlite database when none is set.
//
// On Vercel it runs before `next build` (npm run vercel-build), so it reads only the database's
// variables (and, in the test environment, STAFF_EMAILS), never the app's other secrets, and a failed
// migration fails the build: the previous deployment stays live. There, and wherever the app is
// deployed (production, the test environment), a missing URL is an error rather than a throwaway
// PGlite database.
//
// In the test environment (APP_ENV=staging) it then makes every STAFF_EMAILS address an active
// admin when it has no staff account yet, so the founder can sign in to the console after the first
// deploy. It never changes or removes an account.
async function main() {
  const config = loadDatabaseConfig();
  const staffEmails = loadStagingStaffEmails();
  const url = config.databaseMigrationUrl;
  if (!url && (process.env.VERCEL || isDeployed(config))) {
    throw new Error("No database to migrate: set DATABASE_MIGRATION_URL or DATABASE_URL (or connect the Supabase integration).");
  }
  const handle = await openDatabase({ databaseUrl: url, pgliteDataDir: config.pgliteDataDir, sslCa: config.databaseSslCa, logger: consoleLogger });
  try {
    await migrateDatabase(handle);
    console.log(`Migrations applied (${handle.kind}).`);
    if (staffEmails) {
      const added = await addStagingStaff({ db: handle.db, clock: systemClock }, staffEmails);
      console.log(`Test environment staff: ${added} added, ${staffEmails.length - added} already there.`);
    }
  } finally {
    await handle.close();
  }
}

main().catch((error) => {
  console.error("Migration failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
