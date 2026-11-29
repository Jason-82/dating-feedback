import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DAY_MS, MINUTE_MS } from "@/server/clock";
import { rateLimitBuckets } from "@/server/db/schema";
import { createRateLimiter, purgeExpiredRateLimits } from "@/server/ratelimit";
import { createTestContext, type TestContext } from "../helpers/context";

/**
 * The fixed-window limiter behind every rate limit (ratelimit.ts), kept in Postgres so that every
 * app instance counts against the same windows. The services' own limits are tested with them
 * (tests/responder/rate-limit.test.ts, tests/auth/magic-link.test.ts).
 */
describe("rate limiter (Postgres)", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset();
  });
  afterAll(async () => {
    await t.close();
  });

  const KEY = "test:bucket";

  async function storedBuckets() {
    return t.ctx.db.select().from(rateLimitBuckets);
  }

  it("allows `limit` hits in a window, then refuses with the time left until the window ends", async () => {
    const start = t.clock.now().getTime();
    expect(await t.ctx.rateLimiter.hit(KEY, 3, MINUTE_MS)).toEqual({ allowed: true, remaining: 2, retryAfterMs: 0 });
    t.clock.advance(10_000);
    expect(await t.ctx.rateLimiter.hit(KEY, 3, MINUTE_MS)).toEqual({ allowed: true, remaining: 1, retryAfterMs: 0 });
    t.clock.advance(10_000);
    expect(await t.ctx.rateLimiter.hit(KEY, 3, MINUTE_MS)).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
    t.clock.advance(15_000);
    // The window opened with the first hit, 35 s ago: 25 s of it are left.
    expect(await t.ctx.rateLimiter.hit(KEY, 3, MINUTE_MS)).toEqual({ allowed: false, remaining: 0, retryAfterMs: 25_000 });
    expect(await storedBuckets()).toEqual([{ key: KEY, count: 4, resetAt: new Date(start + MINUTE_MS) }]);
  });

  it("starts a new window exactly when the old one ends, and not a millisecond before", async () => {
    const start = t.clock.now().getTime();
    await t.ctx.rateLimiter.hit(KEY, 1, MINUTE_MS);
    t.clock.set(new Date(start + MINUTE_MS - 1));
    expect(await t.ctx.rateLimiter.hit(KEY, 1, MINUTE_MS)).toEqual({ allowed: false, remaining: 0, retryAfterMs: 1 });

    t.clock.set(new Date(start + MINUTE_MS));
    expect(await t.ctx.rateLimiter.hit(KEY, 1, MINUTE_MS)).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
    // The new window runs from that hit.
    expect(await storedBuckets()).toEqual([{ key: KEY, count: 1, resetAt: new Date(start + 2 * MINUTE_MS) }]);
    expect(await t.ctx.rateLimiter.hit(KEY, 1, MINUTE_MS)).toEqual({ allowed: false, remaining: 0, retryAfterMs: MINUTE_MS });
  });

  it("counts concurrent hits on one key atomically: exactly `limit` get through", async () => {
    const results = await Promise.all(Array.from({ length: 25 }, () => t.ctx.rateLimiter.hit(KEY, 10, MINUTE_MS)));
    expect(results.filter((result) => result.allowed)).toHaveLength(10);
    expect(results.filter((result) => !result.allowed).every((result) => result.retryAfterMs === MINUTE_MS)).toBe(true);
    // Counting stops one past the limit, so a flood of hits can't overflow the column.
    expect((await storedBuckets())[0]?.count).toBe(11);
  });

  it("keeps every key's window separate", async () => {
    await t.ctx.rateLimiter.hit("test:a", 1, MINUTE_MS);
    expect((await t.ctx.rateLimiter.hit("test:a", 1, MINUTE_MS)).allowed).toBe(false);
    expect((await t.ctx.rateLimiter.hit("test:b", 1, MINUTE_MS)).allowed).toBe(true);
  });

  it("shares windows between app instances on one database", async () => {
    // A second instance: its own limiter object, the same table.
    const other = createRateLimiter({ db: t.ctx.db, clock: t.clock });
    await t.ctx.rateLimiter.hit(KEY, 2, MINUTE_MS);
    await other.hit(KEY, 2, MINUTE_MS);
    expect((await t.ctx.rateLimiter.hit(KEY, 2, MINUTE_MS)).allowed).toBe(false);
    expect((await other.hit(KEY, 2, MINUTE_MS)).allowed).toBe(false);
  });

  it("follows the app's clock, never the database's", async () => {
    // Years from the database server's own time: windows still open and close by ctx.clock alone.
    t.clock.set("2031-06-01T12:00:00.000Z");
    await t.ctx.rateLimiter.hit(KEY, 1, MINUTE_MS);
    expect((await t.ctx.rateLimiter.hit(KEY, 1, MINUTE_MS)).allowed).toBe(false);
    t.clock.advance(MINUTE_MS);
    expect((await t.ctx.rateLimiter.hit(KEY, 1, MINUTE_MS)).allowed).toBe(true);
  });

  it("refuses windows over 24 hours", async () => {
    await expect(t.ctx.rateLimiter.hit(KEY, 1, DAY_MS + 1)).rejects.toThrow("capped at 24 hours");
    expect(await storedBuckets()).toEqual([]);
  });

  it("judges an uncounted call as a hit would, without counting it or starting a window", async () => {
    const start = t.clock.now().getTime();
    expect(await t.ctx.rateLimiter.hit(KEY, 2, MINUTE_MS, { counts: false })).toEqual({ allowed: true, remaining: 2, retryAfterMs: 0 });
    t.clock.advance(10_000);
    await t.ctx.rateLimiter.hit(KEY, 2, MINUTE_MS);
    // The window runs from the first counted hit, not from the uncounted call before it.
    const windowEnd = new Date(start + 10_000 + MINUTE_MS);
    expect(await storedBuckets()).toEqual([{ key: KEY, count: 1, resetAt: windowEnd }]);
    for (let i = 0; i < 3; i += 1) {
      expect(await t.ctx.rateLimiter.hit(KEY, 2, MINUTE_MS, { counts: false })).toEqual({ allowed: true, remaining: 1, retryAfterMs: 0 });
    }

    await t.ctx.rateLimiter.hit(KEY, 2, MINUTE_MS);
    t.clock.advance(20_000);
    // Full: refused as a hit would be, with 40 s of the window left, and the window isn't extended.
    expect(await t.ctx.rateLimiter.hit(KEY, 2, MINUTE_MS, { counts: false })).toEqual({ allowed: false, remaining: 0, retryAfterMs: 40_000 });
    expect(await storedBuckets()).toEqual([{ key: KEY, count: 2, resetAt: windowEnd }]);
    // Another limit reads the same count.
    expect(await t.ctx.rateLimiter.hit(KEY, 3, MINUTE_MS, { counts: false })).toEqual({ allowed: true, remaining: 1, retryAfterMs: 0 });
  });

  it("leaves an ended window ended, so the next counted hit starts one of its own", async () => {
    await t.ctx.rateLimiter.hit(KEY, 1, MINUTE_MS);
    t.clock.advance(MINUTE_MS);
    expect(await t.ctx.rateLimiter.hit(KEY, 1, MINUTE_MS, { counts: false })).toEqual({ allowed: true, remaining: 1, retryAfterMs: 0 });
    t.clock.advance(5_000);
    expect(await t.ctx.rateLimiter.hit(KEY, 1, MINUTE_MS)).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
    expect(await storedBuckets()).toEqual([{ key: KEY, count: 1, resetAt: new Date(t.clock.now().getTime() + MINUTE_MS) }]);

    // A row an uncounted call made, or emptied, has no window: the purge deletes it.
    await t.ctx.rateLimiter.hit("test:never-counted", 1, MINUTE_MS, { counts: false });
    expect(await purgeExpiredRateLimits(t.ctx)).toBe(1);
    expect((await storedBuckets()).map((bucket) => bucket.key)).toEqual([KEY]);
  });

  it("judges concurrent calls one after another, each against the hits counted before it", async () => {
    // Sent together, the uncounted call last: it is judged after every hit, never against an older count.
    const counted = Array.from({ length: 12 }, () => t.ctx.rateLimiter.hit(KEY, 10, MINUTE_MS));
    const results = await Promise.all([...counted, t.ctx.rateLimiter.hit(KEY, 10, MINUTE_MS, { counts: false })]);
    expect(results.filter((result) => result.allowed)).toHaveLength(10);
    expect(results.at(-1)).toMatchObject({ allowed: false, remaining: 0 });
    expect((await storedBuckets())[0]?.count).toBe(11);
  });

  it("purges only buckets whose window has ended", async () => {
    await t.ctx.rateLimiter.hit("test:short", 5, MINUTE_MS);
    await t.ctx.rateLimiter.hit("test:long", 5, DAY_MS);
    t.clock.advance(MINUTE_MS - 1);
    expect(await purgeExpiredRateLimits(t.ctx)).toBe(0);
    t.clock.advance(1);
    expect(await purgeExpiredRateLimits(t.ctx)).toBe(1);
    expect((await storedBuckets()).map((bucket) => bucket.key)).toEqual(["test:long"]);
  });
});
