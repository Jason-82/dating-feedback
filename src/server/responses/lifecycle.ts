import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { AppContext } from "../context";
import { interviews, responses, themeItems } from "../db/schema";
import type { Stage } from "@/lib/domain";

/**
 * A response is the pooling unit: everything one responder sent through one link (spec: Pooling
 * and release). This module owns the rules for when a response is finished, since three modules
 * change one (the quick option, the interview, extraction) and must agree.
 *
 * - `completed_at` is set only when every part that was started is finished and processed:
 *   the quick option is submitted, and any interview has ended and its extraction reached a
 *   terminal state (done, failed or skipped). It is the latest of those finish times, and it is
 *   what the 7-day release rule measures. While an interview is running, it is null.
 * - `has_content`: the response has at least one theme item (spec: "A response counts only if it has
 *   at least one theme item after the confidence cut"). A response without content never counts.
 * - `turning_point_stage`: the interview's stage unless it is missing or unspecified, else the
 *   quick option's stage.
 * - Excluded responses (safety, self-harm, minor) never get a `completed_at` or `has_content`, so
 *   they never count, even though a safety or self-harm exclusion keeps their theme items for the
 *   device's own chat (excludeResponse).
 * - A response in a released report is frozen: excludeResponse leaves it as it was released.
 */

export type ResponseRow = typeof responses.$inferSelect;
type Ctx = Pick<AppContext, "db" | "clock">;

/** Returns the request's pooled (non-shadow) response, creating it on first use. Safe under concurrent calls. */
export async function ensureResponse(ctx: Ctx, request: { id: string; userId: string }): Promise<ResponseRow> {
  await ctx.db
    .insert(responses)
    .values({ id: randomUUID(), requestId: request.id, userId: request.userId, createdAt: ctx.clock.now() })
    .onConflictDoNothing({ target: responses.requestId, where: sql`${responses.isShadow} = false` });
  const [row] = await ctx.db
    .select()
    .from(responses)
    .where(and(eq(responses.requestId, request.id), eq(responses.isShadow, false)));
  if (!row) throw new Error("response row missing after insert");
  return row;
}

/**
 * The response a responder device writes to (spec: Edge cases > Link opened on another device).
 * The first device on a link to send anything owns the link's pooled response; any other device gets
 * its own shadow response, which works exactly the same for that device but is never pooled: its
 * answers go once its chat ends, and the whole response once the link closes (retention/maintenance.ts).
 * So a requester who opens their own link can't tell whether anyone answered.
 *
 * `isNewPooled` is true only for the call that created the pooled response (the moment a link is
 * first answered), which is when the self-answering defenses run.
 */
export async function claimResponseForSession(
  ctx: Ctx,
  request: { id: string; userId: string },
  responderSessionId: string,
): Promise<{ response: ResponseRow; isNewPooled: boolean }> {
  const existing = await findSessionResponse(ctx, responderSessionId);
  if (existing) return { response: existing, isNewPooled: false };

  const now = ctx.clock.now();
  const pooled = await ctx.db
    .insert(responses)
    .values({ id: randomUUID(), requestId: request.id, userId: request.userId, responderSessionId, createdAt: now })
    .onConflictDoNothing({ target: responses.requestId, where: sql`${responses.isShadow} = false` })
    .returning();
  if (pooled[0]) return { response: pooled[0], isNewPooled: true };

  const shadow = await ctx.db
    .insert(responses)
    .values({ id: randomUUID(), requestId: request.id, userId: request.userId, responderSessionId, isShadow: true, createdAt: now })
    .onConflictDoNothing({ target: responses.responderSessionId })
    .returning();
  if (shadow[0]) return { response: shadow[0], isNewPooled: false };

  // Lost a race with a concurrent request from the same device: use what it created.
  const raced = await findSessionResponse(ctx, responderSessionId);
  if (!raced) throw new Error("response row missing after insert");
  return { response: raced, isNewPooled: false };
}

/** The response a responder device already wrote to, if any. */
export async function findSessionResponse(ctx: Ctx, responderSessionId: string): Promise<ResponseRow | undefined> {
  const [row] = await ctx.db.select().from(responses).where(eq(responses.responderSessionId, responderSessionId));
  return row;
}

const TERMINAL_EXTRACTION = new Set(["done", "failed", "skipped"]);

/** Recomputes completed_at, has_content and turning_point_stage from the response's parts. */
export async function refreshResponse(ctx: Ctx, responseId: string): Promise<ResponseRow> {
  const [response] = await ctx.db.select().from(responses).where(eq(responses.id, responseId));
  if (!response) throw new Error("response not found");
  const [interview] = await ctx.db.select().from(interviews).where(eq(interviews.responseId, responseId));
  const [itemCount] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(themeItems)
    .where(eq(themeItems.responseId, responseId));

  const quickDone = response.quickSubmittedAt !== null;
  const interviewInProgress =
    interview !== undefined && (interview.endedAt === null || !TERMINAL_EXTRACTION.has(interview.extractionStatus));
  // An excluded response may still hold its device's quick taps, but they never count.
  const hasContent = response.excludedReason === null && (itemCount?.n ?? 0) > 0;
  const finishTimes: Date[] = [];
  if (quickDone) finishTimes.push(response.quickSubmittedAt!);
  if (interview?.endedAt) finishTimes.push(interview.endedAt);

  const completedAt =
    !response.isShadow && hasContent && !interviewInProgress && finishTimes.length > 0
      ? new Date(Math.max(...finishTimes.map((d) => d.getTime())))
      : null;

  const interviewStage = interview?.turningPointStage as Stage | null | undefined;
  const turningPointStage =
    interviewStage && interviewStage !== "unspecified" ? interviewStage : ((response.quickStage as Stage | null) ?? interviewStage ?? null);

  const [updated] = await ctx.db
    .update(responses)
    .set({ completedAt, hasContent, turningPointStage })
    .where(eq(responses.id, responseId))
    .returning();
  return updated!;
}

/**
 * Keeps a response out of every report not yet released (spec: Pooling and release > What counts).
 * Idempotent.
 *
 * - Safety and self-harm keep everything the device's own screens and chat read: its quick taps
 *   (the interviewer reads them on every turn), the "when" answer and the turning point. The
 *   exclusion often comes from another device (a safety report, a flagged second-device chat), and
 *   what a device sees may depend only on what it did itself (CLAUDE.md invariants 3 and 7). The
 *   daily run deletes the theme items once no chat can read them (retention/maintenance.ts).
 * - A minor's answers are deleted at once (spec: Under 18): that device's own session ended on the
 *   under-18 screen, so nothing it sees can change.
 * - A response already in a released report is left as it was released. It has reached the
 *   requester already; dropping it from the next all-time view would show them that someone
 *   reported, and which codes that person raised. A later safety report stays with moderation.
 */
export async function excludeResponse(ctx: Ctx, responseId: string, reason: "safety" | "self_harm" | "minor"): Promise<void> {
  const excluded = await ctx.db
    .update(responses)
    .set({
      excludedReason: reason,
      completedAt: null,
      hasContent: false,
      ...(reason === "safety" ? { safetyFlag: true } : {}),
      ...(reason === "minor" ? { minorFlag: true, quickStage: null, turningPointStage: null } : {}),
    })
    .where(and(eq(responses.id, responseId), isNull(responses.reportId)))
    .returning({ id: responses.id });
  if (reason === "minor" && excluded.length > 0) await ctx.db.delete(themeItems).where(eq(themeItems.responseId, responseId));
}
