import path from "node:path";
import { mkdirSync } from "node:fs";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as schema from "./schema";

/**
 * One database type for both drivers:
 * - Postgres (production, or local Docker) through node-postgres, when DATABASE_URL is set.
 * - Embedded PGlite (Postgres compiled to WASM) for local development and tests, when it isn't.
 *
 * Services take a `Db` and must only use features both drivers support (they share the
 * Postgres SQL dialect, so in practice: everything except LISTEN/NOTIFY and extensions).
 */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export interface DbHandle {
  db: Db;
  kind: "pg" | "pglite";
  close(): Promise<void>;
}

export const MIGRATIONS_FOLDER = path.join(process.cwd(), "drizzle");

export async function openDatabase(options: { databaseUrl: string | null; pgliteDataDir: string }): Promise<DbHandle> {
  if (options.databaseUrl) {
    const { Pool } = await import("pg");
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const pool = new Pool({ connectionString: options.databaseUrl, max: 10 });
    const db = drizzle({ client: pool, schema }) as unknown as Db;
    return { db, kind: "pg", close: () => pool.end() };
  }

  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const dataDir = options.pgliteDataDir;
  if (!dataDir.startsWith("memory://")) mkdirSync(dataDir, { recursive: true });
  const client = new PGlite(dataDir);
  await client.waitReady;
  const db = drizzle({ client, schema }) as unknown as Db;
  return { db, kind: "pglite", close: () => client.close() };
}

/** Applies committed SQL migrations from ./drizzle. Safe to run repeatedly. */
export async function migrateDatabase(handle: DbHandle, migrationsFolder: string = MIGRATIONS_FOLDER): Promise<void> {
  if (handle.kind === "pg") {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    // The migrator needs the concrete driver type; the runtime object is the node-postgres database.
    await migrate(handle.db as never, { migrationsFolder });
  } else {
    const { migrate } = await import("drizzle-orm/pglite/migrator");
    await migrate(handle.db as never, { migrationsFolder });
  }
}

/** Rows from `db.execute(sql...)`. Both drivers return an object with a `rows` array. */
export function rowsOf<T>(result: unknown): T[] {
  const rows = (result as { rows?: unknown }).rows;
  if (!Array.isArray(rows)) throw new Error("Unexpected raw query result shape");
  return rows as T[];
}
