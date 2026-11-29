import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { is, sql } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { migrateDatabase, openDatabase, rowsOf, type Db, type DbHandle } from "@/server/db/client";
import * as schema from "@/server/db/schema";
import { createTestContext, type TestContext } from "../helpers/context";

/**
 * drizzle/0003_lock_down_supabase_api.sql: Supabase serves the public schema through its automatic
 * API to the anon and authenticated roles. Every table gets row level security with no policies,
 * and where those roles exist they lose every privilege on the schema's objects, now and later.
 * A migration that adds a table must enable RLS on it too (as 0005_lock_down_test_tables does for
 * the test environment's tables, and 0006_database_environment and 0007_ai_testing_tools, through the
 * schema's enableRLS, for the environment marker and the AI testing tools' tables); the first test
 * fails until it does.
 */

const SCHEMA_TABLES = Object.values(schema as Record<string, unknown>)
  .filter((value): value is PgTable => is(value, PgTable))
  .map((table) => getTableConfig(table).name)
  .sort();

async function publicTables(db: Db): Promise<{ name: string; rls: boolean; forced: boolean }[]> {
  return rowsOf<{ name: string; rls: boolean; forced: boolean }>(
    await db.execute(sql`
      select c.relname as name, c.relrowsecurity as rls, c.relforcerowsecurity as forced
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p')
      order by c.relname
    `),
  );
}

async function policyCount(db: Db): Promise<number> {
  const [row] = rowsOf<{ n: number }>(await db.execute(sql`select count(*)::int as n from pg_policies where schemaname = 'public'`));
  return row?.n ?? 0;
}

describe("Supabase API lockdown migration", () => {
  describe("on plain Postgres (PGlite), which has no Supabase roles", () => {
    let t: TestContext;
    beforeAll(async () => {
      t = await createTestContext();
    });
    afterAll(async () => {
      await t.close();
    });

    it("enables row level security, unforced and with no policies, on every table, the schema's tables all among them", async () => {
      const tables = await publicTables(t.ctx.db);
      expect(tables.map((table) => table.name)).toEqual(expect.arrayContaining(SCHEMA_TABLES));
      expect(SCHEMA_TABLES).toEqual(
        expect.arrayContaining([
          "database_environment",
          "grouping_signals",
          "llm_call_counters",
          "rate_limit_buckets",
          "test_outbox",
          "test_settings",
          // The AI testing tools' tables (0007_ai_testing_tools, through the schema's enableRLS).
          "test_llm_calls",
          "test_interview_steps",
          "test_experiments",
          "test_extraction_attempts",
          "test_grades",
          "test_cases",
          "test_case_runs",
          "test_case_results",
        ]),
      );
      expect(tables.filter((table) => !table.rls).map((table) => table.name)).toEqual([]);
      expect(tables.filter((table) => table.forced).map((table) => table.name)).toEqual([]);
      expect(await policyCount(t.ctx.db)).toBe(0);
    });

    it("skips the privileges block: no role is made and no default privilege is set", async () => {
      const roles = rowsOf<{ rolname: string }>(
        await t.ctx.db.execute(sql`select rolname from pg_roles where rolname in ('anon', 'authenticated')`),
      );
      expect(roles).toEqual([]);
      expect(rowsOf(await t.ctx.db.execute(sql`select 1 from pg_default_acl`))).toEqual([]);
    });

    it("leaves the app, which owns the tables, reading and writing as before", async () => {
      const id = randomUUID();
      await t.ctx.db.insert(schema.rateLimitBuckets).values({ key: `lockdown:${id}`, count: 1, resetAt: t.clock.now() });
      expect(await t.ctx.db.select().from(schema.rateLimitBuckets)).toHaveLength(1);
    });
  });

  describe("on a database with Supabase's API roles and default grants", () => {
    let handle: DbHandle;
    beforeAll(async () => {
      handle = await openDatabase({ databaseUrl: null, pgliteDataDir: "memory://" });
      // What a Supabase project starts with: the API roles can use the public schema, and everything
      // the migrating role creates there is granted to them by default.
      for (const statement of [
        "create role anon nologin",
        "create role authenticated nologin",
        "grant usage on schema public to anon, authenticated",
        "alter default privileges in schema public grant all on tables to anon, authenticated",
        "alter default privileges in schema public grant all on sequences to anon, authenticated",
        "alter default privileges in schema public grant all on functions to anon, authenticated",
      ]) {
        await handle.db.execute(sql.raw(statement));
      }
      await migrateDatabase(handle);
    });
    afterAll(async () => {
      await handle.close();
    });

    /** Every grant the API roles still hold on a public table, view or sequence, as "role:object". */
    async function apiRoleGrants(): Promise<string[]> {
      const rows = rowsOf<{ grant: string }>(
        await handle.db.execute(sql`
          select r.rolname || ':' || c.relname as grant
          from pg_class c
          join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
          cross join pg_roles r
          where r.rolname in ('anon', 'authenticated')
            and c.relkind in ('r', 'p', 'v', 'm', 'S')
            and case when c.relkind = 'S'
              then has_sequence_privilege(r.oid, c.oid, 'USAGE, SELECT, UPDATE')
              else has_table_privilege(r.oid, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
            end
          union all
          select r.rolname || ':' || p.proname
          from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace and n.nspname = 'public'
          cross join pg_roles r
          where r.rolname in ('anon', 'authenticated') and has_function_privilege(r.oid, p.oid, 'EXECUTE')
        `),
      );
      return rows.map((row) => row.grant).sort();
    }

    it("revokes every privilege the API roles had on the app's tables", async () => {
      expect((await publicTables(handle.db)).map((table) => table.name)).toEqual(expect.arrayContaining(SCHEMA_TABLES));
      expect(await apiRoleGrants()).toEqual([]);
    });

    it("revokes the default grants too, so objects made later aren't granted to them", async () => {
      await handle.db.execute(sql.raw("create table public.lockdown_later (id serial primary key)"));
      try {
        expect(await apiRoleGrants()).toEqual([]);
      } finally {
        await handle.db.execute(sql.raw("drop table public.lockdown_later"));
      }
    });

    it("enables row level security on every table here as well", async () => {
      expect((await publicTables(handle.db)).filter((table) => !table.rls).map((table) => table.name)).toEqual([]);
    });
  });
});
