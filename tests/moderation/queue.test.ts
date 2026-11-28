import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { moderationFlags, safetyReports } from "@/server/db/schema";
import {
  createSafetyReport,
  getSafetyQueue,
  raiseModerationFlag,
  recordFastAnswer,
  recordStop,
  resolveFlag,
  resolveSafetyReport,
  SAFETY_REVIEW_TARGET_HOURS,
} from "@/server/moderation";
import { SafetyQueueResponse } from "@/lib/contracts";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeStaff, makeUser } from "../helpers/fixtures";
import { addEvents, appErrorOf, fileReport, hoursAfter, resetModerationTest, sampleTranscript } from "./support";

const NOW = "2026-11-10T12:00:00.000Z";

describe("safety queue", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext({ now: NOW });
  });
  beforeEach(async () => {
    await resetModerationTest(t, NOW);
  });
  afterAll(async () => {
    await t.close();
  });

  it("lists open reports oldest first, with hours open and overdue past the 48-hour target", async () => {
    const user = await makeUser(t.ctx);
    const now = t.clock.now();
    // Filed out of order on purpose.
    const recent = await fileReport(t, { userId: user.id, at: hoursAfter(now, -36.25), category: "threats" });
    const overdue = await fileReport(t, { userId: user.id, at: hoursAfter(now, -49), source: "keyword_screen" });
    const atTarget = await fileReport(t, { userId: null, at: hoursAfter(now, -SAFETY_REVIEW_TARGET_HOURS) });

    const queue = await getSafetyQueue(t.ctx);

    expect(queue.reports.map((r) => r.id)).toEqual([overdue, atTarget, recent]);
    expect(queue.reports.map((r) => [r.hoursOpen, r.overdue])).toEqual([
      [49, true],
      [48, false],
      [36.3, false],
    ]);
    expect(queue.reports[0]).toEqual({
      id: overdue,
      createdAt: hoursAfter(now, -49).toISOString(),
      source: "keyword_screen",
      category: "felt_unsafe",
      status: "open",
      userId: user.id,
      hoursOpen: 49,
      overdue: true,
    });
    expect(queue.reports[1]!.userId).toBeNull();
    expect(() => SafetyQueueResponse.parse(queue)).not.toThrow();
  });

  it("leaves closed cases out", async () => {
    const staff = await makeStaff(t.ctx);
    const user = await makeUser(t.ctx);
    const open = await fileReport(t, { userId: user.id });
    const closed = await fileReport(t, { userId: user.id });
    await resolveSafetyReport(t.ctx, staff, closed, { resolution: "no_action" });

    expect((await getSafetyQueue(t.ctx)).reports.map((r) => r.id)).toEqual([open]);
  });

  it("carries no case content: no details, no transcript, no fields beyond the contract", async () => {
    const user = await makeUser(t.ctx);
    await fileReport(t, { userId: user.id, details: "He followed me to my car afterwards.", transcript: sampleTranscript() });

    const queue = await getSafetyQueue(t.ctx);
    const text = JSON.stringify(queue);

    expect(text).not.toContain("followed me");
    expect(text).not.toContain("his place");
    expect(Object.keys(queue.reports[0]!).sort()).toEqual(
      ["category", "createdAt", "hoursOpen", "id", "overdue", "source", "status", "userId"].sort(),
    );
  });

  it("lists open flags oldest first and leaves resolved ones out", async () => {
    const staff = await makeStaff(t.ctx);
    const first = await makeUser(t.ctx);
    const second = await makeUser(t.ctx);
    await raiseModerationFlag(t.ctx, second.id, "stops");
    t.clock.advance(60_000);
    await raiseModerationFlag(t.ctx, first.id, "fast_answers");
    t.clock.advance(60_000);
    await raiseModerationFlag(t.ctx, first.id, "stops");
    const [resolved] = await t.ctx.db
      .select()
      .from(moderationFlags)
      .where(and(eq(moderationFlags.userId, first.id), eq(moderationFlags.reason, "fast_answers")));
    await resolveFlag(t.ctx, staff, resolved!.id);

    const { flags } = await getSafetyQueue(t.ctx);

    expect(flags.map((f) => [f.userId, f.reason])).toEqual([
      [second.id, "stops"],
      [first.id, "stops"],
    ]);
    expect(flags[0]!.createdAt).toBe(NOW);
  });

  describe("the shared rules put requesters in the queue", () => {
    it("3 stops in 30 days (out of 3 links) raise a stops flag, and not before", async () => {
      const user = await makeUser(t.ctx);
      const now = t.clock.now();
      await addEvents(t.ctx, user.id, "link_created", [hoursAfter(now, -72), hoursAfter(now, -48), hoursAfter(now, -24)]);

      await recordStop(t.ctx, user.id);
      await recordStop(t.ctx, user.id);
      expect((await getSafetyQueue(t.ctx)).flags).toEqual([]);

      await recordStop(t.ctx, user.id);
      expect((await getSafetyQueue(t.ctx)).flags.map((f) => [f.userId, f.reason])).toEqual([[user.id, "stops"]]);
    });

    it("one safety report puts the case and a safety_report flag in the queue", async () => {
      const user = await makeUser(t.ctx);
      const { id } = await createSafetyReport(t.ctx, {
        requestId: null,
        userId: user.id,
        source: "interviewer_flag",
        category: "unspecified",
        transcript: sampleTranscript(),
      });

      const queue = await getSafetyQueue(t.ctx);

      expect(queue.reports.map((r) => [r.id, r.source, r.category, r.userId])).toEqual([[id, "interviewer_flag", "unspecified", user.id]]);
      expect(queue.flags.map((f) => [f.userId, f.reason])).toEqual([[user.id, "safety_report"]]);
    });

    it("a second report while the flag is open doesn't add a second flag", async () => {
      const user = await makeUser(t.ctx);
      await fileReport(t, { userId: user.id });
      await fileReport(t, { userId: user.id });

      const queue = await getSafetyQueue(t.ctx);
      expect(queue.reports).toHaveLength(2);
      expect(queue.flags).toHaveLength(1);
    });

    it("3 fast answers in 30 days raise a fast_answers flag", async () => {
      const user = await makeUser(t.ctx);
      for (let i = 0; i < 3; i += 1) await recordFastAnswer(t.ctx, user.id);

      expect((await getSafetyQueue(t.ctx)).flags.map((f) => f.reason)).toEqual(["fast_answers"]);
    });
  });
});

