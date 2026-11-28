import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { POST as resolveFlagRoute } from "@/app/api/admin/flags/[id]/resolve/route";
import { POST as closeCaseRoute } from "@/app/api/admin/safety/[id]/close/route";
import { POST as viewCaseRoute } from "@/app/api/admin/safety/[id]/view/route";
import { GET as queueRoute } from "@/app/api/admin/safety/route";
import { SafetyQueueResponse } from "@/lib/contracts";
import { HOUR_MS } from "@/server/clock";
import { moderationFlags, staffAccessLog } from "@/server/db/schema";
import { raiseMinorSignal } from "@/server/moderation";
import { createTestContext, type TestContext } from "../../helpers/context";
import { makeUser } from "../../helpers/fixtures";
import { callRoute, useContextForRoutes } from "../../helpers/http";
import { accessLog, CASE_DETAILS, CASE_TRANSCRIPT, fileSafetyReport, signedInStaff, storedCase } from "./support";

const NOW = "2026-11-10T12:00:00.000Z";

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext({ now: NOW });
  useContextForRoutes(t.ctx);
});
beforeEach(async () => {
  await t.reset(NOW);
  vi.restoreAllMocks();
});
afterAll(async () => {
  await t.close();
});

const hoursAgo = (hours: number) => new Date(t.clock.now().getTime() - hours * HOUR_MS);

const queue = (cookies: Record<string, string>) => callRoute(queueRoute, { path: "/api/admin/safety", cookies });

const viewCase = (id: string, body: unknown, cookies: Record<string, string>) =>
  callRoute(viewCaseRoute, { path: `/api/admin/safety/${id}/view`, params: { id }, body, cookies });

const closeCase = (id: string, body: unknown, cookies: Record<string, string>) =>
  callRoute(closeCaseRoute, { path: `/api/admin/safety/${id}/close`, params: { id }, body, cookies });

const resolveFlag = (id: string, cookies: Record<string, string>) =>
  callRoute(resolveFlagRoute, { method: "POST", path: `/api/admin/flags/${id}/resolve`, params: { id }, cookies });

describe("GET /api/admin/safety", () => {
  it("lists open cases oldest first with hours open and the 48-hour overdue mark, plus open flags", async () => {
    const { cookies } = await signedInStaff(t);
    const user = await makeUser(t.ctx);
    const recent = await fileSafetyReport(t, { userId: user.id, at: hoursAgo(5), source: "form", category: "felt_unsafe" });
    const old = await fileSafetyReport(t, { userId: user.id, at: hoursAgo(49) });
    const exactlyDue = await fileSafetyReport(t, { userId: null, at: hoursAgo(48), category: "unspecified", source: "keyword_screen" });
    await raiseMinorSignal(t.ctx, user.id);

    const res = await queue(cookies);

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(SafetyQueueResponse.safeParse(res.json).success).toBe(true);
    expect(res.json.reports.map((r: { id: string }) => r.id)).toEqual([old, exactlyDue, recent]);
    expect(res.json.reports[0]).toMatchObject({ hoursOpen: 49, overdue: true, userId: user.id, category: "pressure_or_coercion" });
    expect(res.json.reports[1]).toMatchObject({ hoursOpen: 48, overdue: false, userId: null });
    expect(res.json.reports[2]).toMatchObject({ hoursOpen: 5, overdue: false, source: "form" });
    expect(res.json.flags.map((f: { reason: string }) => f.reason).sort()).toEqual(["minor_signal", "safety_report"]);
  });

  it("carries no case content and logs no read", async () => {
    const { cookies } = await signedInStaff(t);
    await fileSafetyReport(t, { userId: (await makeUser(t.ctx)).id });

    const res = await queue(cookies);

    expect(res.text).not.toContain(CASE_DETAILS);
    expect(res.text).not.toContain(CASE_TRANSCRIPT[1]!.text);
    expect(Object.keys(res.json.reports[0]).sort()).toEqual(["category", "createdAt", "hoursOpen", "id", "overdue", "source", "status", "userId"]);
    expect(await accessLog(t)).toEqual([]);
  });

  it("leaves closed cases out", async () => {
    const { cookies } = await signedInStaff(t);
    const id = await fileSafetyReport(t, { userId: null });
    await closeCase(id, { resolution: "no_action" }, cookies);

    expect((await queue(cookies)).json.reports).toEqual([]);
  });
});

