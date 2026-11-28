import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { DateSummary, type UpdateDateBody } from "@/lib/contracts";
import type { DateOutcome } from "@/lib/domain";
import { addDays, DAY_MS, HOUR_MS } from "@/server/clock";
import { createDate, deleteDate, getDate, listDates, updateDate } from "@/server/dates/service";
import { requesterEvents, requests, responses, safetyReports, themeItems } from "@/server/db/schema";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeAnsweredLink, makeDate, makeRequest, makeResponse } from "../helpers/fixtures";
import {
  DATE_SUMMARY_KEYS,
  dateRow,
  errorOf,
  LINK_KEYS,
  LINK_OFFER_KEYS,
  makeRequester,
  resetTestState,
  type Requester,
} from "./support";

const NOW = "2026-11-27T20:00:00.000Z";
/** 18:00 PST on Nov 27 in Los Angeles, already Nov 28 in UTC. */
const LA_EVENING = "2026-11-28T02:00:00.000Z";
const NO_OFFER = { available: false, reason: null, availableOn: null, suggestedTemplateId: null };
const STARTING_OUTCOMES: (DateOutcome | null)[] = [null, "waiting", "yes", "no", "ended", "not_asked"];

describe("the date log", () => {
  let t: TestContext;
  let user: Requester;

  beforeAll(async () => {
    t = await createTestContext({ now: NOW });
  });
  beforeEach(async () => {
    await resetTestState(t, NOW);
    user = await makeRequester(t.ctx);
  });
  afterAll(async () => {
    await t.close();
  });

  const body = (overrides: Partial<Parameters<typeof createDate>[2]> = {}) => ({
    label: "Sam, Nov 21",
    dateOfDate: "2026-11-21",
    metVia: "app" as const,
    ...overrides,
  });

  describe("logging a date", () => {
    it("stores the label encrypted to its row and returns the summary", async () => {
      const summary = await createDate(t.ctx, user, body({ label: "  Sam, Nov 21  ", outcome: "no" }));
      expect(summary).toEqual({
        id: expect.any(String),
        label: "Sam, Nov 21",
        dateOfDate: "2026-11-21",
        metVia: "app",
        outcome: "no",
        displayOutcome: "no",
        askedOn: null,
        outcomeAt: NOW,
        createdAt: NOW,
        linkOffer: { available: true, reason: "outcome_no", availableOn: null, suggestedTemplateId: "after_no" },
        link: null,
      });
      expect(() => DateSummary.parse(summary)).not.toThrow();

      const row = (await dateRow(t.ctx, summary.id))!;
      expect(row.userId).toBe(user.id);
      expect(row.labelEnc).not.toContain("Sam");
      expect(t.ctx.crypto.decrypt(row.labelEnc, { table: "dates", column: "label", id: summary.id })).toBe("Sam, Nov 21");
      expect(() => t.ctx.crypto.decrypt(row.labelEnc, { table: "dates", column: "label", id: randomUUID() })).toThrow();
    });

    it("takes a label of 1 to 60 characters after trimming", async () => {
      for (const label of ["", "   ", "a".repeat(61)]) {
        expect((await errorOf(createDate(t.ctx, user, body({ label })))).code).toBe("bad_request");
      }
      expect((await createDate(t.ctx, user, body({ label: "a".repeat(60) }))).label).toBe("a".repeat(60));
      expect((await createDate(t.ctx, user, body({ label: ` ${"b".repeat(60)} ` }))).label).toBe("b".repeat(60));
      // Counted in characters (code points), not UTF-16 units.
      expect((await createDate(t.ctx, user, body({ label: "😀".repeat(60) }))).label).toBe("😀".repeat(60));
    });

    it("keeps the date of the date between 365 days ago and today, in the requester's time zone", async () => {
      t.clock.set(LA_EVENING);
      const la = await makeRequester(t.ctx, { timeZone: "America/Los_Angeles" });
      expect((await errorOf(createDate(t.ctx, la, body({ dateOfDate: "2026-11-28" })))).code).toBe("bad_request");
      expect((await createDate(t.ctx, la, body({ dateOfDate: "2026-11-27" }))).dateOfDate).toBe("2026-11-27");
      expect((await createDate(t.ctx, la, body({ dateOfDate: "2025-11-27" }))).dateOfDate).toBe("2025-11-27");
      expect((await errorOf(createDate(t.ctx, la, body({ dateOfDate: "2025-11-26" })))).code).toBe("bad_request");
      // The same instant is already Nov 28 for a requester on UTC.
      expect((await createDate(t.ctx, user, body({ dateOfDate: "2026-11-28" }))).dateOfDate).toBe("2026-11-28");
      expect((await errorOf(createDate(t.ctx, user, body({ dateOfDate: "2026-02-30" })))).code).toBe("bad_request");
    });

    it("needs a known way of meeting", async () => {
      const error = await errorOf(createDate(t.ctx, user, body({ metVia: "bar" as never })));
      expect(error.code).toBe("bad_request");
    });

    it("takes an optional outcome of yes, no, waiting or not_asked, but not ended", async () => {
      expect((await errorOf(createDate(t.ctx, user, body({ outcome: "ended" })))).code).toBe("bad_request");
      for (const outcome of ["yes", "no", "waiting", "not_asked"] as const) {
        const summary = await createDate(t.ctx, user, body({ outcome }));
        expect(summary.outcome).toBe(outcome);
        expect(summary.outcomeAt).toBe(NOW);
      }
      const empty = await createDate(t.ctx, user, body({ outcome: null }));
      expect(empty).toMatchObject({ outcome: null, displayOutcome: null, askedOn: null, outcomeAt: null, linkOffer: NO_OFFER });
      expect((await createDate(t.ctx, user, body())).outcome).toBeNull();
    });

    it("counts a waiting date from the requester's today when the day asked is left out", async () => {
      t.clock.set(LA_EVENING);
      const la = await makeRequester(t.ctx, { timeZone: "America/Los_Angeles" });
      const summary = await createDate(t.ctx, la, body({ outcome: "waiting" }));
      expect(summary.askedOn).toBe("2026-11-27");
      expect(summary.displayOutcome).toBe("waiting");
      expect(summary.linkOffer).toEqual({
        available: false,
        reason: null,
        availableOn: "2026-12-04",
        suggestedTemplateId: "after_silence",
      });
    });

    it("keeps the day asked between the date of the date and today", async () => {
      const before = await errorOf(createDate(t.ctx, user, body({ outcome: "waiting", askedOn: "2026-11-20" })));
      expect(before).toMatchObject({ code: "bad_request", message: "The day you asked can't be before the date." });
      const future = await errorOf(createDate(t.ctx, user, body({ outcome: "waiting", askedOn: "2026-11-28" })));
      expect(future).toMatchObject({ code: "bad_request", message: "The day you asked can't be in the future." });
      expect((await createDate(t.ctx, user, body({ outcome: "waiting", askedOn: "2026-11-21" }))).askedOn).toBe("2026-11-21");
      expect((await createDate(t.ctx, user, body({ outcome: "waiting", askedOn: "2026-11-27" }))).askedOn).toBe("2026-11-27");
    });

    it("lets a suspended requester keep logging and editing their own dates", async () => {
      const suspended = await makeRequester(t.ctx, { status: "suspended" });
      const summary = await createDate(t.ctx, suspended, body({ outcome: "waiting" }));
      expect((await updateDate(t.ctx, suspended, summary.id, { outcome: "no" })).outcome).toBe("no");
    });
  });

  describe("changing an outcome", () => {
    it("lets yes, no, waiting and not_asked follow any outcome", async () => {
      for (const from of STARTING_OUTCOMES) {
        for (const to of ["yes", "no", "waiting", "not_asked"] as const) {
          const date = await makeDate(t.ctx, user.id, {
            outcome: from,
            dateOfDate: "2026-11-20",
            askedOn: from === "waiting" ? "2026-11-21" : null,
          });
          const updated = await updateDate(t.ctx, user, date.id, { outcome: to });
          expect({ from, to: updated.outcome }).toEqual({ from, to });
          expect((await dateRow(t.ctx, date.id))!.outcome).toBe(to);
        }
      }
    });

    it("allows ended only while the outcome is yes, or already ended", async () => {
      for (const from of ["yes", "ended"] as const) {
        const date = await makeDate(t.ctx, user.id, { outcome: from });
        expect((await updateDate(t.ctx, user, date.id, { outcome: "ended" })).outcome).toBe("ended");
      }
      for (const from of STARTING_OUTCOMES.filter((o) => o !== "yes" && o !== "ended")) {
        const date = await makeDate(t.ctx, user.id, { outcome: from });
        const error = await errorOf(updateDate(t.ctx, user, date.id, { outcome: "ended" }));
        expect({ from, code: error.code }).toEqual({ from, code: "conflict" });
        expect((await dateRow(t.ctx, date.id))!.outcome).toBe(from);
      }
    });

    it("can change an outcome but never clear it", async () => {
      const date = await makeDate(t.ctx, user.id, { outcome: "yes" });
      const error = await errorOf(updateDate(t.ctx, user, date.id, { outcome: null } as unknown as UpdateDateBody));
      expect(error.code).toBe("bad_request");
      expect((await dateRow(t.ctx, date.id))!.outcome).toBe("yes");
    });

    it("moves outcome_at only when the outcome or the day asked changes", async () => {
      const date = await makeDate(t.ctx, user.id, { outcome: "no", dateOfDate: "2026-11-20" });
      const loggedAt = t.clock.now();
      t.clock.advance(HOUR_MS);
      expect((await updateDate(t.ctx, user, date.id, { label: "Sam" })).outcomeAt).toBe(loggedAt.toISOString());
      expect((await updateDate(t.ctx, user, date.id, { outcome: "no" })).outcomeAt).toBe(loggedAt.toISOString());
      expect((await updateDate(t.ctx, user, date.id, { outcome: "yes" })).outcomeAt).toBe(t.clock.now().toISOString());
      t.clock.advance(HOUR_MS);
      expect((await updateDate(t.ctx, user, date.id, { askedOn: "2026-11-22" })).outcomeAt).toBe(t.clock.now().toISOString());
      const changedAt = t.clock.now();
      t.clock.advance(HOUR_MS);
      expect((await updateDate(t.ctx, user, date.id, { askedOn: "2026-11-22", metVia: "app" })).outcomeAt).toBe(
        changedAt.toISOString(),
      );
    });

    it("keeps the day asked when the outcome changes", async () => {
      const date = await makeDate(t.ctx, user.id, { outcome: "waiting", dateOfDate: "2026-11-18", askedOn: "2026-11-20" });
      expect((await updateDate(t.ctx, user, date.id, { outcome: "no" })).askedOn).toBe("2026-11-20");
      expect((await updateDate(t.ctx, user, date.id, { outcome: "yes" })).askedOn).toBe("2026-11-20");
      // Back to waiting with the kept day: 7 days have passed, so it shows as no reply at once.
      const back = await updateDate(t.ctx, user, date.id, { outcome: "waiting" });
      expect(back).toMatchObject({ askedOn: "2026-11-20", displayOutcome: "no_reply" });
    });

    it("counts a switch to waiting without a day asked from the requester's today", async () => {
      t.clock.set(LA_EVENING);
      const la = await makeRequester(t.ctx, { timeZone: "America/Los_Angeles" });
      const date = await makeDate(t.ctx, la.id, { outcome: "yes", dateOfDate: "2026-11-20", askedOn: null });
      const updated = await updateDate(t.ctx, la, date.id, { outcome: "waiting" });
      expect(updated).toMatchObject({ askedOn: "2026-11-27", displayOutcome: "waiting" });
      expect(updated.linkOffer.availableOn).toBe("2026-12-04");
    });

    it("moves the 7-day point when the day asked is edited", async () => {
      const date = await makeDate(t.ctx, user.id, { outcome: "waiting", dateOfDate: "2026-11-19", askedOn: "2026-11-20" });
      expect(await getDate(t.ctx, user, date.id)).toMatchObject({
        displayOutcome: "no_reply",
        linkOffer: { available: true, reason: "no_reply" },
      });
      const moved = await updateDate(t.ctx, user, date.id, { askedOn: "2026-11-24" });
      expect(moved).toMatchObject({
        askedOn: "2026-11-24",
        displayOutcome: "waiting",
        linkOffer: { available: false, availableOn: "2026-12-01" },
      });
    });

    it("keeps an edited day asked between the date of the date and today", async () => {
      const date = await makeDate(t.ctx, user.id, { outcome: "waiting", dateOfDate: "2026-11-20", askedOn: "2026-11-22" });
      expect((await errorOf(updateDate(t.ctx, user, date.id, { askedOn: "2026-11-19" }))).code).toBe("bad_request");
      expect((await errorOf(updateDate(t.ctx, user, date.id, { askedOn: "2026-11-28" }))).code).toBe("bad_request");
      // Moving the date of the date past the day asked is refused too, unless the day asked moves with it.
      expect((await errorOf(updateDate(t.ctx, user, date.id, { dateOfDate: "2026-11-23" }))).code).toBe("bad_request");
      const both = await updateDate(t.ctx, user, date.id, { dateOfDate: "2026-11-23", askedOn: "2026-11-23" });
      expect(both).toMatchObject({ dateOfDate: "2026-11-23", askedOn: "2026-11-23" });
      expect((await updateDate(t.ctx, user, date.id, { dateOfDate: "2026-11-21" })).dateOfDate).toBe("2026-11-21");
    });

    it("keeps an edited date of the date between 365 days ago and today", async () => {
      const date = await makeDate(t.ctx, user.id, { outcome: "no", dateOfDate: "2026-11-20" });
      expect((await errorOf(updateDate(t.ctx, user, date.id, { dateOfDate: "2026-11-28" }))).code).toBe("bad_request");
      expect((await errorOf(updateDate(t.ctx, user, date.id, { dateOfDate: "2025-11-26" }))).code).toBe("bad_request");
      expect((await updateDate(t.ctx, user, date.id, { dateOfDate: "2025-11-27" })).dateOfDate).toBe("2025-11-27");
    });

    it("refuses an edit with nothing in it", async () => {
      const date = await makeDate(t.ctx, user.id);
      expect((await errorOf(updateDate(t.ctx, user, date.id, {} as UpdateDateBody))).code).toBe("bad_request");
    });
  });

  describe("once the date has a link", () => {
    it("locks the date of the date and how they met, but not the label or the outcome", async () => {
      for (const status of ["live", "expired", "stopped", "wrong_person"] as const) {
        const date = await makeDate(t.ctx, user.id, { outcome: "no", dateOfDate: "2026-11-20", metVia: "app" });
        await makeRequest(t.ctx, date, { status });
        expect((await errorOf(updateDate(t.ctx, user, date.id, { dateOfDate: "2026-11-21" }))).code).toBe("conflict");
        expect((await errorOf(updateDate(t.ctx, user, date.id, { metVia: "work" }))).code).toBe("conflict");
        // Resending the stored values isn't a change.
        const same = await updateDate(t.ctx, user, date.id, { dateOfDate: "2026-11-20", metVia: "app", label: "Renamed" });
        expect(same).toMatchObject({ dateOfDate: "2026-11-20", metVia: "app", label: "Renamed" });
        expect((await updateDate(t.ctx, user, date.id, { outcome: "yes" })).outcome).toBe("yes");
      }
    });

    it("never touches the link when the outcome changes", async () => {
      const date = await makeDate(t.ctx, user.id, { outcome: "no", dateOfDate: "2026-11-20" });
      const link = await makeRequest(t.ctx, date, { templateId: "after_no" });
      const [before] = await t.ctx.db.select().from(requests).where(eq(requests.id, link.id));
      t.clock.advance(HOUR_MS);
      for (const outcome of ["yes", "ended", "waiting", "not_asked", "no"] as const) {
        await updateDate(t.ctx, user, date.id, { outcome });
      }
      const [after] = await t.ctx.db.select().from(requests).where(eq(requests.id, link.id));
      expect(after).toEqual(before);
      const summary = await getDate(t.ctx, user, date.id);
      expect(summary.link).toMatchObject({ status: "live", templateId: "after_no" });
      expect(summary.linkOffer).toEqual(NO_OFFER);
    });
  });

  describe("reading the log", () => {
    it("lists the newest date of the date first, then the most recently logged", async () => {
      const nov10 = await makeDate(t.ctx, user.id, { dateOfDate: "2026-11-10" });
      t.clock.advance(1000);
      const nov20a = await makeDate(t.ctx, user.id, { dateOfDate: "2026-11-20" });
      t.clock.advance(1000);
      const nov15 = await makeDate(t.ctx, user.id, { dateOfDate: "2026-11-15" });
      t.clock.advance(1000);
      const nov20b = await makeDate(t.ctx, user.id, { dateOfDate: "2026-11-20" });
      const other = await makeRequester(t.ctx);
      await makeDate(t.ctx, other.id, { dateOfDate: "2026-11-25" });

      const listed = await listDates(t.ctx, user);
      expect(listed.map((d) => d.id)).toEqual([nov20b.id, nov20a.id, nov15.id, nov10.id]);
      for (const summary of listed) {
        expect(summary).toMatchObject({ outcome: "no", link: null, linkOffer: { available: true, reason: "outcome_no" } });
        expect(Object.keys(summary).sort()).toEqual([...DATE_SUMMARY_KEYS]);
      }
    });

    it("returns exactly the contract's fields, and nothing about responses", async () => {
      // Two dates with identical links made at the same moment: one was answered, one wasn't.
      const answered = await makeAnsweredLink(t.ctx, user.id, {
        items: [
          { code: "conversation.work_talk", polarity: "negative" },
          { code: "positive.easy_to_talk_to", polarity: "positive" },
        ],
      });
      const unanswered = await makeDate(t.ctx, user.id, { outcome: "no" });
      await makeRequest(t.ctx, unanswered);
      t.clock.advance(3 * DAY_MS);

      const summaries = await listDates(t.ctx, user);
      expect(summaries).toHaveLength(2);
      for (const summary of summaries) {
        expect(Object.keys(summary).sort()).toEqual([...DATE_SUMMARY_KEYS]);
        expect(Object.keys(summary.linkOffer).sort()).toEqual([...LINK_OFFER_KEYS]);
        expect(Object.keys(summary.link!).sort()).toEqual([...LINK_KEYS]);
        expect(() => DateSummary.parse(summary)).not.toThrow();
      }
      const strip = ({ id: _id, ...rest }: DateSummary) => rest;
      const [a, b] = [summaries.find((s) => s.id === answered.date.id)!, summaries.find((s) => s.id === unanswered.id)!];
      expect(strip(a)).toEqual(strip(b));
      const json = JSON.stringify(summaries);
      expect(json).not.toContain(answered.response.id);
      expect(json).not.toContain("work_talk");
    });

    it("shows a live link as expired once its 7 days have passed, whatever is stored", async () => {
      const date = await makeDate(t.ctx, user.id, { outcome: "no" });
      const link = await makeRequest(t.ctx, date);
      t.clock.set(new Date(link.expiresAt.getTime() - 1));
      expect((await getDate(t.ctx, user, date.id)).link?.status).toBe("live");
      t.clock.set(link.expiresAt);
      expect((await getDate(t.ctx, user, date.id)).link).toEqual({
        status: "expired",
        createdAt: link.createdAt.toISOString(),
        expiresAt: link.expiresAt.toISOString(),
        templateId: "after_no",
        context: "single_date",
      });
      const [stored] = await t.ctx.db.select().from(requests).where(eq(requests.id, link.id));
      expect(stored!.status).toBe("live");
    });

    it("shows stopped, wrong-person and expired links as stored", async () => {
      for (const status of ["stopped", "wrong_person", "expired"] as const) {
        const date = await makeDate(t.ctx, user.id, { outcome: "no" });
        await makeRequest(t.ctx, date, { status });
        expect((await getDate(t.ctx, user, date.id)).link?.status).toBe(status);
      }
    });

    it("finds only the requester's own dates", async () => {
      const other = await makeRequester(t.ctx);
      const theirs = await makeDate(t.ctx, other.id, { outcome: "waiting", label: "Theirs" });
      for (const call of [
        getDate(t.ctx, user, theirs.id),
        updateDate(t.ctx, user, theirs.id, { outcome: "no" }),
        deleteDate(t.ctx, user, theirs.id),
        getDate(t.ctx, user, "not-a-uuid"),
        updateDate(t.ctx, user, "not-a-uuid", { label: "x" }),
        deleteDate(t.ctx, user, "not-a-uuid"),
      ]) {
        const error = await errorOf(call);
        expect(error).toMatchObject({ code: "not_found", message: "Date not found." });
      }
      expect(await getDate(t.ctx, other, theirs.id)).toMatchObject({ outcome: "waiting", label: "Theirs" });
      expect(await listDates(t.ctx, user)).toEqual([]);
    });
  });

  describe("deleting a date", () => {
    it("withdraws its live link and keeps the responses and the event log", async () => {
      const { date, request, response } = await makeAnsweredLink(t.ctx, user.id, {
        items: [{ code: "conversation.work_talk", polarity: "negative" }],
      });
      await t.ctx.db.insert(requesterEvents).values({ id: randomUUID(), userId: user.id, kind: "link_created", createdAt: t.clock.now() });
      const safetyReportId = randomUUID();
      await t.ctx.db.insert(safetyReports).values({
        id: safetyReportId,
        requestId: request.id,
        userId: user.id,
        source: "form",
        category: "felt_unsafe",
        createdAt: t.clock.now(),
        contentPurgeAfter: addDays(t.clock.now(), 90),
      });
      const [reportBefore] = await t.ctx.db.select().from(safetyReports);
      t.clock.advance(HOUR_MS);

      await deleteDate(t.ctx, user, date.id);

      expect(await dateRow(t.ctx, date.id)).toBeUndefined();
      const [link] = await t.ctx.db.select().from(requests).where(eq(requests.id, request.id));
      expect(link).toMatchObject({ status: "withdrawn", closedAt: t.clock.now(), dateId: null, tokenHash: request.tokenHash });
      expect((await t.ctx.db.select().from(responses)).map((r) => r.id)).toEqual([response.id]);
      expect(await t.ctx.db.select().from(themeItems)).toHaveLength(1);
      expect(await t.ctx.db.select().from(requesterEvents)).toHaveLength(1);
      expect(await t.ctx.db.select().from(safetyReports)).toEqual([reportBefore]);
      expect((await errorOf(getDate(t.ctx, user, date.id))).code).toBe("not_found");
      expect(await listDates(t.ctx, user)).toEqual([]);
    });

    it("leaves a link that isn't live as it was, only detached", async () => {
      const stopped = await makeDate(t.ctx, user.id, { outcome: "no" });
      const stoppedLink = await makeRequest(t.ctx, stopped, { status: "stopped" });
      await t.ctx.db.update(requests).set({ closedAt: t.clock.now() }).where(eq(requests.id, stoppedLink.id));
      const wrong = await makeDate(t.ctx, user.id, { outcome: "no" });
      const wrongLink = await makeRequest(t.ctx, wrong, { status: "wrong_person" });
      // Past its 7 days, a stored-live link is already expired: the expiry job records that, not deletion.
      const lapsed = await makeDate(t.ctx, user.id, { outcome: "no" });
      const lapsedLink = await makeRequest(t.ctx, lapsed, { createdAt: addDays(t.clock.now(), -8) });
      const closedAt = t.clock.now();
      t.clock.advance(HOUR_MS);

      for (const date of [stopped, wrong, lapsed]) await deleteDate(t.ctx, user, date.id);

      const byId = new Map((await t.ctx.db.select().from(requests)).map((r) => [r.id, r]));
      expect(byId.get(stoppedLink.id)).toMatchObject({ status: "stopped", closedAt, dateId: null });
      expect(byId.get(wrongLink.id)).toMatchObject({ status: "wrong_person", dateId: null });
      expect(byId.get(lapsedLink.id)).toMatchObject({ status: "live", closedAt: null, dateId: null });
    });

    it("withdraws only the deleted date's link", async () => {
      const kept = await makeDate(t.ctx, user.id, { outcome: "no" });
      const keptLink = await makeRequest(t.ctx, kept);
      const gone = await makeDate(t.ctx, user.id, { outcome: "no" });
      await makeRequest(t.ctx, gone);
      await makeResponse(t.ctx, keptLink);

      await deleteDate(t.ctx, user, gone.id);

      const [stillLive] = await t.ctx.db.select().from(requests).where(eq(requests.id, keptLink.id));
      expect(stillLive).toMatchObject({ status: "live", dateId: kept.id, closedAt: null });
      expect((await getDate(t.ctx, user, kept.id)).link?.status).toBe("live");
    });
  });
});
