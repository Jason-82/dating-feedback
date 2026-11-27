import { sql } from "drizzle-orm";
import type { EmailMessage } from "@/server/email/types";
import type { TestContext } from "../helpers/context";

/** Helpers shared by the auth tests. */

/**
 * `t.reset()` plus a working table wipe. The shared `truncateAll` filters tables with
 * `not like '\_\_%'` inside a JS template literal, which cooks to `'__%'` (matches every name),
 * so it currently truncates nothing. Reported to the lead; remove this once that is fixed.
 */
export async function resetDatabase(t: TestContext, now?: string): Promise<void> {
  await t.reset(now);
  const result = await t.ctx.db.execute(
    sql`select tablename from pg_tables where schemaname = 'public' and left(tablename, 2) <> '__' and tablename <> 'taxonomy'`,
  );
  const tables = (result as unknown as { rows: { tablename: string }[] }).rows.map((r) => `"${r.tablename}"`);
  if (tables.length > 0) await t.ctx.db.execute(sql.raw(`truncate table ${tables.join(", ")} restart identity cascade`));
}

/** The raw token from a sign-in email's link fragment (`#t=`). */
export function tokenFromEmail(message: EmailMessage | undefined): string {
  const match = message ? /#t=([A-Za-z0-9_-]+)/.exec(message.text) : null;
  if (!match?.[1]) throw new Error("No sign-in link in the email");
  return match[1];
}

/** A request carrying the given cookies, as a browser would send them. */
export function requestWithCookies(cookies: Record<string, string>, url = "http://localhost:3000/api/test"): Request {
  const header = Object.entries(cookies)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
  return new Request(url, { headers: header ? { cookie: header } : {} });
}

export interface ParsedSetCookie {
  name: string;
  value: string;
  /** Attribute names lower-cased; flag attributes (HttpOnly, Secure) map to true. */
  attributes: Record<string, string | true>;
}

export function parseSetCookie(header: string): ParsedSetCookie {
  const [pair = "", ...rest] = header.split(";").map((part) => part.trim());
  const eq = pair.indexOf("=");
  const attributes: Record<string, string | true> = {};
  for (const part of rest) {
    const idx = part.indexOf("=");
    if (idx === -1) attributes[part.toLowerCase()] = true;
    else attributes[part.slice(0, idx).toLowerCase()] = part.slice(idx + 1);
  }
  return { name: pair.slice(0, eq), value: decodeURIComponent(pair.slice(eq + 1)), attributes };
}

/** The Cookie request header a browser would send back for these Set-Cookie values. */
export function cookieHeaderFrom(setCookies: string[]): string {
  return setCookies.map((header) => header.split(";")[0]).join("; ");
}
