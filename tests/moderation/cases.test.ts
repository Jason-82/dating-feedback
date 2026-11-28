import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { addDays } from "@/server/clock";
import { safetyReports } from "@/server/db/schema";
import { getSafetyQueue, resolveSafetyReport, viewSafetyReport } from "@/server/moderation";
import { RETENTION } from "@/lib/domain";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeStaff, makeUser } from "../helpers/fixtures";
import { accessLogRows, appErrorOf, fileReport, resetModerationTest, sampleTranscript } from "./support";

const NOW = "2026-11-10T12:00:00.000Z";
const DETAILS = "He grabbed my arm when I tried to leave.";

describe("viewing a safety case", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext({ now: NOW });
  });
  beforeEach(async () => {
    await resetModerationTest(t, NOW);
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await t.close();
  });

  async function caseWithContent() {
    const staff = await makeStaff(t.ctx);
    const user = await makeUser(t.ctx);
    const id = await fileReport(t, { userId: user.id, source: "interviewer_flag", category: "pressure_or_coercion", details: DETAILS, transcript: sampleTranscript() });
    return { staff, user, id };
  }

  it("logs the read with its reason, then returns the decrypted details and chat copy", async () => {
    const { staff, user, id } = await caseWithContent();

    const view = await viewSafetyReport(t.ctx, staff, id, "  Reviewing the case within 48 hours  ");

    expect(view).toEqual({
      id,
      category: "pressure_or_coercion",
      source: "interviewer_flag",
      status: "open",
      createdAt: NOW,
      userId: user.id,
      resolvedAt: null,
      resolution: null,
      details: DETAILS,
      transcript: sampleTranscript(),
      contentDeleted: false,
      contentDeletedAt: null,
    });
    const log = await accessLogRows(t.ctx);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      staffId: staff.id,
      objectType: "safety_report",
      objectId: id,
      reason: "Reviewing the case within 48 hours",
      createdAt: t.clock.now(),
    });
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["blank", "     "],
    ["too short", "ok"],
    ["too long", "x".repeat(501)],
  ])("refuses a %s reason and reads nothing", async (_label, reason) => {
    const { staff, id } = await caseWithContent();
    const decrypt = vi.spyOn(t.ctx.crypto, "decrypt");
    const decryptJson = vi.spyOn(t.ctx.crypto, "decryptJson");

    const error = await appErrorOf(viewSafetyReport(t.ctx, staff, id, reason as unknown as string));

    expect(error.code).toBe("bad_request");
    expect(error.message).not.toContain("x".repeat(20));
    expect(await accessLogRows(t.ctx)).toEqual([]);
    expect(decrypt).not.toHaveBeenCalled();
    expect(decryptJson).not.toHaveBeenCalled();
  });

  it("decrypts nothing when the access log can't be written", async () => {
    const { id } = await caseWithContent();
    const decrypt = vi.spyOn(t.ctx.crypto, "decrypt");
    const decryptJson = vi.spyOn(t.ctx.crypto, "decryptJson");
    const unknownStaff = { id: randomUUID() }; // fails the access log's foreign key

    await expect(viewSafetyReport(t.ctx, unknownStaff, id, "Reviewing the case")).rejects.toThrow();

    expect(await accessLogRows(t.ctx)).toEqual([]);
    expect(decrypt).not.toHaveBeenCalled();
    expect(decryptJson).not.toHaveBeenCalled();
  });

  it("has already logged the read when decryption fails", async () => {
    const { staff, id } = await caseWithContent();
    vi.spyOn(t.ctx.crypto, "decrypt").mockImplementation(() => {
      throw new Error("key unavailable");
    });

    await expect(viewSafetyReport(t.ctx, staff, id, "Reviewing the case")).rejects.toThrow("key unavailable");

    expect((await accessLogRows(t.ctx)).map((row) => row.objectId)).toEqual([id]);
  });

  it("returns nulls and says so once the case is closed, and still logs the read", async () => {
    const { staff, id } = await caseWithContent();
    await resolveSafetyReport(t.ctx, staff, id, { resolution: "warned", note: "Warning sent for the next 1st" });
    const closedAt = t.clock.now();
    t.clock.advance(3_600_000);

    const view = await viewSafetyReport(t.ctx, staff, id, "Checking the closed case");

    expect(view).toMatchObject({
      status: "closed",
      resolvedAt: closedAt.toISOString(),
      resolution: "warned: Warning sent for the next 1st",
      details: null,
      transcript: null,
      contentDeleted: true,
      contentDeletedAt: closedAt.toISOString(),
    });
    expect(JSON.stringify(view)).not.toContain("grabbed");
    expect(await accessLogRows(t.ctx)).toHaveLength(1);
  });

  it("treats content past the 90-day limit as deleted, and deletes it, even before the daily purge", async () => {
    const { staff, id } = await caseWithContent();
    t.clock.advanceDays(RETENTION.safetyTranscriptMaxDays);

    const view = await viewSafetyReport(t.ctx, staff, id, "Late review");

    expect(view).toMatchObject({ status: "open", details: null, transcript: null, contentDeleted: true, contentDeletedAt: t.clock.now().toISOString() });
    const [row] = await t.ctx.db.select().from(safetyReports).where(eq(safetyReports.id, id));
    expect(row).toMatchObject({ detailsEnc: null, transcriptEnc: null, contentDeletedAt: t.clock.now() });
  });

  it("shows content up to the last moment before the limit", async () => {
    const { staff, id } = await caseWithContent();
    t.clock.set(new Date(addDays(new Date(NOW), RETENTION.safetyTranscriptMaxDays).getTime() - 1));

    expect((await viewSafetyReport(t.ctx, staff, id, "Late review")).details).toBe(DETAILS);
  });

  it("returns a report with no details and no chat copy as nulls without calling it deleted", async () => {
    const staff = await makeStaff(t.ctx);
    const id = await fileReport(t, { userId: null, details: null });

    expect(await viewSafetyReport(t.ctx, staff, id, "Reviewing the case")).toMatchObject({
      userId: null,
      details: null,
      transcript: null,
      contentDeleted: false,
    });
  });

  it("answers not found for unknown and malformed ids, and logs nothing", async () => {
    const staff = await makeStaff(t.ctx);

    expect((await appErrorOf(viewSafetyReport(t.ctx, staff, randomUUID(), "Reviewing the case"))).code).toBe("not_found");
    expect((await appErrorOf(viewSafetyReport(t.ctx, staff, "1 or 1=1", "Reviewing the case"))).code).toBe("not_found");
    expect(await accessLogRows(t.ctx)).toEqual([]);
  });

  it("refuses a disabled staff account before reading anything", async () => {
    const { staff, id } = await caseWithContent();

    const error = await appErrorOf(viewSafetyReport(t.ctx, { ...staff, disabledAt: t.clock.now() }, id, "Reviewing the case"));

    expect(error.code).toBe("forbidden");
    expect(await accessLogRows(t.ctx)).toEqual([]);
  });
});

