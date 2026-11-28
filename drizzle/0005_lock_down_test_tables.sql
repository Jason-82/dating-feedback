-- The test environment's tables (0004_test_environment) get what 0003_lock_down_supabase_api gave
-- every table before them: row level security with no policies, so Supabase's automatic API serves
-- nothing from them. The app owns the tables, which RLS doesn't apply to. The privileges of
-- Supabase's API roles need nothing more here: 0003 took away what they were granted by default on
-- tables the migrating role creates later, these two included.
ALTER TABLE "test_outbox" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "test_settings" ENABLE ROW LEVEL SECURITY;
