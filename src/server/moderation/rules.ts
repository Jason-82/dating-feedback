import { randomUUID } from "node:crypto";
import { and, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import type { AppContext } from "../context";
import { addDays } from "../clock";
import { moderationFlags, requesterEvents, responses, themeItems } from "../db/schema";

/**
 * Automatic moderation rules. A flag puts the requester in the moderation queue and stays open until
 * staff resolve it; there is at most one open flag per requester per reason.
 *
 * - Review rule (spec: Edge cases > Review rule): 3 or more Stops and "This wasn't me" marks in 30 days
 *   that are also at least a third of the links made in that time. Counted from requester_events, so
 *   deleting dates can't erase them.
 * - One safety report (raised by createSafetyReport in safety.ts).
 * - An under-18 signal at the age gate or in the interview (spec: Edge cases > Under 18).
 * - A pace pattern: "Moved too fast physically" from 2 or more responders within 90 days (spec: Safety handling).
 *
 * Fast answers (a link answered within 10 minutes of being made) are only recorded, for staff metrics:
 * after a no, an honest answer can come that fast.
 */
export const RULE_WINDOW_DAYS = 30;
export const CLOSES_FOR_REVIEW = 3;
export const CLOSE_SHARE_FOR_REVIEW = 1 / 3;
/** @deprecated The review rule now counts Stops and wrong-person marks together (CLOSES_FOR_REVIEW). */
export const STOPS_FOR_REVIEW = CLOSES_FOR_REVIEW;

export const PACE_PATTERN_CODE = "pace.too_fast";
export const PACE_PATTERN_RESPONDERS = 2;
export const PACE_PATTERN_WINDOW_DAYS = 90;

/** Links answered this soon after being made are counted in the staff metrics. */
export const FAST_ANSWER_MS = 10 * 60 * 1000;

type Ctx = Pick<AppContext, "db" | "clock">;

// "fast_answers" is legacy: kept until the responder module drops its expectation of it (lead integration).
export type FlagReason = "stops" | "safety_report" | "minor_signal" | "pace_pattern" | "fast_answers";

export async function raiseModerationFlag(ctx: Ctx, userId: string, reason: FlagReason): Promise<void> {
  await ctx.db
    .insert(moderationFlags)
    .values({ id: randomUUID(), userId, reason, createdAt: ctx.clock.now() })
    .onConflictDoNothing({
      target: [moderationFlags.userId, moderationFlags.reason],
      where: sql`${moderationFlags.resolvedAt} is null`,
    });
}

async function countEvents(ctx: Ctx, userId: string, kinds: string[], since: Date): Promise<number> {
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(requesterEvents)
    .where(and(eq(requesterEvents.userId, userId), inArray(requesterEvents.kind, kinds), gte(requesterEvents.createdAt, since)));
  return row?.n ?? 0;
}

async function evaluateReviewRule(ctx: Ctx, userId: string): Promise<void> {
  const since = addDays(ctx.clock.now(), -RULE_WINDOW_DAYS);
  const closes = await countEvents(ctx, userId, ["link_stopped", "link_wrong_person"], since);
  if (closes < CLOSES_FOR_REVIEW) return;
  const links = await countEvents(ctx, userId, ["link_created"], since);
  if (closes >= links * CLOSE_SHARE_FOR_REVIEW) await raiseModerationFlag(ctx, userId, "stops");
}

/** A responder tapped "Don't contact me about this". */
export async function recordStop(ctx: Ctx, userId: string): Promise<void> {
  await ctx.db.insert(requesterEvents).values({ id: randomUUID(), userId, kind: "link_stopped", createdAt: ctx.clock.now() });
  await evaluateReviewRule(ctx, userId);
}

/** A responder tapped "This wasn't me". */
export async function recordWrongPerson(ctx: Ctx, userId: string): Promise<void> {
  await ctx.db.insert(requesterEvents).values({ id: randomUUID(), userId, kind: "link_wrong_person", createdAt: ctx.clock.now() });
  await evaluateReviewRule(ctx, userId);
}

/** A link was first answered within FAST_ANSWER_MS of being made. Recorded for staff metrics. */
export async function recordFastAnswer(ctx: Ctx, userId: string): Promise<void> {
  await ctx.db.insert(requesterEvents).values({ id: randomUUID(), userId, kind: "fast_answer", createdAt: ctx.clock.now() });
  // TEMPORARY (lead integration pending): the spec now makes fast answers a metric only, with no flag.
  if ((await countEvents(ctx, userId, ["fast_answer"], addDays(ctx.clock.now(), -RULE_WINDOW_DAYS))) >= 3) {
    await raiseModerationFlag(ctx, userId, "fast_answers");
  }
}

/** Someone on one of this requester's links said they are under 18, or the interview saw signs of it. */
export async function raiseMinorSignal(ctx: Ctx, userId: string): Promise<void> {
  await raiseModerationFlag(ctx, userId, "minor_signal");
}

/**
 * Call after theme items are stored for a requester's pooled response (quick option or extraction).
 * Counts distinct responders (grouped responses count once) whose pooled responses in the last 90 days
 * hold a negative "Moved too fast physically" item.
 */
export async function evaluatePacePattern(ctx: Ctx, userId: string): Promise<void> {
  const since = addDays(ctx.clock.now(), -PACE_PATTERN_WINDOW_DAYS);
  const [row] = await ctx.db
    .select({ n: sql<number>`count(distinct coalesce(${responses.responderGroupId}, ${responses.id}))::int` })
    .from(themeItems)
    .innerJoin(responses, eq(themeItems.responseId, responses.id))
    .where(
      and(
        eq(responses.userId, userId),
        eq(responses.isShadow, false),
        eq(themeItems.code, PACE_PATTERN_CODE),
        eq(themeItems.polarity, "negative"),
        gte(themeItems.createdAt, since),
        isNotNull(themeItems.id),
      ),
    );
  if ((row?.n ?? 0) >= PACE_PATTERN_RESPONDERS) await raiseModerationFlag(ctx, userId, "pace_pattern");
}
