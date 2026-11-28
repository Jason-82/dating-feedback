import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { CreateDateBody } from "@/lib/contracts";
import { queueNoReplyReminders, sendNoReplyReminder } from "@/server/dates/reminders";
import { createDate, createFeedbackLink, deleteDate, getDate, updateDate } from "@/server/dates/service";
import { dates, jobs, users } from "@/server/db/schema";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeRequest } from "../helpers/fixtures";
import { dateRow, makeRequester, resetTestState, runReminderJobs, type Requester } from "./support";

/** Nov 20, 12:00 in Los Angeles. */
const NOW = "2026-11-20T20:00:00.000Z";
const LABEL = "Sam from salsa";

describe("the no-reply reminder", () => {
  let t: TestContext;
  let la: Requester;

  beforeAll(async () => {
    t = await createTestContext({ now: NOW });
  });
  beforeEach(async () => {
    await resetTestState(t, NOW);
    la = await makeRequester(t.ctx, { timeZone: "America/Los_Angeles" });
  });
  afterAll(async () => {
    await t.close();
  });

  /** Logs "No reply yet" through the service, so outcome_at is the clock's now. Asked today unless given. */
  const logWaiting = (owner: Requester, extra: Partial<CreateDateBody> = {}) =>
    createDate(t.ctx, owner, { label: LABEL, dateOfDate: "2026-11-18", metVia: "dance_or_class", outcome: "waiting", ...extra });

  const skipReasons = () => t.logger.entries.filter((e) => e.event === "no_reply_reminder_skipped").map((e) => e.fields.reason);

  it("the no-reply reminder email goes out once, 7 days after the day the requester asked", async () => {
    const date = await logWaiting(la);
    expect(date.askedOn).toBe("2026-11-20");

    // 23:59:59 on Nov 26 in Los Angeles: Nov 27 has begun in UTC, but not for the requester.
    t.clock.set("2026-11-27T07:59:59.999Z");
    expect(await queueNoReplyReminders(t.ctx)).toBe(0);
    expect(await runReminderJobs(t)).toBe(0);
    expect(t.email.sent).toEqual([]);

    // Midnight on Nov 27 in Los Angeles: the offer opens, and the reminder goes out.
    t.clock.set("2026-11-27T08:00:00.000Z");
    expect((await getDate(t.ctx, la, date.id)).linkOffer).toMatchObject({ available: true, reason: "no_reply" });
    expect(await queueNoReplyReminders(t.ctx)).toBe(1);
    expect(await runReminderJobs(t)).toBe(1);
    expect(t.email.sent).toHaveLength(1);
    const email = t.email.sent[0]!;
    expect(email).toMatchObject({ to: la.email, tag: "no_reply_reminder", subject: "Still no reply?" });
    expect(email.text).toContain("your date on Nov 18");
    expect(email.text).toContain(`http://localhost:3000/dates/${date.id}`);
    expect(email.text).not.toContain("Sam");
    expect(email.subject).not.toContain("Sam");
    expect((await dateRow(t.ctx, date.id))!.reminderSentAt).toEqual(new Date("2026-11-27T08:00:00.000Z"));

    // Once: later daily runs queue nothing, and the job running again sends nothing.
    for (const at of ["2026-11-27T09:00:00.000Z", "2026-11-28T08:00:00.000Z", "2026-12-20T08:00:00.000Z"]) {
      t.clock.set(at);
      expect(await queueNoReplyReminders(t.ctx)).toBe(0);
      await runReminderJobs(t);
    }
    await sendNoReplyReminder(t.ctx, date.id);
    expect(t.email.sent).toHaveLength(1);
    expect(skipReasons()).toEqual(["already_sent"]);

    const logs = JSON.stringify(t.logger.entries);
    expect(logs).not.toContain("Sam");
    expect(logs).not.toContain(la.email);
  });

  it("catches up a missed day", async () => {
    const date = await logWaiting(la);
    t.clock.set("2026-11-29T20:00:00.000Z"); // no run on Nov 27 or 28
    expect(await queueNoReplyReminders(t.ctx)).toBe(1);
    await runReminderJobs(t);
    expect(t.email.sent.map((e) => e.text)).toEqual([expect.stringContaining(`/dates/${date.id}`)]);
  });

  it("queues one job per date for each daily run, however often that run repeats", async () => {
    const date = await logWaiting(la);
    t.clock.set("2026-11-27T15:00:00.000Z"); // the Nov 27 run
    expect(await queueNoReplyReminders(t.ctx)).toBe(1);
    expect(await queueNoReplyReminders(t.ctx)).toBe(0);
    t.clock.set("2026-11-28T14:59:59.999Z"); // still Nov 27's run: the next one starts at 15:00 UTC
    expect(await queueNoReplyReminders(t.ctx)).toBe(0);
    // Keyed by the run, so a job that failed or was skipped holds back only its own run, never the next.
    expect(await t.ctx.db.select({ kind: jobs.kind, payload: jobs.payload, dedupeKey: jobs.dedupeKey }).from(jobs)).toEqual([
      { kind: "send_no_reply_reminder", payload: { dateId: date.id }, dedupeKey: `reminder:${date.id}:2026-11-27` },
    ]);
    expect(await runReminderJobs(t)).toBe(1);
    expect(t.email.sent).toHaveLength(1);
  });

  it("reminds a date logged the evening before its offer opened, but not one logged once it was open", async () => {
    t.clock.set("2026-11-27T07:59:00.000Z"); // Nov 26, 23:59 in Los Angeles
    const evening = await logWaiting(la, { askedOn: "2026-11-20" });
    t.clock.set("2026-11-27T08:00:00.000Z"); // Nov 27, 00:00: the offer for an ask on Nov 20 is open
    const midnight = await logWaiting(la, { askedOn: "2026-11-20" });
    t.clock.set("2026-11-27T20:00:00.000Z");
    const later = await logWaiting(la, { dateOfDate: "2026-11-10", askedOn: "2026-11-12" });

    expect(await queueNoReplyReminders(t.ctx)).toBe(1);
    await runReminderJobs(t);
    expect(t.email.sent.map((e) => e.text)).toEqual([expect.stringContaining(`/dates/${evening.id}`)]);
    for (const seen of [midnight, later]) expect((await dateRow(t.ctx, seen.id))!.reminderSentAt).toBeNull();
  });

  it("moves with an edited day asked, and skips a date whose day asked changed after its offer opened", async () => {
    const moved = await logWaiting(la);
    const backdated = await logWaiting(la);
    t.clock.set("2026-11-23T20:00:00.000Z");
    await updateDate(t.ctx, la, moved.id, { askedOn: "2026-11-22" }); // now opens Nov 29
    t.clock.set("2026-11-27T20:00:00.000Z");
    await updateDate(t.ctx, la, backdated.id, { askedOn: "2026-11-19" }); // opened Nov 26: already open when saved
    expect(await queueNoReplyReminders(t.ctx)).toBe(0);

    t.clock.set("2026-11-29T07:59:59.999Z");
    expect(await queueNoReplyReminders(t.ctx)).toBe(0);
    t.clock.set("2026-11-29T08:00:00.000Z");
    expect(await queueNoReplyReminders(t.ctx)).toBe(1);
    await runReminderJobs(t);
    expect(t.email.sent.map((e) => e.text)).toEqual([expect.stringContaining(`/dates/${moved.id}`)]);
  });

  it("skips a date switched to waiting once its offer would already be open", async () => {
    const date = await logWaiting(la, { outcome: "yes", askedOn: "2026-11-20" });
    t.clock.set("2026-11-28T20:00:00.000Z");
    expect((await updateDate(t.ctx, la, date.id, { outcome: "waiting" })).displayOutcome).toBe("no_reply");
    expect(await queueNoReplyReminders(t.ctx)).toBe(0);
  });

  it("queues nothing for a date with a link, an inactive requester, another outcome or a reminder already sent", async () => {
    const withLink = await logWaiting(la);
    await makeRequest(t.ctx, { id: withLink.id, userId: la.id }, { templateId: "after_silence", status: "expired" });
    for (const status of ["suspended", "banned"] as const) {
      await logWaiting(await makeRequester(t.ctx, { timeZone: "America/Los_Angeles", status }));
    }
    for (const outcome of ["yes", "no", "not_asked"] as const) await logWaiting(la, { outcome, askedOn: "2026-11-20" });
    const reminded = await logWaiting(la);
    await t.ctx.db.update(dates).set({ reminderSentAt: t.clock.now() }).where(eq(dates.id, reminded.id));

    t.clock.set("2026-11-28T20:00:00.000Z");
    expect(await queueNoReplyReminders(t.ctx)).toBe(0);
  });

  it("checks everything again when it sends", async () => {
    const replied = await logWaiting(la);
    const linked = await logWaiting(la);
    const deleted = await logWaiting(la);
    const suspended = await makeRequester(t.ctx, { timeZone: "America/Los_Angeles" });
    const ofSuspended = await logWaiting(suspended);
    t.clock.set("2026-11-27T08:00:00.000Z");
    expect(await queueNoReplyReminders(t.ctx)).toBe(4);

    // Before the jobs run: a reply comes in, a link is made, a date is deleted, an account is suspended.
    await updateDate(t.ctx, la, replied.id, { outcome: "yes" });
    await createFeedbackLink(t.ctx, la, linked.id, { templateId: "after_silence" });
    await deleteDate(t.ctx, la, deleted.id);
    await t.ctx.db.update(users).set({ status: "suspended" }).where(eq(users.id, suspended.id));

    expect(await runReminderJobs(t)).toBe(4);
    expect(t.email.sent).toEqual([]);
    expect(skipReasons().sort()).toEqual(["date_gone", "has_link", "inactive", "not_waiting"]);
    for (const id of [replied.id, linked.id, ofSuspended.id]) expect((await dateRow(t.ctx, id))!.reminderSentAt).toBeNull();
  });

  it("records nothing when the email fails, so the job's retry sends it", async () => {
    const date = await logWaiting(la);
    t.clock.set("2026-11-27T08:00:00.000Z");
    const send = vi.spyOn(t.email, "send").mockRejectedValueOnce(new Error("provider down"));
    try {
      await expect(sendNoReplyReminder(t.ctx, date.id)).rejects.toThrow("provider down");
      expect((await dateRow(t.ctx, date.id))!.reminderSentAt).toBeNull();
      await sendNoReplyReminder(t.ctx, date.id);
    } finally {
      send.mockRestore();
    }
    expect(t.email.sent).toHaveLength(1);
    expect((await dateRow(t.ctx, date.id))!.reminderSentAt).not.toBeNull();
  });

  it("ignores a malformed or unknown date id", async () => {
    await sendNoReplyReminder(t.ctx, "not-a-uuid");
    await sendNoReplyReminder(t.ctx, randomUUID());
    expect(t.email.sent).toEqual([]);
    expect(skipReasons()).toEqual(["bad_date_id", "date_gone"]);
  });

  it("finds due dates in the zones furthest ahead of and behind UTC", async () => {
    const east = await makeRequester(t.ctx, { timeZone: "Pacific/Kiritimati" }); // UTC+14
    const west = await makeRequester(t.ctx, { timeZone: "Etc/GMT+12" }); // UTC-12

    // Kiritimati: asked Nov 21; its offer opens at 00:00 on Nov 28 there, 10:00 UTC on Nov 27.
    t.clock.set("2026-11-27T09:59:00.000Z");
    const eastDate = await logWaiting(east, { dateOfDate: "2026-11-20", askedOn: "2026-11-21" });
    t.clock.set("2026-11-27T09:59:59.999Z");
    expect(await queueNoReplyReminders(t.ctx)).toBe(0);
    t.clock.set("2026-11-27T10:00:00.000Z");
    expect(await queueNoReplyReminders(t.ctx)).toBe(1);

    // UTC-12: asked Nov 20; its offer opens at 00:00 on Nov 27 there, 12:00 UTC.
    t.clock.set("2026-11-27T11:59:00.000Z");
    const westDate = await logWaiting(west, { dateOfDate: "2026-11-19", askedOn: "2026-11-20" });
    t.clock.set("2026-11-27T11:59:59.999Z");
    expect(await queueNoReplyReminders(t.ctx)).toBe(0);
    t.clock.set("2026-11-27T12:00:00.000Z");
    expect(await queueNoReplyReminders(t.ctx)).toBe(1);

    await runReminderJobs(t);
    expect(t.email.sent.map((e) => e.to).sort()).toEqual([east.email, west.email].sort());
    for (const id of [eastDate.id, westDate.id]) expect((await dateRow(t.ctx, id))!.reminderSentAt).not.toBeNull();
  });
});
