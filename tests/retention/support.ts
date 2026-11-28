import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { addDays } from "@/server/clock";
import type { AppContext } from "@/server/context";
import { interviews, responses, themeItems } from "@/server/db/schema";
import { makeResponderSession } from "../helpers/fixtures";

/**
 * Direct-insert helpers for retention tests: interviews with a stored transcript, a second device's
 * shadow response, and theme items with a paraphrase. Text here is made up; tests check that it goes.
 */

export const TRANSCRIPT_TEXT = "I liked the bookshop but he talked over me the whole time";
export const PARAPHRASE_TEXT = "Felt talked over at the bookshop";

/**
 * An interview on `response` with an encrypted transcript. `endedAt` null leaves it open; by default
 * its purge time is 14 days after it ended, as the interview service sets it.
 */
export async function makeInterview(
  ctx: AppContext,
  response: { id: string; requestId: string },
  spec: { startedAt: Date; endedAt: Date | null; purgeAfter?: Date | null },
) {
  const id = randomUUID();
  await ctx.db.insert(interviews).values({
    id,
    responseId: response.id,
    requestId: response.requestId,
    promptVersion: "test",
    context: "single_date",
    startedAt: spec.startedAt,
    endedAt: spec.endedAt,
    endReason: spec.endedAt ? "completed" : null,
    turns: 3,
    state: {},
    transcriptEnc: ctx.crypto.encryptJson([{ role: "responder", text: TRANSCRIPT_TEXT }], { table: "interviews", column: "transcript", id }),
    transcriptPurgeAfter: spec.purgeAfter === undefined ? (spec.endedAt ? addDays(spec.endedAt, 14) : null) : spec.purgeAfter,
    extractionStatus: spec.endedAt ? "done" : "pending",
  });
  return { id };
}

export async function interviewRow(ctx: AppContext, id: string) {
  const [row] = await ctx.db.select().from(interviews).where(eq(interviews.id, id));
  return row;
}

/** A theme item; with `paraphrasePurgeAfter` it carries an encrypted paraphrase (interview items only). */
export async function makeItem(
  ctx: AppContext,
  responseId: string,
  spec: { interviewId?: string | null; createdAt?: Date; paraphrasePurgeAfter?: Date | null } = {},
) {
  const id = randomUUID();
  const interviewId = spec.interviewId ?? null;
  const withParaphrase = spec.paraphrasePurgeAfter !== undefined;
  await ctx.db.insert(themeItems).values({
    id,
    responseId,
    interviewId,
    source: interviewId ? "interview" : "quick",
    code: "conversation.work_talk",
    polarity: "negative",
    kind: "fixable",
    stage: "during",
    paraphraseEnc: withParaphrase ? ctx.crypto.encrypt(PARAPHRASE_TEXT, { table: "theme_items", column: "paraphrase", id }) : null,
    paraphrasePurgeAfter: spec.paraphrasePurgeAfter ?? null,
    specificity: interviewId ? 2 : 1,
    confidence: 1,
    createdAt: spec.createdAt ?? ctx.clock.now(),
  });
  return { id };
}

/**
 * A second device on the link and its shadow response (never pooled). `withSession: false` makes one
 * whose device session is gone.
 */
export async function makeShadow(ctx: AppContext, request: { id: string; userId: string }, spec: { withSession?: boolean } = {}) {
  const session = spec.withSession === false ? null : await makeResponderSession(ctx, request.id);
  const id = randomUUID();
  await ctx.db.insert(responses).values({
    id,
    requestId: request.id,
    userId: request.userId,
    responderSessionId: session?.id ?? null,
    isShadow: true,
    createdAt: ctx.clock.now(),
    quickSubmittedAt: ctx.clock.now(),
  });
  return { id, requestId: request.id, sessionId: session?.id ?? null };
}

export async function responseExists(ctx: AppContext, id: string): Promise<boolean> {
  const rows = await ctx.db.select({ id: responses.id }).from(responses).where(eq(responses.id, id));
  return rows.length > 0;
}
