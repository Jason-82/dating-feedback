import { loadDatabaseConfig } from "../src/server/config";
import { migrateDatabase, openDatabase } from "../src/server/db/client";
import { consoleLogger } from "../src/server/logger";

// Applies committed migrations (./drizzle) to the migration URL (DATABASE_MIGRATION_URL, else
// POSTGRES_URL_NON_POOLING, else the runtime URL), or to the embedded PGlite database when none is set.
//
// On Vercel it runs before `next build` (npm run vercel-build), so it reads only the database's
// variables, never the app's other secrets, and a failed migration fails the build: the previous
// deployment stays live. There a missing URL is an error rather than a throwaway PGlite database.
async function main() {
  const config = loadDatabaseConfig();
  const url = config.databaseMigrationUrl;
  if (!url && (process.env.VERCEL || config.env === "production")) {
    throw new Error("No database to migrate: set DATABASE_MIGRATION_URL or DATABASE_URL (or connect the Supabase integration).");
  }
  const handle = await openDatabase({ databaseUrl: url, pgliteDataDir: config.pgliteDataDir, sslCa: config.databaseSslCa, logger: consoleLogger });
  try {
    await migrateDatabase(handle);
    console.log(`Migrations applied (${handle.kind}).`);
  } finally {
    await handle.close();
  }
}

main().catch((error) => {
  console.error("Migration failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
