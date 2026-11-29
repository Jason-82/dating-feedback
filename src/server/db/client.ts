import path from "node:path";
import { mkdirSync } from "node:fs";
import type { ConnectionOptions } from "node:tls";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { errorFields, silentLogger, type Logger } from "../logger";
import * as schema from "./schema";

/**
 * One database type for both drivers:
 * - Postgres (production, or local Docker) through node-postgres, when a database URL is set
 *   (DATABASE_URL, or where the app is deployed the Supabase–Vercel integration's POSTGRES_URL; see
 *   config.ts).
 * - Embedded PGlite (Postgres compiled to WASM) for local development and tests, when none is.
 *
 * Services take a `Db` and must only use features both drivers support (they share the
 * Postgres SQL dialect, so in practice: everything except LISTEN/NOTIFY and extensions).
 *
 * In production the runtime URL is Supabase's transaction pooler, which hands each transaction (or
 * each statement outside one) to whichever server connection is free. So nothing may rely on a
 * session outlasting a transaction: no session-level advisory locks, LISTEN/NOTIFY, SET outside a
 * transaction or named prepared statements. The app uses none (drizzle sends unnamed statements,
 * and row locks are taken inside transactions); keep it that way.
 */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export interface DbHandle {
  db: Db;
  kind: "pg" | "pglite";
  close(): Promise<void>;
}

export interface OpenDatabaseOptions {
  databaseUrl: string | null;
  pgliteDataDir: string;
  /** PEM certificate(s) to verify a remote server against (config.databaseSslCa). */
  sslCa?: string | null;
  /** Gets the one warning about an unverified or unencrypted connection, and idle-connection errors. */
  logger?: Logger;
}

export const MIGRATIONS_FOLDER = path.join(process.cwd(), "drizzle");

/**
 * Pool settings for serverless functions: each instance keeps at most a few connections and drops
 * idle ones quickly, because instances are many and short-lived and the pooler in front of the
 * database does the sharing. A connection that can't be made within the timeout fails the request
 * instead of holding it until the host kills it.
 */
export const POOL_LIMITS = { max: 3, idleTimeoutMillis: 5_000, connectionTimeoutMillis: 10_000 } as const;

export async function openDatabase(options: OpenDatabaseOptions): Promise<DbHandle> {
  const logger = options.logger ?? silentLogger;
  if (options.databaseUrl) {
    const { Pool } = await import("pg");
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const connection = pgConnection(options.databaseUrl, options.sslCa ?? null);
    // Supabase's pooler certificate isn't in Node's default trust store, so without the CA the
    // connection is encrypted but the server isn't verified.
    if (connection.tlsDisabled) logger.warn("database_tls_disabled");
    else if (connection.ssl && !connection.verified) logger.warn("database_tls_unverified");
    const pool = new Pool({ connectionString: connection.connectionString, ssl: connection.ssl, ...POOL_LIMITS });
    // An idle connection the server or pooler closes emits an error on the pool; unhandled, it
    // would crash the process. The pool drops that connection and opens a new one when needed.
    pool.on("error", (error) => logger.warn("database_idle_connection_error", errorFields(error)));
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

export interface PgConnection {
  /** The URL without its ssl* parameters. */
  connectionString: string;
  /** node-postgres's `ssl` option: false for a local server or sslmode=disable, TLS options otherwise. */
  ssl: false | ConnectionOptions;
  /** Whether the server's certificate is checked (against `sslCa`). */
  verified: boolean;
  /** Whether a server that isn't on this machine is reached without TLS, because the URL says sslmode=disable. */
  tlsDisabled: boolean;
}

/**
 * How node-postgres connects to `databaseUrl`: TLS for every server that isn't on this machine,
 * verified against `sslCa` when it is given, otherwise encrypted without verification. The URL's
 * own ssl parameters (sslmode, sslrootcert, ...) are removed first: node-postgres lets them override
 * the `ssl` option, and it reads sslmode=require, which Supabase's connection strings carry, as
 * verify-full against Node's default trust store, which fails for Supabase's pooler. The one opt-out
 * is sslmode=disable, honoured as written, for a server on a private network that has no TLS.
 */
export function pgConnection(databaseUrl: string, sslCa: string | null): PgConnection {
  const { url, socketForm } = parseDatabaseUrl(databaseUrl);
  const optedOut = url.searchParams.get("sslmode") === "disable";
  for (const name of [...url.searchParams.keys()]) {
    if (name.startsWith("ssl") || name === "uselibpqcompat") url.searchParams.delete(name);
  }
  const serialized = url.toString();
  const connectionString = socketForm ? serialized.replace(`@${SOCKET_HOST_PLACEHOLDER}/`, "@/") : serialized;
  const plain = { connectionString, ssl: false as const, verified: false };
  if (socketForm || isLocalServer(url)) return { ...plain, tlsDisabled: false };
  if (optedOut) return { ...plain, tlsDisabled: true };
  if (sslCa) return { connectionString, ssl: { ca: sslCa, rejectUnauthorized: true }, verified: true, tlsDisabled: false };
  return { connectionString, ssl: { rejectUnauthorized: false }, verified: false, tlsDisabled: false };
}

/**
 * Stands in for the empty host of a Unix-socket URL with a user (postgres://user@/db?host=/run/pg),
 * which node-postgres accepts but a WHATWG URL can't hold. The .invalid domain never resolves.
 */
const SOCKET_HOST_PLACEHOLDER = "unix-socket.invalid";

/**
 * Parses the URL. An error never carries it: it holds a password, and Node's own parse error would
 * keep it as `input`, which a logged error object would print.
 */
function parseDatabaseUrl(databaseUrl: string): { url: URL; socketForm: boolean } {
  try {
    return { url: new URL(databaseUrl), socketForm: false };
  } catch {
    // Maybe the socket form; tried below.
  }
  try {
    if (databaseUrl.includes("@/")) return { url: new URL(databaseUrl.replace("@/", `@${SOCKET_HOST_PLACEHOLDER}/`)), socketForm: true };
  } catch {
    // Reported below.
  }
  throw new Error("The database URL can't be parsed");
}

/**
 * The host and port a URL connects to, for a check that looks the host up (config-check.ts), or
 * null for a server on this machine. Throws, without the URL, when it can't be parsed.
 */
export function databaseEndpointOf(databaseUrl: string): { host: string; port: number } | null {
  const { url, socketForm } = parseDatabaseUrl(databaseUrl);
  if (socketForm || isLocalServer(url)) return null;
  const host = (url.searchParams.get("host") ?? decodeURIComponent(url.hostname)).replace(/^\[(.*)\]$/, "$1");
  return { host, port: url.port ? Number(url.port) : 5432 };
}

/** A server on this machine: a loopback host, or a Unix socket (no host, or a host that is a directory path). */
function isLocalServer(url: URL): boolean {
  const host = url.searchParams.get("host") ?? decodeURIComponent(url.hostname);
  if (host === "" || host.startsWith("/")) return true;
  const bare = host.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  return bare === "localhost" || bare === "::1" || /^127(?:\.\d{1,3}){3}$/.test(bare);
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