describe("resolving a flag", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext({ now: NOW });
  });
  beforeEach(async () => {
    await resetModerationTest(t, NOW);
  });
  afterAll(async () => {
    await t.close();
  });

  async function openFlag(userId: string): Promise<string> {
    await raiseModerationFlag(t.ctx, userId, "safety_report");
    const [flag] = await t.ctx.db.select().from(moderationFlags).where(eq(moderationFlags.userId, userId));
    return flag!.id;
  }

  it("records who resolved it and when, and takes it out of the queue", async () => {
    const staff = await makeStaff(t.ctx);
    const user = await makeUser(t.ctx);
    const flagId = await openFlag(user.id);
    t.clock.advance(3_600_000);

    const resolved = await resolveFlag(t.ctx, staff, flagId);

    expect(resolved).toEqual({ id: flagId, userId: user.id, reason: "safety_report", resolvedAt: t.clock.now().toISOString() });
    const [row] = await t.ctx.db.select().from(moderationFlags).where(eq(moderationFlags.id, flagId));
    expect(row!.resolvedAt).toEqual(t.clock.now());
    expect(row!.resolvedByStaffId).toBe(staff.id);
    expect((await getSafetyQueue(t.ctx)).flags).toEqual([]);
  });

  it("lets the rule raise a new flag once the old one is resolved", async () => {
    const staff = await makeStaff(t.ctx);
    const user = await makeUser(t.ctx);
    await resolveFlag(t.ctx, staff, await openFlag(user.id));

    await fileReport(t, { userId: user.id });

    expect((await getSafetyQueue(t.ctx)).flags.map((f) => [f.userId, f.reason])).toEqual([[user.id, "safety_report"]]);
  });

  it("refuses to resolve a flag twice", async () => {
    const staff = await makeStaff(t.ctx);
    const user = await makeUser(t.ctx);
    const flagId = await openFlag(user.id);
    await resolveFlag(t.ctx, staff, flagId);
    const resolvedAt = t.clock.now();
    t.clock.advance(60_000);

    expect((await appErrorOf(resolveFlag(t.ctx, staff, flagId))).code).toBe("conflict");
    const [row] = await t.ctx.db.select().from(moderationFlags).where(eq(moderationFlags.id, flagId));
    expect(row!.resolvedAt).toEqual(resolvedAt);
  });

  it("answers not found for unknown and malformed ids", async () => {
    const staff = await makeStaff(t.ctx);
    expect((await appErrorOf(resolveFlag(t.ctx, staff, "3f2b9c1e-5d4a-4c3b-9a8f-7e6d5c4b3a21"))).code).toBe("not_found");
    expect((await appErrorOf(resolveFlag(t.ctx, staff, "not-a-uuid"))).code).toBe("not_found");
  });

  it("refuses a disabled staff account", async () => {
    const staff = await makeStaff(t.ctx);
    const user = await makeUser(t.ctx);
    const flagId = await openFlag(user.id);

    expect((await appErrorOf(resolveFlag(t.ctx, { ...staff, disabledAt: t.clock.now() }, flagId))).code).toBe("forbidden");
    const [row] = await t.ctx.db.select().from(moderationFlags).where(eq(moderationFlags.id, flagId));
    expect(row!.resolvedAt).toBeNull();
  });
});

describe("the queue and safety_reports stay in step", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext({ now: NOW });
  });
  beforeEach(async () => {
    await resetModerationTest(t, NOW);
  });
  afterAll(async () => {
    await t.close();
  });

  it("shows a report whose requester was deleted (user id cleared) until it closes", async () => {
    const user = await makeUser(t.ctx);
    const id = await fileReport(t, { userId: user.id });
    await t.ctx.db.update(safetyReports).set({ userId: null }).where(eq(safetyReports.id, id));

    expect((await getSafetyQueue(t.ctx)).reports.map((r) => [r.id, r.userId])).toEqual([[id, null]]);
  });
});
