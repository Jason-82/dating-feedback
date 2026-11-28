import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { POST as userActionRoute } from "@/app/api/admin/users/[id]/actions/route";
import { GET as userDetailRoute } from "@/app/api/admin/users/[id]/route";
import { getUserForSession } from "@/server/auth";
import { jobs, moderationActions, requests, users } from "@/server/db/schema";
import { USER_DETAIL_ACCESS_REASON } from "@/server/moderation";
import { createTestContext, type TestContext } from "../../helpers/context";
import { makeDate, makeRequest, makeUser } from "../../helpers/fixtures";
import { callRoute, useContextForRoutes } from "../../helpers/http";
import { accessLog, fileSafetyReport, signedInRequester, signedInStaff } from "./support";

const NOW = "2026-11-10T12:00:00.000Z";

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext({ now: NOW });
  useContextForRoutes(t.ctx);
});
beforeEach(async () => {
  await t.reset(NOW);
});
afterAll(async () => {
  await t.close();
});

const detail = (id: string, cookies: Record<string, string>) =>
  callRoute(userDetailRoute, { path: `/api/admin/users/${id}`, params: { id }, cookies });

const act = (id: string, body: unknown, cookies: Record<string, string>) =>
  callRoute(userActionRoute, { path: `/api/admin/users/${id}/actions`, params: { id }, body, cookies });

async function statusOf(userId: string) {
  const [row] = await t.ctx.db.select({ status: users.status }).from(users).where(eq(users.id, userId));
  return row?.status;
}

describe("GET /api/admin/users/[id]", () => {
  it("logs the read, then returns account facts, 30-day counts and open flags", async () => {
    const { staff, cookies } = await signedInStaff(t);
    const user = await makeUser(t.ctx, { email: "requester@example.com" });
    await fileSafetyReport(t, { userId: user.id });

    const res = await detail(user.id, cookies);

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.json.user).toMatchObject({
      id: user.id,
      email: "requester@example.com",
      status: "active",
      onboarded: true,
      recent: { windowDays: 30, safetyReports: 1 },
      actions: [],
      openFlags: [{ reason: "safety_report" }],
    });
    const log = await accessLog(t);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ staffId: staff.id, objectType: "user", objectId: user.id, reason: USER_DETAIL_ACCESS_REASON });
  });

  it("never includes a date label or anything a responder sent", async () => {
    const { cookies } = await signedInStaff(t);
    const user = await makeUser(t.ctx);
    const date = await makeDate(t.ctx, user.id, { label: "Sam from the climbing gym" });
    await makeRequest(t.ctx, date);
    await fileSafetyReport(t, { userId: user.id, details: "He followed me to my car." });

    const res = await detail(user.id, cookies);

    expect(res.status).toBe(200);
    expect(res.text).not.toContain("Sam from the climbing gym");
    expect(res.text).not.toContain("followed me");
  });

  it("answers 404 for unknown and malformed ids, logging nothing", async () => {
    const { cookies } = await signedInStaff(t);

    expect((await detail(randomUUID(), cookies)).status).toBe(404);
    expect((await detail("../../etc", cookies)).status).toBe(404);
    expect(await accessLog(t)).toEqual([]);
  });
});

