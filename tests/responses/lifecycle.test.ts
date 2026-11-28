import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { reports, responses, themeItems } from "@/server/db/schema";
import { listRequestersWithEligibleResponses } from "@/server/reports/pooling";
import { excludeResponse, refreshResponse } from "@/server/responses/lifecycle";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeDate, makeRequest, makeResponse, makeUser } from "../helpers/fixtures";

/**
 * Excluding a response keeps it out of every report not yet released, without changing anything its
 * own device sees (CLAUDE.md invariants 3 and 7): only a minor's answers go at once, and a released
 * response stays as it was released.
 */

/** December's report takes responses finished by 2026-11-24 15:00 UTC; the clock starts on Nov 2. */
const PERIOD = "2026-12";

describe("response lifecycle: exclusion", () => {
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

  /** A finished response with two quick taps and a "when" answer, ready for December's report. */
  async function answered() {
    const user = await makeUser(t.ctx);
    const request = await makeRequest(t.ctx, await makeDate(t.ctx, user.id));
    const { id } = await makeResponse(t.ctx, request, {
      items: [
        { code: "positive.easy_to_talk_to", polarity: "positive" },
        { code: "conversation.work_talk", polarity: "negative" },
      ],
      turningPointStage: "during",
    });
    await t.ctx.db.update(responses).set({ quickStage: "during" }).where(eq(responses.id, id));
    expect(await listRequestersWithEligibleResponses(t.ctx, PERIOD)).toEqual([user.id]);
    return { id, userId: user.id };
  }

  async function row(responseId: string) {
    const [found] = await t.ctx.db.select().from(responses).where(eq(responses.id, responseId));
    return found!;
  }

  async function itemCount(responseId: string) {
    return (await t.ctx.db.select().from(themeItems).where(eq(themeItems.responseId, responseId))).length;
  }

  it.each(["safety", "self_harm"] as const)(
    "for %s keeps everything the device's own chat and screens read, and keeps the response out of reports",
    async (reason) => {
      const response = await answered();
      await excludeResponse(t.ctx, response.id, reason);
      await excludeResponse(t.ctx, response.id, reason);

      expect(await row(response.id)).toMatchObject({
        excludedReason: reason,
        safetyFlag: reason === "safety",
        minorFlag: false,
        completedAt: null,
        hasContent: false,
        quickStage: "during",
        turningPointStage: "during",
      });
      expect(await itemCount(response.id)).toBe(2);
      expect(await listRequestersWithEligibleResponses(t.ctx, PERIOD)).toEqual([]);

      // Later changes to the response (its chat ending, say) never make the kept taps count.
      expect(await refreshResponse(t.ctx, response.id)).toMatchObject({ completedAt: null, hasContent: false, turningPointStage: "during" });
    },
  );

  it("for a minor deletes the response's answers at once", async () => {
    const response = await answered();
    await excludeResponse(t.ctx, response.id, "minor");

    expect(await row(response.id)).toMatchObject({
      excludedReason: "minor",
      minorFlag: true,
      completedAt: null,
      hasContent: false,
      quickStage: null,
      turningPointStage: null,
    });
    expect(await itemCount(response.id)).toBe(0);
  });

  it("leaves a response in a released report exactly as it was released", async () => {
    const response = await answered();
    const reportId = randomUUID();
    await t.ctx.db
      .insert(reports)
      .values({ id: reportId, userId: response.userId, period: "2026-11", nResponses: 3, content: {}, releasedAt: t.clock.now() });
    await t.ctx.db.update(responses).set({ reportId }).where(eq(responses.id, response.id));
    const released = await row(response.id);

    for (const reason of ["safety", "self_harm", "minor"] as const) await excludeResponse(t.ctx, response.id, reason);
    expect(await row(response.id)).toEqual(released);
    expect(await itemCount(response.id)).toBe(2);
  });
});
