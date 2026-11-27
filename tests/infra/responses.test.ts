import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { claimResponseForSession, ensureResponse, refreshResponse } from "@/server/responses/lifecycle";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeDate, makeRequest, makeResponderSession, makeUser } from "../helpers/fixtures";

describe("response lifecycle: pooled and shadow responses", () => {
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

  async function link() {
    const user = await makeUser(t.ctx);
    const date = await makeDate(t.ctx, user.id);
    return makeRequest(t.ctx, date);
  }

  it("gives the first device the pooled response and later devices shadows", async () => {
    const request = await link();
    const a = await makeResponderSession(t.ctx, request.id);
    const b = await makeResponderSession(t.ctx, request.id);

    const first = await claimResponseForSession(t.ctx, request, a.id);
    expect(first.isNewPooled).toBe(true);
    expect(first.response.isShadow).toBe(false);

    const again = await claimResponseForSession(t.ctx, request, a.id);
    expect(again.isNewPooled).toBe(false);
    expect(again.response.id).toBe(first.response.id);

    const second = await claimResponseForSession(t.ctx, request, b.id);
    expect(second.isNewPooled).toBe(false);
    expect(second.response.isShadow).toBe(true);

    expect((await ensureResponse(t.ctx, request)).id).toBe(first.response.id);
  });

  it("handles concurrent first sends from two devices: exactly one pooled", async () => {
    const request = await link();
    const a = await makeResponderSession(t.ctx, request.id);
    const b = await makeResponderSession(t.ctx, request.id);
    const [ra, rb] = await Promise.all([
      claimResponseForSession(t.ctx, request, a.id),
      claimResponseForSession(t.ctx, request, b.id),
    ]);
    expect([ra.response.isShadow, rb.response.isShadow].sort()).toEqual([false, true]);
    expect([ra.isNewPooled, rb.isNewPooled].filter(Boolean)).toHaveLength(1);
  });

  it("never gives a shadow response a completed_at", async () => {
    const request = await link();
    const a = await makeResponderSession(t.ctx, request.id);
    const b = await makeResponderSession(t.ctx, request.id);
    await claimResponseForSession(t.ctx, request, a.id);
    const { response: shadow } = await claimResponseForSession(t.ctx, request, b.id);
    const { db } = t.ctx;
    const { responses } = await import("@/server/db/schema");
    const { eq } = await import("drizzle-orm");
    await db.update(responses).set({ quickSubmittedAt: t.clock.now(), quickStage: "during" }).where(eq(responses.id, shadow.id));
    const refreshed = await refreshResponse(t.ctx, shadow.id);
    expect(refreshed.completedAt).toBeNull();
  });
});