describe("POST /api/admin/users/[id]/actions", () => {
  it.each([
    ["no body", undefined],
    ["no action", { reason: "Pattern of stops" }],
    ["an unknown action", { action: "delete", reason: "Pattern of stops" }],
    ["no reason", { action: "suspend" }],
    ["a blank reason", { action: "suspend", reason: "    " }],
    ["a too-short reason", { action: "suspend", reason: "no" }],
    ["a too-long reason", { action: "suspend", reason: "r".repeat(501) }],
    ["a list instead of an object", [{ action: "suspend", reason: "Pattern of stops" }]],
  ])("refuses %s with 400 and changes nothing", async (_label, body) => {
    const { cookies } = await signedInStaff(t);
    const user = await makeUser(t.ctx);

    const res =
      body === undefined
        ? await callRoute(userActionRoute, { method: "POST", path: `/api/admin/users/${user.id}/actions`, params: { id: user.id }, cookies })
        : await act(user.id, body, cookies);

    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe("bad_request");
    expect(res.text).not.toContain("r".repeat(20));
    expect(await statusOf(user.id)).toBe("active");
    expect(await t.ctx.db.select().from(moderationActions)).toEqual([]);
    expect(t.email.sent).toEqual([]);
  });

  it("refuses a body that isn't JSON with 400", async () => {
    const { cookies } = await signedInStaff(t);
    const user = await makeUser(t.ctx);

    const res = await callRoute(userActionRoute, {
      path: `/api/admin/users/${user.id}/actions`,
      params: { id: user.id },
      rawBody: "action=ban&reason=because",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      cookies,
    });

    expect(res.status).toBe(400);
    expect(await statusOf(user.id)).toBe("active");
  });

  it("suspend: takes effect at once, closes live links, records the action and sends the notice", async () => {
    const { staff, cookies } = await signedInStaff(t);
    const user = await makeUser(t.ctx, { email: "requester@example.com" });
    const link = await makeRequest(t.ctx, await makeDate(t.ctx, user.id));

    const res = await act(user.id, { action: "suspend", reason: "  Two safety reports this month  " }, cookies);

    expect(res.status).toBe(200);
    expect(res.json.result).toMatchObject({ action: "suspend", status: "suspended", linksWithdrawn: 1, sessionsRevoked: 0, notice: "sent", noticeAt: null });
    expect(await statusOf(user.id)).toBe("suspended");
    const [linkRow] = await t.ctx.db.select().from(requests).where(eq(requests.id, link.id));
    expect(linkRow?.status).toBe("withdrawn");
    const [record] = await t.ctx.db.select().from(moderationActions);
    expect(record).toMatchObject({ userId: user.id, action: "suspend", reason: "Two safety reports this month", staffId: staff.id });
    expect(t.email.sent).toHaveLength(1);
    expect(t.email.sent[0]).toMatchObject({ to: "requester@example.com", tag: "moderation" });
    expect(t.email.sent[0]!.text).not.toContain("Two safety reports");
  });

  it("warn: changes nothing on the account and schedules the email for the next 1st at 15:00 UTC", async () => {
    const { cookies } = await signedInStaff(t);
    const user = await makeUser(t.ctx);

    const res = await act(user.id, { action: "warn", reason: "Stops on several links" }, cookies);

    expect(res.status).toBe(200);
    expect(res.json.result).toMatchObject({ action: "warn", status: "active", notice: "scheduled", noticeAt: "2026-12-01T15:00:00.000Z" });
    expect(await statusOf(user.id)).toBe("active");
    expect(t.email.sent).toEqual([]);
    const queued = await t.ctx.db.select().from(jobs).where(eq(jobs.kind, "send_moderation_notice"));
    expect(queued).toHaveLength(1);
    expect(queued[0]!.runAt.toISOString()).toBe("2026-12-01T15:00:00.000Z");
  });

  it("ban: closes the account and ends every one of its sessions", async () => {
    const { cookies } = await signedInStaff(t);
    const requester = await signedInRequester(t);

    const res = await act(requester.user.id, { action: "ban", reason: "Threats reported twice" }, cookies);

    expect(res.status).toBe(200);
    expect(res.json.result).toMatchObject({ action: "ban", status: "banned", sessionsRevoked: 1 });
    expect(await getUserForSession(t.ctx, requester.token)).toBeNull();
  });

  it("answers 409 with the current status for an action the status doesn't allow", async () => {
    const { cookies } = await signedInStaff(t);
    const user = await makeUser(t.ctx);

    const unsuspendActive = await act(user.id, { action: "unsuspend", reason: "Lifting it" }, cookies);
    await act(user.id, { action: "suspend", reason: "Pattern of stops" }, cookies);
    const suspendAgain = await act(user.id, { action: "suspend", reason: "Pattern of stops" }, cookies);

    expect(unsuspendActive.status).toBe(409);
    expect(unsuspendActive.json.error).toMatchObject({ code: "conflict", status: "active" });
    expect(suspendAgain.status).toBe(409);
    expect(suspendAgain.json.error).toMatchObject({ code: "conflict", status: "suspended" });
    expect(await t.ctx.db.select().from(moderationActions)).toHaveLength(1);
  });

  it("answers 404 for an unknown account", async () => {
    const { cookies } = await signedInStaff(t);

    const res = await act(randomUUID(), { action: "warn", reason: "Pattern of stops" }, cookies);

    expect(res.status).toBe(404);
  });
});
