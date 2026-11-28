import { randomUUID } from "node:crypto";
import type { AppContext } from "../context";
import { staffUsers } from "../db/schema";

/**
 * The test environment's staff bootstrap, run by scripts/migrate.ts on every deploy there: each
 * STAFF_EMAILS address (already lower-cased by config) without a staff account gets an active admin
 * one. An existing account is left exactly as it is, and nobody is ever removed. Returns how many
 * accounts were added.
 */
export async function addStagingStaff(ctx: Pick<AppContext, "db" | "clock">, emails: readonly string[]): Promise<number> {
  if (emails.length === 0) return 0;
  const createdAt = ctx.clock.now();
  const added = await ctx.db
    .insert(staffUsers)
    .values(emails.map((email) => ({ id: randomUUID(), email, role: "admin", createdAt })))
    .onConflictDoNothing({ target: staffUsers.email })
    .returning({ id: staffUsers.id });
  return added.length;
}
