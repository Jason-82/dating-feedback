import type { Clock } from "./clock";

/**
 * In-memory fixed-window rate limiter (spec: "IP addresses: never stored; rate limiting uses a
 * 24-hour in-memory window"). Keys live only in process memory and expire with their window,
 * so nothing (including IP addresses) is ever written to disk. Per-instance only: acceptable for
 * the MVP. Callers should hash or prefix keys so a key never contains a raw token.
 */
export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

export interface RateLimiter {
  hit(key: string, limit: number, windowMs: number): RateLimitResult;
  reset(): void;
}

const MAX_WINDOW_MS = 24 * 60 * 60 * 1000;

export function createRateLimiter(clock: Clock): RateLimiter {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  let lastSweep = 0;

  function sweep(now: number) {
    if (now - lastSweep < 60_000) return;
    lastSweep = now;
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= now) buckets.delete(key);
    }
  }

  return {
    hit(key, limit, windowMs) {
      if (windowMs > MAX_WINDOW_MS) throw new Error("Rate-limit windows are capped at 24 hours");
      const now = clock.now().getTime();
      sweep(now);
      let bucket = buckets.get(key);
      if (!bucket || bucket.resetAt <= now) {
        bucket = { count: 0, resetAt: now + windowMs };
        buckets.set(key, bucket);
      }
      bucket.count += 1;
      const allowed = bucket.count <= limit;
      return {
        allowed,
        remaining: Math.max(0, limit - bucket.count),
        retryAfterMs: allowed ? 0 : bucket.resetAt - now,
      };
    },
    reset() {
      buckets.clear();
    },
  };
}