describe("closing a safety case", () => {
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

  it("closes the case, records who closed it and how, and deletes its content", async () => {
    const staff = await makeStaff(t.ctx);
    const user = await makeUser(t.ctx);
    const id = await fileReport(t, { userId: user.id, details: DETAILS, transcript: sampleTranscript() });
    t.clock.advance(5 * 3_600_000);

    const closed = await resolveSafetyReport(t.ctx, staff, id, { resolution: "suspended", note: "  Suspended after review  " });

    const now = t.clock.now();
    expect(closed).toEqual({
      id,
      status: "closed",
      resolution: "suspended: Suspended after review",
      resolvedAt: now.toISOString(),
      contentDeletedAt: now.toISOString(),
    });
    const [row] = await t.ctx.db.select().from(safetyReports).where(eq(safetyReports.id, id));
    expect(row).toMatchObject({
      status: "closed",
      resolvedAt: now,
      resolvedByStaffId: staff.id,
      resolution: "suspended: Suspended after review",
      detailsEnc: null,
      transcriptEnc: null,
      contentDeletedAt: now,
      userId: user.id,
    });
    expect((await getSafetyQueue(t.ctx)).reports).toEqual([]);
  });

  it("stores the resolution code alone when there is no note", async () => {
    const staff = await makeStaff(t.ctx);
    const id = await fileReport(t, { userId: null });

    expect((await resolveSafetyReport(t.ctx, staff, id, { resolution: "no_action" })).resolution).toBe("no_action");
    expect((await resolveSafetyReport(t.ctx, staff, await fileReport(t, { userId: null }), { resolution: "other", note: "   " })).resolution).toBe(
      "other",
    );
  });

  it("keeps the earlier deletion time of content already purged at the 90-day limit", async () => {
    const staff = await makeStaff(t.ctx);
    const id = await fileReport(t, { userId: null });
    const purgedAt = addDays(t.clock.now(), RETENTION.safetyTranscriptMaxDays);
    await t.ctx.db.update(safetyReports).set({ detailsEnc: null, transcriptEnc: null, contentDeletedAt: purgedAt }).where(eq(safetyReports.id, id));
    t.clock.set(addDays(purgedAt, 2));

    const closed = await resolveSafetyReport(t.ctx, staff, id, { resolution: "no_action" });

    expect(closed.contentDeletedAt).toBe(purgedAt.toISOString());
    expect(closed.resolvedAt).toBe(t.clock.now().toISOString());
  });

  it("refuses to close a case twice and leaves the first resolution", async () => {
    const staff = await makeStaff(t.ctx);
    const other = await makeStaff(t.ctx);
    const id = await fileReport(t, { userId: null });
    await resolveSafetyReport(t.ctx, staff, id, { resolution: "no_action" });

    expect((await appErrorOf(resolveSafetyReport(t.ctx, other, id, { resolution: "banned" }))).code).toBe("conflict");
    const [row] = await t.ctx.db.select().from(safetyReports).where(eq(safetyReports.id, id));
    expect(row).toMatchObject({ resolution: "no_action", resolvedByStaffId: staff.id });
  });

  it("answers not found for unknown and malformed ids", async () => {
    const staff = await makeStaff(t.ctx);
    expect((await appErrorOf(resolveSafetyReport(t.ctx, staff, randomUUID(), { resolution: "no_action" }))).code).toBe("not_found");
    expect((await appErrorOf(resolveSafetyReport(t.ctx, staff, "nope", { resolution: "no_action" }))).code).toBe("not_found");
  });

  it("validates the body without echoing the note", async () => {
    const staff = await makeStaff(t.ctx);
    const id = await fileReport(t, { userId: null, details: DETAILS });
    const longNote = `${"secret note ".repeat(84)}`; // 1,008 characters

    const badResolution = await appErrorOf(resolveSafetyReport(t.ctx, staff, id, { resolution: "maybe" } as never));
    const tooLong = await appErrorOf(resolveSafetyReport(t.ctx, staff, id, { resolution: "other", note: longNote }));

    expect(badResolution).toMatchObject({ code: "bad_request", message: "Invalid request: resolution." });
    expect(tooLong).toMatchObject({ code: "bad_request", message: "Invalid request: note." });
    const [row] = await t.ctx.db.select().from(safetyReports).where(eq(safetyReports.id, id));
    expect(row!.status).toBe("open");
    expect(row!.detailsEnc).not.toBeNull();
  });
});
