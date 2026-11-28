import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { AppContext } from "@/server/context";
import { rowsOf } from "@/server/db/client";
import { dates, reports, requests, responses } from "@/server/db/schema";
import type { Polarity } from "@/lib/domain";
import { kindForCode } from "@/lib/taxonomy";
import type { PoolItem, PoolResponse } from "@/server/reports/pooling";
import type { TestContext } from "../helpers/context";
import { makeAnsweredLink, makeDate, makeRequest, type ItemSpec } from "../helpers/fixtures";

/** Shared helpers for tests/reports. Pool builders for the pure tests; scenario helpers over the shared fixtures. */

/**
 * `t.reset()`, plus emptying every table except the taxonomy seed. Needed because the shared
 * `truncateAll` currently matches no tables: in its template literal `'\_\_%'` becomes `'__%'`,
 * and `_` is a LIKE wildcard, so every name of two or more characters is filtered out. Drizzle's
 * own migrations table lives in the "drizzle" schema, so "public" alone is the right filter.
 */
export async function resetDatabase(t: TestContext, now?: string): Promise<void> {
  await t.reset(now);
  const result = await t.ctx.db.execute(sql`select tablename from pg_tables where schemaname = 'public' and tablename <> 'taxonomy'`);
  const tables = rowsOf<{ tablename: string }>(result).map((row) => `"${row.tablename}"`);
  if (tables.length > 0) await t.ctx.db.execute(sql.raw(`truncate table ${tables.join(", ")} restart identity cascade`));
}

// ---------------------------------------------------------------------------
// Pure pool builders
// ---------------------------------------------------------------------------

let sequence = 0;

export function quickItem(code: string, polarity: Polarity = "negative", overrides: Partial<PoolItem> = {}): PoolItem {
  return { code, polarity, kind: kindForCode(code), stage: "unspecified", source: "quick", ...overrides };
}

export function interviewItem(code: string, polarity: Polarity = "negative", overrides: Partial<PoolItem> = {}): PoolItem {
  return { code, polarity, kind: kindForCode(code), stage: "unspecified", source: "interview", ...overrides };
}

/** A pool response on its own link, its own responder unless `identity` says otherwise. */
export function poolResponse(items: PoolItem[], overrides: Partial<Omit<PoolResponse, "items">> = {}): PoolResponse {
  sequence += 1;
  const responseId = overrides.responseId ?? `response-${sequence}`;
  return {
    responseId,
    requestId: overrides.requestId ?? `request-${sequence}`,
    identity: overrides.identity ?? responseId,
    turningPointStage: overrides.turningPointStage ?? null,
    items,
  };
}

// ---------------------------------------------------------------------------
// Database scenarios (December 2026 and January 2027 releases)
// ---------------------------------------------------------------------------

export const DEC = "2026-12";
export const JAN = "2027-01";
export const DEC_RELEASE = "2026-12-01T15:00:00.000Z";
export const JAN_RELEASE = "2027-01-01T15:00:00.000Z";
/** December's cutoff: 7 x 24 hours before its release instant. */
export const DEC_CUTOFF = new Date("2026-11-24T15:00:00.000Z");

/** Times well inside November (December report) and December (January report). */
export const NOV_LINK = new Date("2026-11-03T12:00:00.000Z");
export const NOV_DONE = new Date("2026-11-10T12:00:00.000Z");
export const DEC_LINK = new Date("2026-12-03T12:00:00.000Z");
export const DEC_DONE = new Date("2026-12-10T12:00:00.000Z");

export const EASY: ItemSpec = { code: "positive.easy_to_talk_to", polarity: "positive" };
export const FUN: ItemSpec = { code: "positive.fun", polarity: "positive" };
export const WORK_TALK: ItemSpec = { code: "conversation.work_talk", polarity: "negative" };

/** A link that was sent and never answered. */
export async function makeUnansweredLink(
  ctx: AppContext,
  userId: string,
  createdAt: Date = NOV_LINK,
  status: "live" | "expired" | "stopped" | "wrong_person" | "withdrawn" = "expired",
) {
  const date = await makeDate(ctx, userId, { createdAt });
  return makeRequest(ctx, date, { createdAt, status });
}

/** A link answered with `items`; by default made and completed in time for the December report. */
export async function answer(
  ctx: AppContext,
  userId: string,
  items: ItemSpec[],
  spec: Omit<NonNullable<Parameters<typeof makeAnsweredLink>[2]>, "items"> = {},
) {
  return makeAnsweredLink(ctx, userId, { linkCreatedAt: NOV_LINK, completedAt: NOV_DONE, items, ...spec });
}

/** Marks responses as answered from the same browser or network: they count as one responder. */
export async function groupResponses(ctx: AppContext, responseIds: string[]): Promise<string> {
  const groupId = randomUUID();
  await ctx.db.update(responses).set({ responderGroupId: groupId }).where(inArray(responses.id, responseIds));
  return groupId;
}

/** Deletes a date the way the dates module does: the link is detached and withdrawn; its response stays. */
export async function deleteDateLikeTheDatesModule(ctx: AppContext, dateId: string): Promise<void> {
  await ctx.db
    .update(requests)
    .set({ status: "withdrawn", closedAt: ctx.clock.now(), dateId: null })
    .where(eq(requests.dateId, dateId));
  await ctx.db.delete(dates).where(eq(dates.id, dateId));
}

export async function reportRow(ctx: AppContext, userId: string, period: string) {
  const [row] = await ctx.db
    .select()
    .from(reports)
    .where(and(eq(reports.userId, userId), eq(reports.period, period)));
  return row;
}

export async function responseRow(ctx: AppContext, responseId: string) {
  const [row] = await ctx.db.select().from(responses).where(eq(responses.id, responseId));
  return row;
}
