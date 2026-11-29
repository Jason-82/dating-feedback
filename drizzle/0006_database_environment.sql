-- Which deployed environment owns this database (src/server/db/environment-marker.ts), so the test
-- environment can never run on production's database, or production on the test environment's. It
-- gets what 0003_lock_down_supabase_api gave every table before it: row level security with no
-- policies, so Supabase's automatic API serves nothing from it (0003 already took away the default
-- grants of Supabase's API roles on tables made later).
CREATE TABLE "database_environment" (
	"id" smallint PRIMARY KEY NOT NULL,
	"env" text NOT NULL,
	CONSTRAINT "database_environment_single_row_check" CHECK ("database_environment"."id" = 1),
	CONSTRAINT "database_environment_env_check" CHECK ("database_environment"."env" in ('production','staging'))
);
--> statement-breakpoint
ALTER TABLE "database_environment" ENABLE ROW LEVEL SECURITY;
