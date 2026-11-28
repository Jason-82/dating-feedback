import { eq, sql } from "drizzle-orm";
import { expect } from "vitest";
import type { AppContext } from "@/server/context";
import { rowsOf } from "@/server/db/client";
import { dates, requests, users } from "@/server/db/schema";
import { isAppError, type AppError } from "@/server/errors";
import { claimDueJobs, completeJob } from "@/server/jobs/queue";
import { sendNoReplyReminder } from "@/server/dates/reminders";
import type { TestContext } from "../helpers/context";
import { makeUser } from "../helpers/fixtures";

/**
 * Shared set-up for the dates module's tests. State is made with direct inserts (tests/helpers/fixtures.ts)
 * or through this module's own services; nothing here calls another module's unfinished code.
 */

export type Requester = typeof users.$inferSelect;

/** The keys of a DateSummary, exactly: nothing about responses may ever join them. */
export const DATE_SUMMARY_KEYS = [
  "askedOn",
  "createdAt",
  "dateOfDate",
  "displayOutcome",
  "id",
  "label",
  "link",
  "linkOffer",
  "metVia",
  "outcome",
  "outcomeAt",
] as const;
export const LINK_OFFER_KEYS = ["available", "availableOn", "reason", "suggestedTemplateId"] as const;
export const LINK_KEYS = ["context", "createdAt", "expiresAt", "status", "templateId"] as const;

/**
 * t.reset() (clock, emails, logs, rate limits), then empties every table except the seeded taxonomy.
 * The table step is done here because tests/helpers/context.ts's truncateAll currently truncates
 * nothing: in its template literal '\_\_%' loses its backslashes, so "not like '__%'" excludes every table.
 */
export async function resetTestState(t: TestContext, now: string): Promise<void> {
  await t.reset(now);
  const tables = rowsOf<{ tablename: string }>(
    await t.ctx.db.execute(
      sql`select tablename from pg_tables where schemaname = 'public' and left(tablename, 2) <> '__' and tablename <> 'taxonomy'`,
    ),
  );
  if (tables.length > 0) {
    const list = tables.map(({ tablename }) => `"${tablename}"`).join(", ");
    await t.ctx.db.execute(sql.raw(`truncate table ${list} restart identity cascade`));
  }
}

/** A requester as the auth guards return one (a full users row): onboarded and active unless overridden. */
export async function makeRequester(
  ctx: AppContext,
  overrides: { timeZone?: string; status?: "active" | "suspended" | "banned"; onboarded?: boolean } = {},
): Promise<Requester> {
  const { id } = await makeUser(ctx, { status: overrides.status, onboarded: overrides.onboarded });
  if (overrides.timeZone !== undefined) await ctx.db.update(users).set({ timeZone: overrides.timeZone }).where(eq(users.id, id));
  const [row] = await ctx.db.select().from(users).where(eq(users.id, id));
  return row!;
}

/** The AppError a promise rejects with; fails the test if it resolves or rejects with anything else. */
export async function errorOf(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    if (isAppError(error)) return error;
    throw error;
  }
  throw new Error("Expected an AppError, but the promise resolved");
}

export async function dateRow(ctx: AppContext, dateId: string) {
  const [row] = await ctx.db.select().from(dates).where(eq(dates.id, dateId));
  return row;
}

export async function linkRowsFor(ctx: AppContext, userId: string) {
  return ctx.db.select().from(requests).where(eq(requests.userId, userId));
}

/** Every row of every table, as JSON text: for checking that a value is stored nowhere. */
export async function everyStoredRow(ctx: AppContext): Promise<string[]> {
  const tables = rowsOf<{ tablename: string }>(
    await ctx.db.execute(sql`select tablename from pg_tables where schemaname = 'public' and left(tablename, 2) <> '__'`),
  );
  const out: string[] = [];
  for (const { tablename } of tables) {
    const rows = rowsOf<{ j: string }>(await ctx.db.execute(sql.raw(`select row_to_json(x)::text as j from "${tablename}" x`)));
    out.push(...rows.map((r) => r.j));
  }
  return out;
}

/** Runs the queued reminder jobs the way the job runner will: claim, handle, complete. Returns how many ran. */
export async function runReminderJobs(t: TestContext): Promise<number> {
  const jobs = await claimDueJobs(t.ctx, { limit: 100 });
  for (const job of jobs) {
    expect(job.kind).toBe("send_no_reply_reminder");
    await sendNoReplyReminder(t.ctx, String(job.payload.dateId));
    await completeJob(t.ctx, job.id);
  }
  return jobs.length;
}
