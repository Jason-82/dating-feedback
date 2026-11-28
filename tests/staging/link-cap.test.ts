import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { LINKS_PER_30_DAYS, TEST_ENVIRONMENT_LINKS_PER_30_DAYS } from "@/lib/domain";
import { HOUR_MS } from "@/server/clock";
import type { AppContext } from "@/server/context";
import { createFeedbackLink } from "@/server/dates/service";
import { getStats } from "@/server/dates/stats";
import { requesterEvents } from "@/server/db/schema";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { makeDate, makeUser } from "../helpers/fixtures";

/**
 * The link cap in the test environment: one person makes every link there, for many pretend dates,
 * so 12 per 30 days becomes 1000 (config.linksPer30Days). Everywhere else it stays 12.
 */

const NOW = "2026-11-20T10:00:00.000Z";

/** Puts `count` link_created events in the requester's log, an hour ago. */
async function linksAlreadyMade(ctx: AppContext, userId: string, count: number): Promise<void> {
  const createdAt = new Date(ctx.clock.now().getTime() - HOUR_MS);
  await ctx.db.insert(requesterEvents).values(Array.from({ length: count }, () => ({ id: randomUUID(), userId, kind: "link_created", createdAt })));
}

async function newLink(ctx: AppContext, userId: string) {
  const date = await makeDate(ctx, userId, { outcome: "no" });
  return createFeedbackLink(ctx, { id: userId }, date.id, { templateId: "after_no" });
}

describe("the link cap in the test environment", () => {
  let t: StagingTestContext;
  beforeAll(async () => {
    t = await createStagingTestContext({ now: NOW });
  });
  beforeEach(async () => {
    await t.reset(NOW);
  });
  afterAll(async () => {
    await t.close();
  });

  it("lets a requester go past 12 links in 30 days, and the dashboard shows the higher cap", async () => {
    const user = await makeUser(t.ctx);
    await linksAlreadyMade(t.ctx, user.id, LINKS_PER_30_DAYS);
    await expect(newLink(t.ctx, user.id)).resolves.toMatchObject({ date: { link: { status: "live" } } });
    expect((await getStats(t.ctx, { ...user, timeZone: "UTC" })).links).toEqual({ used: LINKS_PER_30_DAYS + 1, limit: TEST_ENVIRONMENT_LINKS_PER_30_DAYS, windowDays: 30 });
  });

  it("still stops at its own cap of 1000", async () => {
    const user = await makeUser(t.ctx);
    await linksAlreadyMade(t.ctx, user.id, TEST_ENVIRONMENT_LINKS_PER_30_DAYS);
    await expect(newLink(t.ctx, user.id)).rejects.toMatchObject({
      code: "limit_reached",
      message: "You've made 1000 feedback links in the last 30 days. You can make another once one of them is more than 30 days old.",
    });
  });
});

describe("the link cap anywhere else", () => {
  let other: TestContext;
  beforeAll(async () => {
    other = await createTestContext({ now: NOW });
  });
  afterAll(async () => {
    await other.close();
  });

  it("stays 12 per 30 days", async () => {
    expect(other.ctx.config.linksPer30Days).toBe(12);
    const user = await makeUser(other.ctx);
    await linksAlreadyMade(other.ctx, user.id, LINKS_PER_30_DAYS);
    await expect(newLink(other.ctx, user.id)).rejects.toMatchObject({ code: "limit_reached" });
    expect((await getStats(other.ctx, { ...user, timeZone: "UTC" })).links.limit).toBe(12);
  });
});
