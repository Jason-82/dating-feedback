-- Locks down Supabase's automatic API (its REST and GraphQL endpoints), which serves the public
-- schema to the anon and authenticated roles with the project's public API key. The app never uses
-- that API: it connects as the tables' owner, whom row level security doesn't apply to, so nothing
-- here changes what the app can do.
--
-- 1. Row level security on every table in the public schema, with no policies, so any other role
--    that isn't exempt from RLS can read or change no rows. This covers every table that exists when it
--    runs; a later migration that adds a table must enable it there too (tests/infra/supabase-lockdown.test.ts
--    fails until it does).
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.tablename);
  END LOOP;
END $$;
--> statement-breakpoint
-- 2. Where Supabase's API roles exist, every privilege they hold on the public schema's tables,
--    sequences and functions is revoked, and so is what Supabase grants them by default on objects
--    the migrating role creates later. Plain Postgres and the embedded PGlite have no such roles,
--    so there this does nothing. A function would still be callable through PUBLIC's default
--    EXECUTE: the app defines none, and a later one must revoke that too (the same test checks).
DO $$
DECLARE
  api_role text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', api_role);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', api_role);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', api_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', api_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', api_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I', api_role);
    END IF;
  END LOOP;
END $$;
