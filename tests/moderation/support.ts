import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { addDays } from "@/server/clock";
import type { AppContext } from "@/server/context";
import { hashToken, randomToken } from "@/server/crypto/tokens";
import { rowsOf } from "@/server/db/client";
import { authSessions, requesterEvents, responses, staffAccessLog, themeItems } from "@/server/db/schema";
import { isAppError, type AppErrorCode } from "@/server/errors";
import { createSafetyReport, type SafetySource } from "@/server/moderation/safety";
import type { ChatMessage } from "@/lib/contracts";
import type { SafetyCategory } from "@/lib/domain";
import type { TestContext } from "../helpers/context";

/**
 * Shared set-up for the moderation tests. State is made with the direct-insert fixtures in
 * tests/helpers/fixtures.ts plus the few helpers below; safety reports go through the shared
 * createSafetyReport, as they do in production.
 */

/**
 * t.reset() (clock, emails, logs, rate limits), then empties every table except the seeded taxonomy.
 * The table step works around tests/helpers/context.ts, whose truncateAll currently truncates
 * nothing: in its template literal '\_\_%' loses its backslashes, so "not like '__%'" matches no table.
 */
export async function resetModerationTest(t: TestContext, now?: string): Promise<void> {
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

/** The AppError a promise rejects with (code and message); anything else fails the test. */
export async function appErrorOf(promise: Promise<unknown>): Promise<{ code: AppErrorCode; message: string; details?: unknown }> {
  try {
    await promise;
  } catch (error) {
    if (isAppError(error)) return { code: error.code, message: error.message, details: error.details };
    throw error;
  }
  throw new Error("expected the promise to reject with an AppError");
}

/** A chat snapshot as the interview service would hand it to createSafetyReport. */
export function sampleTranscript(): ChatMessage[] {
  return [
    { role: "interviewer", text: "What was the best part of the date?" },
    { role: "responder", text: "Dinner was fine but he kept pushing me to go back to his place." },
  ];
}

/** Files a safety report through the shared service at `at` (default now). Raises the safety_report flag. */
export async function fileReport(
  t: TestContext,
  input: {
    userId: string | null;
    requestId?: string | null;
    at?: Date;
    source?: SafetySource;
    category?: SafetyCategory | "unspecified";
    details?: string | null;
    transcript?: ChatMessage[] | null;
  },
): Promise<string> {
  const restore = t.clock.now();
  if (input.at) t.clock.set(input.at);
  try {
    const { id } = await createSafetyReport(t.ctx, {
      requestId: input.requestId ?? null,
      userId: input.userId,
      source: input.source ?? "form",
      category: input.category ?? "felt_unsafe",
      details: input.details === undefined ? "He wouldn't let me leave the car." : input.details,
      transcript: input.transcript ?? null,
    });
    return id;
  } finally {
    t.clock.set(restore);
  }
}

/** Inserts requester events directly (the link cap and review rules read them). */
export async function addEvents(
  ctx: AppContext,
  userId: string,
  kind: "link_created" | "link_stopped" | "fast_answer",
  times: Date[],
): Promise<void> {
  for (const createdAt of times) {
    await ctx.db.insert(requesterEvents).values({ id: randomUUID(), userId, kind, createdAt });
  }
}

/** A sign-in session row for a requester or a staff member (token hash only, like the auth module). */
export async function makeAuthSession(ctx: AppContext, subject: { userId: string } | { staffId: string }): Promise<string> {
  const id = randomUUID();
  const now = ctx.clock.now();
  await ctx.db.insert(authSessions).values({
    id,
    tokenHash: hashToken(randomToken()),
    userId: "userId" in subject ? subject.userId : null,
    staffId: "staffId" in subject ? subject.staffId : null,
    createdAt: now,
    expiresAt: addDays(now, 30),
  });
  return id;
}

export async function accessLogRows(ctx: AppContext) {
  return ctx.db.select().from(staffAccessLog);
}

/**
 * A second device's shadow response on a link, with quick theme items. makeResponse can't make one:
 * it always inserts the link's pooled response.
 */
export async function makeShadowResponse(
  ctx: AppContext,
  request: { id: string; userId: string },
  items: { code: string; polarity: "positive" | "negative" }[],
): Promise<string> {
  const id = randomUUID();
  const now = ctx.clock.now();
  await ctx.db.insert(responses).values({
    id,
    requestId: request.id,
    userId: request.userId,
    isShadow: true,
    createdAt: now,
    quickSubmittedAt: now,
    hasContent: items.length > 0,
  });
  for (const item of items) {
    await ctx.db.insert(themeItems).values({
      id: randomUUID(),
      responseId: id,
      interviewId: null,
      source: "quick",
      code: item.code,
      polarity: item.polarity,
      kind: "fixable",
      stage: "unspecified",
      specificity: 1,
      confidence: 1,
      createdAt: now,
    });
  }
  return id;
}

/** Hours from `from`. */
export function hoursAfter(from: Date, hours: number): Date {
  return new Date(from.getTime() + hours * 3_600_000);
}
