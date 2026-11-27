import { randomUUID } from "node:crypto";
import { and, eq, gte, sql } from "drizzle-orm";
import type { AppContext } from "../context";
import { addDays } from "../clock";
import { moderationFlags, requesterEvents } from "../db/schema";

/**
 * Automatic moderation rules (spec: Edge cases > Stop): "Three stops or one safety report in 30 days
 * puts the requester in the moderation queue." A flag stays open until staff resolve it; at most one
 * open flag per requester per reason.
 */
export const STOPS_FOR_REVIEW = 3;
export const RULE_WINDOW_DAYS = 30;

type Ctx = Pick<AppContext, "db" | "clock">;

export type FlagReason = "stops" | "safety_report" | "fast_answers";

/** Links answered this soon after being made look like the requester (or a friend) answering them. */
export const FAST_ANSWER_MS = 10 * 60 * 1000;
export const FAST_ANSWERS_FOR_REVIEW = 3;

export async function raiseModerationFlag(ctx: Ctx, userId: string, reason: FlagReason): Promise<void> {
  await ctx.db
    .insert(moderationFlags)
    .values({ id: randomUUID(), userId, reason, createdAt: ctx.clock.now() })
    .onConflictDoNothing({
      target: [moderationFlags.userId, moderationFlags.reason],
      where: sql`${moderationFlags.resolvedAt} is null`,
    });
}

/** Records a stop and flags the requester once they reach 3 stops in 30 days. */
export async function recordStop(ctx: Ctx, userId: string): Promise<void> {
  const now = ctx.clock.now();
  await ctx.db.insert(requesterEvents).values({ id: randomUUID(), userId, kind: "link_stopped", createdAt: now });
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(requesterEvents)
    .where(
      and(
        eq(requesterEvents.userId, userId),
        eq(requesterEvents.kind, "link_stopped"),
        gte(requesterEvents.createdAt, addDays(now, -RULE_WINDOW_DAYS)),
      ),
    );
  if ((row?.n ?? 0) >= STOPS_FOR_REVIEW) await raiseModerationFlag(ctx, userId, "stops");
}

/**
 * Self-answering defense (spec: Privacy > requester answers their own links): a link answered within
 * 10 minutes of being made is recorded; 3 in 30 days put the requester in the moderation queue.
 */
export async function recordFastAnswer(ctx: Ctx, userId: string): Promise<void> {
  const now = ctx.clock.now();
  await ctx.db.insert(requesterEvents).values({ id: randomUUID(), userId, kind: "fast_answer", createdAt: now });
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(requesterEvents)
    .where(
      and(
        eq(requesterEvents.userId, userId),
        eq(requesterEvents.kind, "fast_answer"),
        gte(requesterEvents.createdAt, addDays(now, -RULE_WINDOW_DAYS)),
      ),
    );
  if ((row?.n ?? 0) >= FAST_ANSWERS_FOR_REVIEW) await raiseModerationFlag(ctx, userId, "fast_answers");
}
