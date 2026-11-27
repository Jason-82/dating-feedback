import { defineConfig } from "drizzle-kit";

// Migrations are generated from the schema (npm run db:generate) and committed.
// They are applied by scripts/migrate.ts (Postgres) or automatically on start (embedded PGlite in dev/test).
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/server/db/schema.ts",
  out: "./drizzle",
  strict: true,
  verbose: true,
});
