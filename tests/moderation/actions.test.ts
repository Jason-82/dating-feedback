import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { addDays } from "@/server/clock";
import type { AppContext } from "@/server/context";
import { authSessions, jobs, moderationActions, moderationFlags, reports, requests, themeItems, users } from "@/server/db/schema";
import { moderationNoticeEmail } from "@/server/email/templates";
import { enqueueJob } from "@/server/jobs/queue";
import { runDueJobs } from "@/server/jobs/runner";
import {
  applyModerationAction,
  getUserDetail,
  raiseModerationFlag,
  resolveFlag,
  sendModerationNotice,
  USER_DETAIL_ACCESS_REASON,
  warningNoticeAt,
} from "@/server/moderation";
import type { ModerationAction, UserStatus } from "@/lib/domain";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeAnsweredLink, makeDate, makeRequest, makeStaff, makeUser } from "../helpers/fixtures";
import { accessLogRows, addEvents, appErrorOf, fileReport, makeAuthSession, resetModerationTest } from "./support";

const NOW = "2026-11-10T12:00:00.000Z";
const DATE_LABEL = "Jordan from the climbing gym";
const REASON = "Repeated stops after review";

describe("moderation actions", () => {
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

  /** A requester with a live link, a live-but-past-expiry link, a stopped link and two sessions; plus a bystander. */
  async function requesterWithLinks(status: UserStatus = "active") {
    const staff = await makeStaff(t.ctx);
    const user = await makeUser(t.ctx, { email: "sam.requester@example.com", status });
    const now = t.clock.now();
    const live = await makeRequest(t.ctx, await makeDate(t.ctx, user.id, { label: DATE_LABEL }), { createdAt: addDays(now, -1) });
    const pastExpiry = await makeRequest(t.ctx, await makeDate(t.ctx, user.id), { createdAt: addDays(now, -8) });
    const stopped = await makeRequest(t.ctx, await makeDate(t.ctx, user.id), { createdAt: addDays(now, -2), status: "stopped" });
    await makeAuthSession(t.ctx, { userId: user.id });
    await makeAuthSession(t.ctx, { userId: user.id });

    const bystander = await makeUser(t.ctx);
    const bystanderLink = await makeRequest(t.ctx, await makeDate(t.ctx, bystander.id), { createdAt: addDays(now, -1) });
    await makeAuthSession(t.ctx, { userId: bystander.id });
    await makeAuthSession(t.ctx, { staffId: staff.id });
    return { staff, user, live, pastExpiry, stopped, bystander, bystanderLink };
  }

  async function statusOf(userId: string): Promise<string | undefined> {
    const [row] = await t.ctx.db.select({ status: users.status }).from(users).where(eq(users.id, userId));
    return row?.status;
  }

  async function linkState(requestId: string) {
    const [row] = await t.ctx.db.select({ status: requests.status, closedAt: requests.closedAt }).from(requests).where(eq(requests.id, requestId));
    return row;
  }

  async function sessionCount(where: { userId?: string; staffId?: string }): Promise<number> {
    const rows = await t.ctx.db.select().from(authSessions);
    return rows.filter((r) => (where.userId ? r.userId === where.userId : r.staffId === where.staffId)).length;
  }

  function noticeFor(to: string, action: ModerationAction) {
    const { to: _to, ...message } = moderationNoticeEmail({ to, action, appName: t.ctx.config.appName });
    return { to, ...message };
  }

  it("suspend: suspends at once, closes live links, keeps sessions, and sends the notice now", async () => {
    const s = await requesterWithLinks();

    const result = await applyModerationAction(t.ctx, s.staff, s.user.id, { action: "suspend", reason: REASON });

    expect(result).toMatchObject({ action: "suspend", status: "suspended", linksWithdrawn: 1, sessionsRevoked: 0, notice: "sent", noticeAt: null });
    expect(await statusOf(s.user.id)).toBe("suspended");
    expect(await linkState(s.live.id)).toEqual({ status: "withdrawn", closedAt: t.clock.now() });
    expect(await linkState(s.pastExpiry.id)).toEqual({ status: "live", closedAt: null });
    expect(await linkState(s.stopped.id)).toEqual({ status: "stopped", closedAt: null });
    expect(await sessionCount({ userId: s.user.id })).toBe(2);
    expect(await linkState(s.bystanderLink.id)).toEqual({ status: "live", closedAt: null });
    expect(t.email.sent).toHaveLength(1);
    expect(t.email.sent[0]).toMatchObject(noticeFor(s.user.email, "suspend"));

    const actions = await t.ctx.db.select().from(moderationActions);
    expect(actions).toEqual([
      { id: result.actionId, userId: s.user.id, action: "suspend", reason: REASON, staffId: s.staff.id, createdAt: t.clock.now() },
    ]);
  });

  it("ban: closes the account, its live links and every one of its sessions, and sends the notice now", async () => {
    const s = await requesterWithLinks();

    const result = await applyModerationAction(t.ctx, s.staff, s.user.id, { action: "ban", reason: REASON });

    expect(result).toMatchObject({ status: "banned", linksWithdrawn: 1, sessionsRevoked: 2, notice: "sent" });
    expect(await statusOf(s.user.id)).toBe("banned");
    expect(await linkState(s.live.id)).toEqual({ status: "withdrawn", closedAt: t.clock.now() });
    expect(await sessionCount({ userId: s.user.id })).toBe(0);
    expect(await sessionCount({ userId: s.bystander.id })).toBe(1);
    expect(await sessionCount({ staffId: s.staff.id })).toBe(1);
    expect(t.email.sent.map((m) => m.text)).toEqual([noticeFor(s.user.email, "ban").text]);
    expect((await t.ctx.db.select().from(moderationActions)).map((a) => a.action)).toEqual(["ban"]);
  });

  it("ban works on a suspended account and ends its sessions", async () => {
    const s = await requesterWithLinks("suspended");

    const result = await applyModerationAction(t.ctx, s.staff, s.user.id, { action: "ban", reason: REASON });

    expect(result).toMatchObject({ status: "banned", sessionsRevoked: 2 });
    expect(await statusOf(s.user.id)).toBe("banned");
  });

  it("unsuspend: reactivates the account, sends the notice, and leaves links closed by the suspension closed", async () => {
    const s = await requesterWithLinks();
    await applyModerationAction(t.ctx, s.staff, s.user.id, { action: "suspend", reason: REASON });
    t.email.clear();

    const result = await applyModerationAction(t.ctx, s.staff, s.user.id, { action: "unsuspend", reason: "Appeal accepted" });

    expect(result).toMatchObject({ status: "active", linksWithdrawn: 0, sessionsRevoked: 0, notice: "sent" });
    expect(await statusOf(s.user.id)).toBe("active");
    expect((await linkState(s.live.id))!.status).toBe("withdrawn");
    expect(t.email.sent.map((m) => m.text)).toEqual([noticeFor(s.user.email, "unsuspend").text]);
    expect((await t.ctx.db.select().from(moderationActions)).map((a) => a.action).sort()).toEqual(["suspend", "unsuspend"]);
  });

  it("warn: changes nothing on the account, sends nothing now, and schedules the notice for the next 1st", async () => {
    const s = await requesterWithLinks();

    const result = await applyModerationAction(t.ctx, s.staff, s.user.id, { action: "warn", reason: REASON });

    const firstOfDecember = new Date("2026-12-01T15:00:00.000Z");
    expect(result).toMatchObject({ status: "active", linksWithdrawn: 0, sessionsRevoked: 0, notice: "scheduled", noticeAt: firstOfDecember.toISOString() });
    expect(await statusOf(s.user.id)).toBe("active");
    expect(await linkState(s.live.id)).toEqual({ status: "live", closedAt: null });
    expect(await sessionCount({ userId: s.user.id })).toBe(2);
    expect(t.email.sent).toEqual([]);

    const queued = await t.ctx.db.select().from(jobs);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ kind: "send_moderation_notice", runAt: firstOfDecember, status: "queued", payload: { userId: s.user.id, action: "warn" } });
    expect(Object.keys(queued[0]!.payload as object).sort()).toEqual(["action", "userId"]);
    expect((await t.ctx.db.select().from(moderationActions)).map((a) => a.action)).toEqual(["warn"]);
  });

  it("warning twice in a month records both actions but schedules one notice", async () => {
    const s = await requesterWithLinks();
    await applyModerationAction(t.ctx, s.staff, s.user.id, { action: "warn", reason: REASON });
    t.clock.advanceDays(3);

    const second = await applyModerationAction(t.ctx, s.staff, s.user.id, { action: "warn", reason: "Second warning" });

    expect(second.notice).toBe("scheduled");
    expect(await t.ctx.db.select().from(jobs)).toHaveLength(1);
    expect(await t.ctx.db.select().from(moderationActions)).toHaveLength(2);
  });

  it("sends the scheduled warning when its job runs, naming no date or link", async () => {
    const s = await requesterWithLinks();
    await applyModerationAction(t.ctx, s.staff, s.user.id, { action: "warn", reason: REASON });
    const [job] = await t.ctx.db.select().from(jobs);
    t.clock.set(job!.runAt);

    expect(await sendModerationNotice(t.ctx, job!.payload)).toBe("sent");

    expect(t.email.sent).toHaveLength(1);
    expect(t.email.sent[0]).toMatchObject(noticeFor(s.user.email, "warn"));
    const text = `${t.email.sent[0]!.subject}\n${t.email.sent[0]!.text}`;
    expect(text).not.toContain(DATE_LABEL);
    expect(text).not.toContain("Jordan");
    expect(text).not.toContain("/r/");
  });

  it.each<[UserStatus, ModerationAction, string]>([
    ["banned", "ban", "This account is already banned."],
    ["banned", "suspend", "This account is banned."],
    ["banned", "unsuspend", "This account is banned."],
    ["banned", "warn", "This account is banned."],
    ["suspended", "suspend", "This account is already suspended."],
    ["active", "unsuspend", "This account isn't suspended."],
  ])("refuses to %s→%s (conflict), changing and sending nothing", async (status, action, message) => {
    const s = await requesterWithLinks(status);

    const error = await appErrorOf(applyModerationAction(t.ctx, s.staff, s.user.id, { action, reason: REASON }));

    expect(error).toMatchObject({ code: "conflict", message, details: { status } });
    expect(await statusOf(s.user.id)).toBe(status);
    expect(await linkState(s.live.id)).toEqual({ status: "live", closedAt: null });
    expect(await sessionCount({ userId: s.user.id })).toBe(2);
    expect(await t.ctx.db.select().from(moderationActions)).toEqual([]);
    expect(await t.ctx.db.select().from(jobs)).toEqual([]);
    expect(t.email.sent).toEqual([]);
  });

  it("keeps the action when the notice can't be sent, and logs the failure by class name only", async () => {
    const s = await requesterWithLinks();
    const failingEmail: AppContext = {
      ...t.ctx,
      email: {
        send: async () => {
          throw new TypeError(`provider rejected ${s.user.email}`);
        },
      },
    };

    const result = await applyModerationAction(failingEmail, s.staff, s.user.id, { action: "suspend", reason: REASON });

    expect(result).toMatchObject({ status: "suspended", linksWithdrawn: 1, notice: "failed" });
    expect(await statusOf(s.user.id)).toBe("suspended");
    expect(await t.ctx.db.select().from(moderationActions)).toHaveLength(1);
    const failure = t.logger.entries.find((e) => e.event === "moderation_notice_failed");
    expect(failure?.fields).toMatchObject({ user_id: s.user.id, action: "suspend", error_name: "TypeError" });
    const logged = JSON.stringify(t.logger.entries);
    expect(logged).not.toContain(s.user.email);
    expect(logged).not.toContain(REASON);
    expect(logged).not.toContain("provider rejected");
  });

  it("validates the action, the reason and the user id", async () => {
    const s = await requesterWithLinks();

    expect((await appErrorOf(applyModerationAction(t.ctx, s.staff, s.user.id, { action: "delete", reason: REASON } as never))).message).toBe(
      "Invalid request: action.",
    );
    expect((await appErrorOf(applyModerationAction(t.ctx, s.staff, s.user.id, { action: "ban", reason: " no " }))).message).toBe(
      "Invalid request: reason.",
    );
    expect((await appErrorOf(applyModerationAction(t.ctx, s.staff, "../users", { action: "ban", reason: REASON }))).code).toBe("not_found");
    expect((await appErrorOf(applyModerationAction(t.ctx, s.staff, randomUUID(), { action: "ban", reason: REASON }))).code).toBe("not_found");
    expect(await statusOf(s.user.id)).toBe("active");
    expect(await t.ctx.db.select().from(moderationActions)).toEqual([]);
  });

  it("refuses a disabled staff account", async () => {
    const s = await requesterWithLinks();

    const error = await appErrorOf(applyModerationAction(t.ctx, { ...s.staff, disabledAt: t.clock.now() }, s.user.id, { action: "ban", reason: REASON }));

    expect(error.code).toBe("forbidden");
    expect(await statusOf(s.user.id)).toBe("active");
  });
});

