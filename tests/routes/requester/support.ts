import { eq, sql } from "drizzle-orm";
import type { AppContext } from "@/server/context";
import { createSession, SESSION_COOKIE } from "@/server/auth";
import { rowsOf } from "@/server/db/client";
import { users } from "@/server/db/schema";
import { makeUser } from "../../helpers/fixtures";

/** Shared set-up for the requester app's route tests. */

export const CROSS_SITE = "https://evil.example";
export const CROSS_SITE_ERROR = { error: { code: "forbidden", message: "Cross-site request blocked. Use the app at http://localhost:3000 and try again." } };
export const SIGN_IN_ERROR = { error: { code: "unauthorized", message: "Please sign in." } };

export type Requester = typeof users.$inferSelect;

/**
 * A requester with a live session: the full users row (as the auth guards return it) and the
 * cookies a signed-in browser sends. Onboarded and active unless overridden.
 */
export async function signedInRequester(
  ctx: AppContext,
  overrides: { timeZone?: string; status?: "active" | "suspended"; onboarded?: boolean; firstName?: string } = {},
): Promise<{ user: Requester; cookies: Record<string, string> }> {
  const { id } = await makeUser(ctx, { status: overrides.status, onboarded: overrides.onboarded, firstName: overrides.firstName });
  if (overrides.timeZone !== undefined) await ctx.db.update(users).set({ timeZone: overrides.timeZone }).where(eq(users.id, id));
  const [user] = await ctx.db.select().from(users).where(eq(users.id, id));
  const session = await createSession(ctx, { userId: id });
  return { user: user!, cookies: { [SESSION_COOKIE]: session.token } };
}

/** Every row of every table, as JSON text: for checking that a value is stored nowhere. */
export async function everyStoredRow(ctx: AppContext): Promise<string[]> {
  const tables = rowsOf<{ tablename: string }>(
    await ctx.db.execute(sql`select tablename from pg_tables where schemaname = 'public' and left(tablename, 2) <> '__'`),
  );
  const out: string[] = [];
  for (const { tablename } of tables) {
    const rows = rowsOf<{ j: string }>(await ctx.db.execute(sql.raw(`select row_to_json(x)::text as j from "${tablename}" x`)));
    out.push(...rows.map((row) => row.j));
  }
  return out;
}

/** Every key at any depth of a JSON value. */
export function keysDeep(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) keysDeep(item, into);
  } else if (value !== null && typeof value === "object") {
    for (const [key, inner] of Object.entries(value)) {
      into.add(key);
      keysDeep(inner, into);
    }
  }
  return into;
}
