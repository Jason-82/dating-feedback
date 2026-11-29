import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { sql } from "drizzle-orm";
import { databaseUrlVariables, loadConfig, loadDatabaseConfig, type DatabaseUrlVariable } from "./config";
import { createFieldCrypto } from "./crypto/fields";
import { databaseEndpointOf, openDatabase, type DbHandle } from "./db/client";
import { errorFields, silentLogger } from "./logger";

/**
 * Checks a deployment's settings on its build machine before anything is migrated or built
 * (scripts/check-config.ts, first in `npm run vercel-build`). A setting the app would refuse then
 * fails the build, and the previous deployment stays live, instead of going live and answering 500
 * to every request.
 *
 * - The app's own startup checks, exactly as a request runs them: loadConfig and the field key ring.
 * - On Vercel, each database URL that will be used (the app's, and the migration's when it has its
 *   own). Its host must have an IPv4 address: Vercel connects over IPv4 only, and Supabase's direct
 *   connection and dedicated pooler (db.<project>.supabase.co) have only IPv6 unless the project pays
 *   for IPv4. Then the app's URL must take a real connection, which nothing else tries before the
 *   deployment goes live: the migration uses its own URL.
 *
 * Problems and notes name variables, error classes and codes, never a value: the URLs hold passwords.
 */

export interface ConfigCheck {
  /** Each fails the build. */
  problems: string[];
  /** Worth reading in the build log; the deploy goes ahead. */
  notes: string[];
}

/** What the system's resolver (the one node-postgres connects with) knows of a host, or a code when the lookup itself failed. */
export type HostAddresses = (host: string) => Promise<{ ipv4: boolean; ipv6: boolean } | { lookupFailed: string }>;

/** Connects with the URL and runs one query. A failure is an error class and a code, never a message. */
export type ConnectionCheck = (databaseUrl: string, sslCa: string | null) => Promise<{ ok: true } | { ok: false; errorClass: string; code: string | null }>;

export interface ConfigCheckDeps {
  hostAddresses?: HostAddresses;
  connect?: ConnectionCheck;
}

type UrlRole = "runtime" | "migration";

export async function checkDeploymentConfig(source: Record<string, string | undefined>, deps: ConfigCheckDeps = {}): Promise<ConfigCheck> {
  const check: ConfigCheck = { problems: [], notes: [] };
  try {
    createFieldCrypto(loadConfig(source).fieldKeys);
  } catch (error) {
    check.problems.push(messageOf(error));
  }
  if (source.VERCEL?.trim()) await checkDatabaseUrls(source, deps, check);
  return check;
}

async function checkDatabaseUrls(source: Record<string, string | undefined>, deps: ConfigCheckDeps, check: ConfigCheck): Promise<void> {
  let database: ReturnType<typeof loadDatabaseConfig>;
  try {
    database = loadDatabaseConfig(source);
  } catch {
    return; // loadConfig has reported it.
  }
  const names = databaseUrlVariables(source);
  const targets: { role: UrlRole; name: DatabaseUrlVariable | null; url: string | null }[] = [
    { role: "runtime", name: names.runtime, url: database.databaseUrl },
    // A migration URL that falls back to the app's is the same variable: checked once, as the app's.
    ...(names.migration !== names.runtime ? [{ role: "migration" as const, name: names.migration, url: database.databaseMigrationUrl }] : []),
  ];
  for (const { role, name, url } of targets) {
    if (name === null || url === null) continue; // loadConfig has reported a missing URL.
    await checkDatabaseUrl({ role, name, url, sslCa: database.databaseSslCa }, deps, check);
  }
}

async function checkDatabaseUrl(
  target: { role: UrlRole; name: DatabaseUrlVariable; url: string; sslCa: string | null },
  deps: ConfigCheckDeps,
  check: ConfigCheck,
): Promise<void> {
  const { role, name, url } = target;
  let endpoint: ReturnType<typeof databaseEndpointOf>;
  try {
    endpoint = databaseEndpointOf(url);
  } catch {
    check.problems.push(`${name} can't be read as a connection string. Copy it again from Supabase: open Connect, then Session pooler.`);
    return;
  }
  if (endpoint) {
    const addresses = await (deps.hostAddresses ?? systemHostAddresses)(endpoint.host);
    if ("lookupFailed" in addresses) {
      check.notes.push(`${name}: its host couldn't be looked up from the build machine (${addresses.lookupFailed}), so its address wasn't checked.`);
    } else if (!addresses.ipv4) {
      check.problems.push(`${name}: ${addresses.ipv6 ? ipv6OnlyText(endpoint.host) : "its host name doesn't exist."} ${fixFor(role, endpoint.host)}`);
      return;
    }
    if (role === "runtime" && isSupabasePooler(endpoint.host) && endpoint.port === 5432) {
      check.notes.push(
        `${name} uses port 5432, the Supabase pooler's session mode. Use port 6543 (transaction mode) for the app: on Vercel, many functions at once can use up session mode's connections.`,
      );
    }
  }
  if (role !== "runtime") return; // The migration, next in the build, connects with its own URL.
  const connected = await (deps.connect ?? connectOnce)(url, target.sslCa);
  if (!connected.ok) {
    check.problems.push(`${name}: the app couldn't connect to the database: ${connectionHint(connected)}. ${fixFor(role, endpoint?.host ?? null)}`);
  }
}

