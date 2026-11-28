import { lte, sql } from "drizzle-orm";
import type { Clock } from "./clock";
import type { Db } from "./db/client";
import { rateLimitBuckets } from "./db/schema";

/**
 * Fixed-window rate limits, kept in Postgres (rate_limit_buckets) so every app instance counts
 * against the same windows: on a serverless host each request may run on a different, short-lived
 * instance, and a count kept in process memory would neither survive nor be shared.
 *
 * - A hit is one atomic upsert: it counts the call, or starts a new window when the stored one has
 *   ended (reset_at <= now), and returns the count and the window's end. Concurrent hits on one key
 *   queue on its row lock, so none is lost, and keys never share rows, so one client's hits never
 *   wait on, or show in, another key's window.
 * - "Now" is ctx.clock, never the database's now(), so tests (and a test environment's clock) set it.
 * - Keys are a purpose prefix plus keyed hashes (ctx.crypto.keyedHash): no IP address, cookie, email
 *   or link token is ever stored (spec: IP addresses are never stored). Callers build them.
 * - Expired buckets are deleted on every job tick (purgeExpiredRateLimits).
 *
 * Call hit() outside any transaction: it writes through the app's own connection, which on embedded
 * PGlite an open transaction holds.
 */
export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

export interface RateLimiter {
  hit(key: string, limit: number, windowMs: number): Promise<RateLimitResult>;
}

const MAX_WINDOW_MS = 24 * 60 * 60 * 1000;

export function createRateLimiter(deps: { db: Db; clock: Clock }): RateLimiter {
  return {
    async hit(key, limit, windowMs) {
      if (windowMs > MAX_WINDOW_MS) throw new Error("Rate-limit windows are capped at 24 hours");
      const now = deps.clock.now();
      const resetAt = new Date(now.getTime() + windowMs);
      const windowOver = sql`${rateLimitBuckets.resetAt} <= ${now}`;
      const [bucket] = await deps.db
        .insert(rateLimitBuckets)
        .values({ key, count: 1, resetAt })
        .onConflictDoUpdate({
          target: rateLimitBuckets.key,
          set: {
            // Counting stops one past the limit: every later hit is refused all the same, and a flood
            // of hits can't overflow the column.
            count: sql`case when ${windowOver} then 1 else least(${rateLimitBuckets.count} + 1, ${limit + 1}) end`,
            resetAt: sql`case when ${windowOver} then ${resetAt} else ${rateLimitBuckets.resetAt} end`,
          },
        })
        .returning({ count: rateLimitBuckets.count, resetAt: rateLimitBuckets.resetAt });
      if (!bucket) throw new Error("rate-limit upsert returned no row");
      const allowed = bucket.count <= limit;
      return {
        allowed,
        remaining: Math.max(0, limit - bucket.count),
        retryAfterMs: allowed ? 0 : bucket.resetAt.getTime() - now.getTime(),
      };
    },
  };
}

/** Deletes buckets whose window has ended (a hit on one would start a new window anyway). Returns how many. */
export async function purgeExpiredRateLimits(ctx: { db: Db; clock: Clock }): Promise<number> {
  const deleted = await ctx.db
    .delete(rateLimitBuckets)
    .where(lte(rateLimitBuckets.resetAt, ctx.clock.now()))
    .returning({ key: rateLimitBuckets.key });
  return deleted.length;
}
