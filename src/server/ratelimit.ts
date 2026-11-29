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
 * - A key is a purpose prefix and one keyed hash (ctx.crypto.keyedHash) of everything that tells its
 *   buckets apart. Nothing else goes in it: no IP address, cookie, email or link token (spec: IP
 *   addresses are never stored), and no value another table stores either, such as a link's
 *   requests.token_hash, which would let anyone reading the database match a bucket to its link.
 *   Callers build them.
 * - Expired buckets are deleted on every job tick (purgeExpiredRateLimits).
 *
 * Call hit() outside any transaction: it uses the app's own connection, which on embedded PGlite an
 * open transaction holds.
 */
export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

export interface RateLimiter {
  /**
   * Counts a call against `key` and says whether it fits within `limit`. With `{ counts: false }`
   * the call is judged the same way, in the same one statement under the bucket's row lock, but adds
   * nothing and never starts or extends a window: for a limit that only some calls count against
   * (wrong passcodes), so every call does the same work and the database's order decides each one.
   */
  hit(key: string, limit: number, windowMs: number, options?: HitOptions): Promise<RateLimitResult>;
}

export interface HitOptions {
  /** False: judge the call without counting it. Default true. */
  counts?: boolean;
}

const MAX_WINDOW_MS = 24 * 60 * 60 * 1000;

export function createRateLimiter(deps: { db: Db; clock: Clock }): RateLimiter {
  return {
    async hit(key, limit, windowMs, options = {}) {
      if (windowMs > MAX_WINDOW_MS) throw new Error("Rate-limit windows are capped at 24 hours");
      const weight = options.counts === false ? 0 : 1;
      const now = deps.clock.now();
      // An uncounted call opens no window: a row it creates, or an ended window it finds, is left
      // ended (at the epoch), so the next counted hit starts the window as if no row were there.
      const resetAt = weight === 1 ? new Date(now.getTime() + windowMs) : new Date(0);
      const windowOver = sql`${rateLimitBuckets.resetAt} <= ${now}`;
      const [bucket] = await deps.db
        .insert(rateLimitBuckets)
        .values({ key, count: weight, resetAt })
        .onConflictDoUpdate({
          target: rateLimitBuckets.key,
          set: {
            // Counting stops one past the limit: every later hit is refused all the same, and a flood
            // of hits can't overflow the column.
            count: sql`case when ${windowOver} then ${sql.raw(String(weight))} else least(${rateLimitBuckets.count} + ${sql.raw(String(weight))}, ${limit + 1}) end`,
            resetAt: sql`case when ${windowOver} then ${resetAt} else ${rateLimitBuckets.resetAt} end`,
          },
        })
        .returning({ count: rateLimitBuckets.count, resetAt: rateLimitBuckets.resetAt });
      if (!bucket) throw new Error("rate-limit upsert returned no row");
      // The call fits when the calls counted before it are fewer than the limit.
      const allowed = bucket.count - weight < limit;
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