describe("when a warning goes out", () => {
  it.each([
    ["2026-11-10T12:00:00.000Z", "2026-12-01T15:00:00.000Z"],
    ["2026-12-01T09:00:00.000Z", "2026-12-01T15:00:00.000Z"],
    ["2026-12-01T15:00:00.000Z", "2027-01-01T15:00:00.000Z"],
    ["2026-12-31T23:59:59.000Z", "2027-01-01T15:00:00.000Z"],
  ])("decided at %s, it goes out at %s", (now, expected) => {
    expect(warningNoticeAt(new Date(now)).toISOString()).toBe(expected);
  });
});

describe("the send_moderation_notice job", () => {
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

  it("sends nothing to an account deleted since", async () => {
    expect(await sendModerationNotice(t.ctx, { userId: randomUUID(), action: "warn" })).toBe("skipped");
    expect(t.email.sent).toEqual([]);
  });

  it("skips a notice the account's status no longer matches", async () => {
    const banned = await makeUser(t.ctx, { status: "banned" });
    const active = await makeUser(t.ctx);

    expect(await sendModerationNotice(t.ctx, { userId: banned.id, action: "warn" })).toBe("skipped");
    expect(await sendModerationNotice(t.ctx, { userId: active.id, action: "suspend" })).toBe("skipped");
    expect(t.email.sent).toEqual([]);
    expect(await sendModerationNotice(t.ctx, { userId: active.id, action: "warn" })).toBe("sent");
  });

  it("uses the address the account has when the job runs", async () => {
    const user = await makeUser(t.ctx, { email: "old@example.com" });
    await t.ctx.db.update(users).set({ email: "new@example.com" }).where(eq(users.id, user.id));

    await sendModerationNotice(t.ctx, { userId: user.id, action: "warn" });

    expect(t.email.sent.map((m) => m.to)).toEqual(["new@example.com"]);
  });

  it("refuses a malformed payload", async () => {
    expect((await appErrorOf(sendModerationNotice(t.ctx, { userId: "x", action: "warn" }))).code).toBe("bad_request");
    expect((await appErrorOf(sendModerationNotice(t.ctx, { userId: randomUUID(), action: "erase" }))).code).toBe("bad_request");
  });

  it("lets a send failure throw, so the queue retries", async () => {
    const user = await makeUser(t.ctx);
    const failing = { ...t.ctx, email: { send: async () => Promise.reject(new Error("timeout")) } };

    await expect(sendModerationNotice(failing, { userId: user.id, action: "warn" })).rejects.toThrow("timeout");
  });

  describe("run by the job runner on the 1st", () => {
    const FIRST_OF_DECEMBER = "2026-12-01T15:00:00.000Z";

    /** Warns the account now (the notice is queued for Dec 1, 15:00 UTC); returns the staff member who did. */
    async function warn(userId: string) {
      const staff = await makeStaff(t.ctx);
      expect(await applyModerationAction(t.ctx, staff, userId, { action: "warn", reason: REASON })).toMatchObject({
        notice: "scheduled",
        noticeAt: FIRST_OF_DECEMBER,
      });
      return staff;
    }

    async function noticeJob() {
      const [job] = await t.ctx.db.select().from(jobs).where(eq(jobs.kind, "send_moderation_notice"));
      return job;
    }

    it("sends the warning to an account still active, and not before its time", async () => {
      const user = await makeUser(t.ctx);
      await warn(user.id);

      t.clock.set("2026-12-01T14:59:59.000Z");
      expect(await runDueJobs(t.ctx)).toMatchObject({ claimed: 0 });
      t.clock.set(FIRST_OF_DECEMBER);
      expect(await runDueJobs(t.ctx)).toMatchObject({ claimed: 1, done: 1, failed: 0 });

      expect(t.email.sent).toEqual([expect.objectContaining({ to: user.email, tag: "moderation", text: moderationNoticeEmail({ to: user.email, action: "warn", appName: t.ctx.config.appName }).text })]);
    });

    it("still sends it to an account suspended since: the warning still applies", async () => {
      const user = await makeUser(t.ctx);
      const staff = await warn(user.id);
      await applyModerationAction(t.ctx, staff, user.id, { action: "suspend", reason: REASON });
      t.email.clear();

      t.clock.set(FIRST_OF_DECEMBER);
      await runDueJobs(t.ctx);

      expect(t.email.sent.map((m) => m.text)).toEqual([moderationNoticeEmail({ to: user.email, action: "warn", appName: t.ctx.config.appName }).text]);
    });

    it("skips the warning for an account banned since; the job counts as done", async () => {
      const user = await makeUser(t.ctx);
      const staff = await warn(user.id);
      t.clock.set("2026-11-15T12:00:00.000Z");
      expect(await applyModerationAction(t.ctx, staff, user.id, { action: "ban", reason: REASON })).toMatchObject({ notice: "sent" });
      const banNotice = moderationNoticeEmail({ to: user.email, action: "ban", appName: t.ctx.config.appName }).text;
      expect(t.email.sent.map((m) => m.text)).toEqual([banNotice]);

      t.clock.set(FIRST_OF_DECEMBER);
      expect(await runDueJobs(t.ctx)).toMatchObject({ claimed: 1, done: 1, failed: 0 });

      expect(t.email.sent.map((m) => m.text)).toEqual([banNotice]);
      expect(await noticeJob()).toMatchObject({ status: "done" });
      expect(t.logger.entries).toContainEqual(
        expect.objectContaining({ event: "moderation_notice_skipped", fields: { user_id: user.id, action: "warn", missing: false } }),
      );
    });

    it("sends nothing for an account deleted since", async () => {
      const user = await makeUser(t.ctx);
      await warn(user.id);
      // Deleted while the job was already claimed, say: the job outlives the account's row.
      await t.ctx.db.delete(users).where(eq(users.id, user.id));

      t.clock.set(FIRST_OF_DECEMBER);
      expect(await runDueJobs(t.ctx)).toMatchObject({ claimed: 1, done: 1, failed: 0 });

      expect(t.email.sent).toEqual([]);
      expect(await noticeJob()).toMatchObject({ status: "done" });
    });

    it("fails a malformed notice at once, without retrying or sending", async () => {
      await enqueueJob(t.ctx, { kind: "send_moderation_notice", payload: { userId: "not-a-uuid", action: "warn" } });

      expect(await runDueJobs(t.ctx)).toMatchObject({ claimed: 1, failed: 1, retried: 0 });

      expect(await noticeJob()).toMatchObject({ status: "failed", lastError: "InvalidJobPayloadError" });
      expect(t.email.sent).toEqual([]);
    });
  });
});

