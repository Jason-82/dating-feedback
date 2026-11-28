import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { AppContext } from "@/server/context";
import { rowsOf, type Db } from "@/server/db/client";
import { interviews, requests } from "@/server/db/schema";
import { isAppError } from "@/server/errors";
import { EMPTY_TRANSCRIPT, encryptTranscript, type Transcript } from "@/server/interview/transcript";
import { resetGrouping } from "@/server/responder/grouping";
import { giveConsent, type ResponderDevice } from "@/server/responder/session";
import type { QuickBody } from "@/lib/contracts";
import { CONSENT_VERSION } from "@/lib/copy";
import type { ResponderContext } from "@/lib/domain";
import type { TestContext } from "../helpers/context";
import { makeDate, makeRequest, makeUser } from "../helpers/fixtures";

/**
 * Shared set-up for the responder tests. Links are made with direct-insert fixtures; responder
 * actions go through the services under test.
 */

export const CONSENT_YES = { ageConfirmed: true, consentVersion: CONSENT_VERSION } as const;
export const CONSENT_UNDER_18 = { ageConfirmed: false, consentVersion: CONSENT_VERSION } as const;

/** A valid quick send for a single-date link. */
export const QUICK: QuickBody = {
  worked: ["positive.easy_to_talk_to", "planning.venue"],
  didntWork: ["conversation.work_talk", "fit.life_stage"],
  when: "later_in_date",
};

/**
 * Resets everything between tests: t.reset() (clock, rate limits, logs), then empties every table
 * except the seeded taxonomy, then forgets the in-memory grouping. The table step works around
 * tests/helpers/context.ts, whose truncateAll currently truncates nothing: in its template literal
 * '\_\_%' loses its backslashes, so "not like '__%'" excludes every table name.
 */
export async function resetTestState(t: TestContext): Promise<void> {
  await t.reset();
  const tables = rowsOf<{ tablename: string }>(
    await t.ctx.db.execute(
      sql`select tablename from pg_tables where schemaname = 'public' and left(tablename, 2) <> '__' and tablename <> 'taxonomy'`,
    ),
  );
  if (tables.length > 0) {
    const list = tables.map(({ tablename }) => `"${tablename}"`).join(", ");
    await t.ctx.db.execute(sql.raw(`truncate table ${list} restart identity cascade`));
  }
  resetGrouping();
}

export interface TestLink {
  token: string;
  requestId: string;
  requesterId: string;
  dateId: string;
  createdAt: Date;
  expiresAt: Date;
}

/** A requester (onboarded, "Alex", they), a date and a live link, all made now. */
export async function makeLink(
  ctx: AppContext,
  options: {
    requesterId?: string;
    dateOfDate?: string;
    context?: ResponderContext;
    createdAt?: Date;
    status?: "live" | "expired" | "stopped" | "wrong_person" | "withdrawn";
  } = {},
): Promise<TestLink> {
  const requesterId = options.requesterId ?? (await makeUser(ctx)).id;
  const date = await makeDate(ctx, requesterId, { dateOfDate: options.dateOfDate ?? "2026-10-30", outcome: "no" });
  const request = await makeRequest(ctx, date, { context: options.context, createdAt: options.createdAt, status: options.status });
  return {
    token: request.token,
    requestId: request.id,
    requesterId,
    dateId: date.id,
    createdAt: request.createdAt,
    expiresAt: request.expiresAt,
  };
}

/** Confirms 18+ on a fresh device and returns its resume token. */
export async function consent(ctx: AppContext, token: string, device: ResponderDevice = {}): Promise<string> {
  const outcome = await giveConsent(ctx, token, CONSENT_YES, device);
  if (!outcome.resume) throw new Error("expected a new responder session");
  return outcome.resume.token;
}

export interface CaughtError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/** The AppError a call fails with (code, message, details), or null when it succeeds. Other errors are rethrown. */
export async function errorOf(work: Promise<unknown>): Promise<CaughtError | null> {
  try {
    await work;
    return null;
  } catch (error) {
    if (!isAppError(error)) throw error;
    return { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) };
  }
}

/** Inserts an interview row for a response, as the interview engine would (it is built separately). */
export async function insertInterview(
  ctx: AppContext,
  link: TestLink,
  responseId: string,
  options: { ended?: boolean; transcript?: Transcript; context?: ResponderContext } = {},
): Promise<string> {
  const id = randomUUID();
  const now = ctx.clock.now();
  const transcript = options.transcript ?? EMPTY_TRANSCRIPT;
  await ctx.db.insert(interviews).values({
    id,
    responseId,
    requestId: link.requestId,
    promptVersion: "test",
    context: options.context ?? "single_date",
    startedAt: now,
    endedAt: options.ended ? now : null,
    endReason: options.ended ? "completed" : null,
    turns: transcript.entries.filter((entry) => entry.role === "responder").length,
    state: {},
    transcriptEnc: encryptTranscript(ctx.crypto, id, transcript),
    extractionStatus: options.ended ? "done" : "pending",
  });
  return id;
}

/** A short chat: the opening, one question and one answer. */
export function sampleTranscript(at: Date): Transcript {
  const when = at.toISOString();
  return {
    v: 1,
    entries: [
      { role: "interviewer", kind: "opening", text: "Hi, I'm an AI.", at: when },
      { role: "interviewer", kind: "question", text: "What was the best part of the date?", topic: 1, at: when },
      { role: "responder", kind: "answer", text: "The walk by the river.", at: when },
    ],
  };
}

export async function linkStatus(ctx: AppContext, requestId: string): Promise<{ status: string; closedAt: Date | null }> {
  const [row] = await ctx.db.select({ status: requests.status, closedAt: requests.closedAt }).from(requests).where(eq(requests.id, requestId));
  if (!row) throw new Error("link missing");
  return row;
}

/** Every row of every table as JSON text, to check that something is stored nowhere at all. */
export async function databaseText(db: Db): Promise<string> {
  const tables = rowsOf<{ tablename: string }>(await db.execute(sql`select tablename from pg_tables where schemaname = 'public'`));
  const parts: string[] = [];
  for (const { tablename } of tables) {
    const rows = rowsOf<{ row: string }>(await db.execute(sql.raw(`select row_to_json(t)::text as row from "${tablename}" t`)));
    parts.push(...rows.map((r) => r.row));
  }
  return parts.join("\n");
}

/** Row counts per table, to show a call changed nothing. */
export async function tableCounts(db: Db): Promise<Record<string, number>> {
  const tables = rowsOf<{ tablename: string }>(await db.execute(sql`select tablename from pg_tables where schemaname = 'public'`));
  const counts: Record<string, number> = {};
  for (const { tablename } of tables) {
    const [row] = rowsOf<{ n: number }>(await db.execute(sql.raw(`select count(*)::int as n from "${tablename}"`)));
    counts[tablename] = row?.n ?? 0;
  }
  return counts;
}
