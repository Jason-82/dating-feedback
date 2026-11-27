import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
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
 * - `has_content`: the quick option had at least one tap or a "when" answer, or the interview was
 *   extracted (status done) with at least one responder answer. A response without content never
 *   counts toward a report.
 * - `turning_point_stage`: the interview's stage unless it is missing or unspecified, else the
 *   quick option's stage.
 * - Excluded responses (safety, self-harm, minor) never get a `completed_at`.
 */

export type ResponseRow = typeof responses.$inferSelect;
type Ctx = Pick<AppContext, "db" | "clock">;

/** Returns the request's response, creating it on first use. Safe under concurrent calls. */
export async function ensureResponse(ctx: Ctx, request: { id: string; userId: string }): Promise<ResponseRow> {
  await ctx.db
    .insert(responses)
    .values({ id: randomUUID(), requestId: request.id, userId: request.userId, createdAt: ctx.clock.now() })
    .onConflictDoNothing({ target: responses.requestId });
  const [row] = await ctx.db.select().from(responses).where(eq(responses.requestId, request.id));
  if (!row) throw new Error("response row missing after insert");
  return row;
}

const TERMINAL_EXTRACTION = new Set(["done", "failed", "skipped"]);

/** Recomputes completed_at, has_content and turning_point_stage from the response's parts. */
export async function refreshResponse(ctx: Ctx, responseId: string): Promise<ResponseRow> {
  const [response] = await ctx.db.select().from(responses).where(eq(responses.id, responseId));
  if (!response) throw new Error("response not found");
  const [interview] = await ctx.db.select().from(interviews).where(eq(interviews.responseId, responseId));
  const [quickCount] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(themeItems)
    .where(and(eq(themeItems.responseId, responseId), eq(themeItems.source, "quick")));

  const quickDone = response.quickSubmittedAt !== null;
  const quickHasContent = quickDone && ((quickCount?.n ?? 0) > 0 || response.quickStage !== null);

  const interviewInProgress =
    interview !== undefined && (interview.endedAt === null || !TERMINAL_EXTRACTION.has(interview.extractionStatus));
  const interviewHasContent =
    interview !== undefined && interview.extractionStatus === "done" && interview.turns > 0 && !interview.safetyFlag && !interview.minorFlag;

  const hasContent = quickHasContent || interviewHasContent;
  const finishTimes: Date[] = [];
  if (quickDone) finishTimes.push(response.quickSubmittedAt!);
  if (interview?.endedAt) finishTimes.push(interview.endedAt);

  const completedAt =
    response.excludedReason === null && hasContent && !interviewInProgress && finishTimes.length > 0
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

/** Marks a response as never reportable and drops its theme items. Idempotent. */
export async function excludeResponse(ctx: Ctx, responseId: string, reason: "safety" | "self_harm" | "minor"): Promise<void> {
  await ctx.db
    .update(responses)
    .set({
      excludedReason: reason,
      completedAt: null,
      ...(reason === "safety" ? { safetyFlag: true } : {}),
      ...(reason === "minor" ? { minorFlag: true } : {}),
    })
    .where(eq(responses.id, responseId));
  await ctx.db.delete(themeItems).where(eq(themeItems.responseId, responseId));
}