describe("user detail", () => {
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

  it("logs the view, then returns account facts, 30-day counts, recent actions and open flags", async () => {
    const staff = await makeStaff(t.ctx);
    const createdAt = addDays(t.clock.now(), -60);
    const user = await makeUser(t.ctx, { email: "sam.requester@example.com", createdAt });
    const now = t.clock.now();
    await addEvents(t.ctx, user.id, "link_created", [addDays(now, -2), addDays(now, -29), addDays(now, -31)]);
    await addEvents(t.ctx, user.id, "link_stopped", [addDays(now, -1), addDays(now, -40)]);
    await addEvents(t.ctx, user.id, "fast_answer", [addDays(now, -3)]);
    const wrong = await makeRequest(t.ctx, await makeDate(t.ctx, user.id), { status: "wrong_person" });
    await t.ctx.db.update(requests).set({ closedAt: addDays(now, -5) }).where(eq(requests.id, wrong.id));
    const oldWrong = await makeRequest(t.ctx, await makeDate(t.ctx, user.id), { status: "wrong_person" });
    await t.ctx.db.update(requests).set({ closedAt: addDays(now, -45) }).where(eq(requests.id, oldWrong.id));
    await fileReport(t, { userId: user.id, at: addDays(now, -45) });
    await fileReport(t, { userId: user.id, at: addDays(now, -3) });
    await raiseModerationFlag(t.ctx, user.id, "stops");
    const [stopsFlag] = await t.ctx.db.select().from(moderationFlags).where(eq(moderationFlags.reason, "stops"));
    await resolveFlag(t.ctx, staff, stopsFlag!.id);
    const warned = await applyModerationAction(t.ctx, staff, user.id, { action: "warn", reason: "First warning" });
    t.clock.advance(60_000);
    const suspended = await applyModerationAction(t.ctx, staff, user.id, { action: "suspend", reason: REASON });
    t.clock.advance(60_000);

    const detail = await getUserDetail(t.ctx, staff, user.id);

    expect(detail).toEqual({
      id: user.id,
      email: "sam.requester@example.com",
      status: "suspended",
      createdAt: createdAt.toISOString(),
      onboarded: true,
      recent: { windowDays: 30, linksCreated: 2, stops: 1, wrongPerson: 1, fastAnswers: 1, safetyReports: 1 },
      actions: [
        { id: suspended.actionId, action: "suspend", reason: REASON, staffId: staff.id, createdAt: new Date(now.getTime() + 60_000).toISOString() },
        { id: warned.actionId, action: "warn", reason: "First warning", staffId: staff.id, createdAt: now.toISOString() },
      ],
      openFlags: [{ id: expect.any(String), reason: "safety_report", createdAt: addDays(now, -45).toISOString() }],
    });
    const log = await accessLogRows(t.ctx);
    expect(log.map((row) => [row.staffId, row.objectType, row.objectId, row.reason])).toEqual([[staff.id, "user", user.id, USER_DETAIL_ACCESS_REASON]]);
  });

  it("never includes date labels, responder content or report contents", async () => {
    const staff = await makeStaff(t.ctx);
    const user = await makeUser(t.ctx);
    await makeDate(t.ctx, user.id, { label: DATE_LABEL });
    const answered = await makeAnsweredLink(t.ctx, user.id, {
      items: [{ code: "other.talked_about_an_ex", polarity: "negative", source: "interview" }],
    });
    const [item] = await t.ctx.db.select().from(themeItems).where(eq(themeItems.responseId, answered.response.id));
    await t.ctx.db
      .update(themeItems)
      .set({ paraphraseEnc: t.ctx.crypto.encrypt("Spent the dinner describing a former partner", { table: "theme_items", column: "paraphrase", id: item!.id }) })
      .where(eq(themeItems.id, item!.id));
    await t.ctx.db.insert(reports).values({
      id: randomUUID(),
      userId: user.id,
      period: "2026-11",
      nResponses: 3,
      content: { line: "Talked about work a lot (3 of 3)" },
      releasedAt: t.clock.now(),
    });
    await fileReport(t, { userId: user.id, details: "He grabbed my arm when I tried to leave." });

    const text = JSON.stringify(await getUserDetail(t.ctx, staff, user.id));

    for (const secret of [DATE_LABEL, "Jordan", "Sam, Nov 1", "former partner", "talked_about_an_ex", "Talked about work", "grabbed"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("answers not found for unknown and malformed ids, and logs nothing", async () => {
    const staff = await makeStaff(t.ctx);

    expect((await appErrorOf(getUserDetail(t.ctx, staff, randomUUID()))).code).toBe("not_found");
    expect((await appErrorOf(getUserDetail(t.ctx, staff, "' or 1=1"))).code).toBe("not_found");
    expect(await accessLogRows(t.ctx)).toEqual([]);
  });
});