describe("POST /api/admin/safety/[id]/view", () => {
  it.each([
    ["no body", undefined],
    ["no reason", {}],
    ["an empty reason", { reason: "" }],
    ["a blank reason", { reason: "      " }],
    ["a too-short reason", { reason: "ok" }],
    ["a too-long reason", { reason: "x".repeat(501) }],
    ["a reason that isn't text", { reason: ["Reviewing the case"] }],
  ])("refuses %s with 400, writes no access-log row and decrypts nothing", async (_label, body) => {
    const { cookies } = await signedInStaff(t);
    const id = await fileSafetyReport(t, { userId: null });
    const decrypt = vi.spyOn(t.ctx.crypto, "decrypt");
    const decryptJson = vi.spyOn(t.ctx.crypto, "decryptJson");

    const res =
      body === undefined
        ? await callRoute(viewCaseRoute, { method: "POST", path: `/api/admin/safety/${id}/view`, params: { id }, cookies })
        : await viewCase(id, body, cookies);

    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe("bad_request");
    expect(res.text).not.toContain("x".repeat(20));
    expect(res.text).not.toContain(CASE_DETAILS);
    expect(await accessLog(t)).toEqual([]);
    expect(decrypt).not.toHaveBeenCalled();
    expect(decryptJson).not.toHaveBeenCalled();
  });

  it("with a reason, logs the read (trimmed reason, who, what, when) and returns the decrypted details and chat copy", async () => {
    const { staff, cookies } = await signedInStaff(t);
    const user = await makeUser(t.ctx);
    const id = await fileSafetyReport(t, { userId: user.id, at: hoursAgo(3) });

    const res = await viewCase(id, { reason: "  Reviewing within 48 hours  " }, cookies);

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.json.report).toEqual({
      id,
      category: "pressure_or_coercion",
      source: "interviewer_flag",
      status: "open",
      createdAt: hoursAgo(3).toISOString(),
      userId: user.id,
      resolvedAt: null,
      resolution: null,
      details: CASE_DETAILS,
      transcript: CASE_TRANSCRIPT,
      contentDeleted: false,
      contentDeletedAt: null,
    });
    const log = await accessLog(t);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      staffId: staff.id,
      objectType: "safety_report",
      objectId: id,
      reason: "Reviewing within 48 hours",
      createdAt: t.clock.now(),
    });
  });

  it("writes the log row first: if it can't be written, nothing is decrypted or returned", async () => {
    const { cookies } = await signedInStaff(t);
    const id = await fileSafetyReport(t, { userId: null });
    const decrypt = vi.spyOn(t.ctx.crypto, "decrypt");
    const decryptJson = vi.spyOn(t.ctx.crypto, "decryptJson");
    const insert = t.ctx.db.insert.bind(t.ctx.db);
    const insertSpy = vi.spyOn(t.ctx.db, "insert").mockImplementation(((table: Parameters<typeof insert>[0]) => {
      if (table === staffAccessLog) throw new Error("access log unavailable");
      return insert(table);
    }) as typeof t.ctx.db.insert);

    const res = await viewCase(id, { reason: "Reviewing the case" }, cookies);

    expect(insertSpy).toHaveBeenCalledWith(staffAccessLog);
    expect(res.status).toBe(500);
    expect(res.json).toEqual({ error: { code: "internal", message: "Something went wrong. Please try again." } });
    expect(res.text).not.toContain(CASE_DETAILS);
    expect(decrypt).not.toHaveBeenCalled();
    expect(decryptJson).not.toHaveBeenCalled();
  });

  it("answers 404 for unknown and malformed ids, logging nothing", async () => {
    const { cookies } = await signedInStaff(t);

    const unknown = await viewCase(randomUUID(), { reason: "Reviewing the case" }, cookies);
    const malformed = await viewCase("not-a-uuid", { reason: "Reviewing the case" }, cookies);

    expect([unknown.status, malformed.status]).toEqual([404, 404]);
    expect(await accessLog(t)).toEqual([]);
  });

  it("logs every read, one row each", async () => {
    const { cookies } = await signedInStaff(t);
    const id = await fileSafetyReport(t, { userId: null });

    await viewCase(id, { reason: "First look" }, cookies);
    await viewCase(id, { reason: "Second look before closing" }, cookies);

    expect((await accessLog(t)).map((row) => row.reason)).toEqual(["First look", "Second look before closing"]);
  });
});