function ipv6OnlyText(host: string): string {
  const supabaseDirect = /^db\.[a-z0-9]+\.supabase\.co$/i.test(host);
  return (
    "its host has only an IPv6 address, and Vercel connects over IPv4 only, so the app could never reach the database." +
    (supabaseDirect ? " That is Supabase's direct connection (or its dedicated pooler), not the shared pooler." : "")
  );
}

/** What to do, in Supabase's own words where the database is Supabase's (null: a server on this machine). */
function fixFor(role: UrlRole, host: string | null): string {
  if (host === null || !/\.supabase\.(co|com)$/i.test(host)) return "Check the connection string.";
  const port = role === "runtime" ? "then change its port from 5432 to 6543" : "and keep its port 5432";
  return `In Supabase, open Connect and copy the Session pooler string (its host ends in pooler.supabase.com), put the database password in place of [YOUR-PASSWORD], ${port}.`;
}

function isSupabasePooler(host: string): boolean {
  return /\.pooler\.supabase\.com$/i.test(host);
}

const CONNECTION_HINTS: Record<string, string> = {
  "28P01": "the database refused the password",
  "28000": "the database refused the user name or password",
  "3D000": "the database it names doesn't exist",
  // Supabase's pooler answers a user name it can't place with this generic code.
  XX000: "the database or its pooler refused it; with Supabase's pooler the user name must be postgres.<project>, as Supabase shows it",
  ENOTFOUND: "its host name doesn't exist",
  ECONNREFUSED: "nothing answered at its host and port",
  ETIMEDOUT: "its host didn't answer",
  ENETUNREACH: "its host can't be reached from Vercel",
  EHOSTUNREACH: "its host can't be reached from Vercel",
  timeout: "no connection within 10 seconds",
};

function connectionHint(failure: { errorClass: string; code: string | null }): string {
  const hint = failure.code === null ? undefined : CONNECTION_HINTS[failure.code];
  if (hint) return `${hint} (${failure.code})`;
  return failure.code === null ? `the error was ${failure.errorClass}` : `the error was ${failure.errorClass} (${failure.code})`;
}

async function systemHostAddresses(host: string): Promise<{ ipv4: boolean; ipv6: boolean } | { lookupFailed: string }> {
  const literal = isIP(host);
  if (literal !== 0) return { ipv4: literal === 4, ipv6: literal === 6 };
  const [ipv4, ipv6] = await Promise.all([hasAddress(host, 4), hasAddress(host, 6)]);
  if (typeof ipv4 === "string") return { lookupFailed: ipv4 };
  return { ipv4, ipv6: ipv6 === true };
}

/** True or false when the resolver answers (Node reports "no such name" and "no address of this family" both as ENOTFOUND), else the failure's code. */
async function hasAddress(host: string, family: 4 | 6): Promise<boolean | string> {
  try {
    await lookup(host, { family });
    return true;
  } catch (error) {
    const { code } = errorFields(error);
    if (code === "ENOTFOUND" || code === "ENODATA") return false;
    return typeof code === "string" ? code : "unknown";
  }
}

async function connectOnce(databaseUrl: string, sslCa: string | null): Promise<{ ok: true } | { ok: false; errorClass: string; code: string | null }> {
  let handle: DbHandle | undefined;
  try {
    handle = await openDatabase({ databaseUrl, pgliteDataDir: "memory://", sslCa, logger: silentLogger });
    await handle.db.execute(sql`select 1`);
    return { ok: true };
  } catch (error) {
    return { ok: false, ...failureOf(error) };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** The class and code of what went wrong. The ORM wraps the driver's error and keeps it as the cause, which holds the code. */
function failureOf(error: unknown): { errorClass: string; code: string | null } {
  const inner = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  const { error_name, code } = errorFields(inner);
  if (typeof code === "string") return { errorClass: String(error_name), code };
  // node-postgres reports its connection timeout with a message and no code; only the word is read.
  const timedOut = inner instanceof Error && /timeout/i.test(inner.message);
  return { errorClass: String(error_name), code: timedOut ? "timeout" : null };
}

/** loadConfig's and the key ring's messages name a variable or a key id, never a value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "The settings couldn't be read.";
}