describe("POST /api/admin/safety/[id]/close", () => {
  it("closes the case and deletes its content at once, keeping the resolution and staff note", async () => {
    const { staff, cookies } = await signedInStaff(t);
    const id = await fileSafetyReport(t, { userId: (await makeUser(t.ctx)).id });

    const res = await closeCase(id, { resolution: "warned", note: "  Warning goes out on the 1st  " }, cookies);

    expect(res.status).toBe(200);
    expect(res.json.report).toEqual({
      id,
      status: "closed",
      resolution: "warned: Warning goes out on the 1st",
      resolvedAt: NOW,
      contentDeletedAt: NOW,
    });
    expect(await storedCase(t, id)).toMatchObject({
      status: "closed",
      resolvedByStaffId: staff.id,
      detailsEnc: null,
      transcriptEnc: null,
      contentDeletedAt: t.clock.now(),
    });
  });

  it("leaves nothing to read afterwards: a view says the content is deleted", async () => {
    const { cookies } = await signedInStaff(t);
    const id = await fileSafetyReport(t, { userId: null });
    await closeCase(id, { resolution: "no_action" }, cookies);

    const view = await viewCase(id, { reason: "Checking the closed case" }, cookies);

    expect(view.status).toBe(200);
    expect(view.json.report).toMatchObject({ status: "closed", resolution: "no_action", details: null, transcript: null, contentDeleted: true });
    expect(view.text).not.toContain(CASE_DETAILS);
    expect(view.text).not.toContain(CASE_TRANSCRIPT[1]!.text);
  });

  it("closes a case only once (409 for a second close, 404 for an unknown case)", async () => {
    const { cookies } = await signedInStaff(t);
    const id = await fileSafetyReport(t, { userId: null });
    await closeCase(id, { resolution: "no_action" }, cookies);

    const again = await closeCase(id, { resolution: "banned" }, cookies);
    const unknown = await closeCase(randomUUID(), { resolution: "no_action" }, cookies);

    expect(again.status).toBe(409);
    expect(unknown.status).toBe(404);
    expect((await storedCase(t, id)).resolution).toBe("no_action");
  });

  it.each([
    ["no resolution", {}],
    ["an unknown resolution", { resolution: "deleted" }],
    ["a note that is too long", { resolution: "other", note: "n".repeat(1001) }],
    ["a note that isn't text", { resolution: "other", note: 7 }],
  ])("refuses %s with 400 and keeps the case open with its content", async (_label, body) => {
    const { cookies } = await signedInStaff(t);
    const id = await fileSafetyReport(t, { userId: null });

    const res = await closeCase(id, body, cookies);

    expect(res.status).toBe(400);
    expect(res.text).not.toContain("n".repeat(20));
    const row = await storedCase(t, id);
    expect(row).toMatchObject({ status: "open", resolution: null, contentDeletedAt: null });
    expect(row.detailsEnc).not.toBeNull();
    expect(row.transcriptEnc).not.toBeNull();
  });
});

describe("POST /api/admin/flags/[id]/resolve", () => {
  async function openFlag(): Promise<{ flagId: string; userId: string }> {
    const user = await makeUser(t.ctx);
    await raiseMinorSignal(t.ctx, user.id);
    const [flag] = await t.ctx.db.select().from(moderationFlags).where(eq(moderationFlags.userId, user.id));
    return { flagId: flag!.id, userId: user.id };
  }

  it("takes the account out of the queue for that rule and records who did it", async () => {
    const { staff, cookies } = await signedInStaff(t);
    const { flagId, userId } = await openFlag();

    const res = await resolveFlag(flagId, cookies);

    expect(res.status).toBe(200);
    expect(res.json.flag).toEqual({ id: flagId, userId, reason: "minor_signal", resolvedAt: NOW });
    const [row] = await t.ctx.db.select().from(moderationFlags).where(eq(moderationFlags.id, flagId));
    expect(row).toMatchObject({ resolvedAt: t.clock.now(), resolvedByStaffId: staff.id });
    expect((await queue(cookies)).json.flags).toEqual([]);
  });

  it("answers 409 for a flag already resolved and 404 for unknown or malformed ids", async () => {
    const { cookies } = await signedInStaff(t);
    const { flagId } = await openFlag();
    await resolveFlag(flagId, cookies);

    expect((await resolveFlag(flagId, cookies)).status).toBe(409);
    expect((await resolveFlag(randomUUID(), cookies)).status).toBe(404);
    expect((await resolveFlag("123", cookies)).status).toBe(404);
  });
});
