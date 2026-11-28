import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { CreateLinkResponse } from "@/lib/contracts";
import type { DateOutcome, TemplateId } from "@/lib/domain";
import { addDays, DAY_MS, HOUR_MS } from "@/server/clock";
import { hashToken, isWellFormedToken, LINK_TOKEN_BYTES } from "@/server/crypto/tokens";
import { createDate, createFeedbackLink, deleteDate, getDate, updateDate } from "@/server/dates/service";
import { requesterEvents, users } from "@/server/db/schema";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeDate, makeRequest } from "../helpers/fixtures";
import { errorOf, everyStoredRow, linkRowsFor, makeRequester, resetTestState, type Requester } from "./support";

const NOW = "2026-11-27T20:00:00.000Z";
const NO_OFFER = { available: false, reason: null, availableOn: null, suggestedTemplateId: null };

describe("making a feedback link", () => {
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

  const link = (owner: Pick<Requester, "id">, dateId: string, templateId: TemplateId = "after_no") =>
    createFeedbackLink(t.ctx, owner, dateId, { templateId });

  const getOffer = async (owner: Requester, dateId: string) => (await getDate(t.ctx, owner, dateId)).linkOffer;

  /** A date whose offer is still closed: asked today, no reply yet. */
  const notYetDate = (owner: Requester) => makeDate(t.ctx, owner.id, { outcome: "waiting", askedOn: "2026-11-27" });

  /** Puts `count` link_created events in the requester's log, `ageMs` ago. */
  async function addLinkEvents(owner: Requester, count: number, ageMs = HOUR_MS) {
    for (let i = 0; i < count; i++) {
      await t.ctx.db.insert(requesterEvents).values({
        id: randomUUID(),
        userId: owner.id,
        kind: "link_created",
        createdAt: new Date(t.clock.now().getTime() - ageMs),
      });
    }
  }

  it("the app refuses a link for a date until its outcome is no, it ended, or 7 days have passed since the ask with no reply", async () => {
    t.clock.set("2026-11-20T20:00:00.000Z"); // Nov 20, 12:00 in Los Angeles
    const la = await makeRequester(t.ctx, { timeZone: "America/Los_Angeles" });
    const logDate = (outcome: DateOutcome | null) =>
      createDate(t.ctx, la, { label: "Sam", dateOfDate: "2026-11-19", metVia: "app", outcome });

    for (const outcome of [null, "yes", "not_asked"] as const) {
      const date = await logDate(outcome);
      const error = await errorOf(link(la, date.id, "link_only"));
      expect({ outcome, error: { code: error.code, details: error.details } }).toEqual({
        outcome,
        error: { code: "not_allowed_yet", details: { availableOn: null } },
      });
    }

    const waiting = await logDate("waiting");
    expect(waiting.askedOn).toBe("2026-11-20");
    // Refused through the end of Nov 26 in Los Angeles, even after Nov 27 has begun in UTC...
    for (const at of ["2026-11-21T20:00:00.000Z", "2026-11-26T20:00:00.000Z", "2026-11-27T07:59:59.999Z"]) {
      t.clock.set(at);
      const error = await errorOf(link(la, waiting.id, "after_silence"));
      expect({ at, code: error.code, details: error.details }).toEqual({
        at,
        code: "not_allowed_yet",
        details: { availableOn: "2026-11-27" },
      });
    }
    // ...and offered from midnight on Nov 27 there.
    t.clock.set("2026-11-27T08:00:00.000Z");
    expect((await getOffer(la, waiting.id)).available).toBe(true);
    expect((await link(la, waiting.id, "after_silence")).date.link?.status).toBe("live");

    // After a no, right away; after an ending (which only follows a yes), right away.
    const no = await logDate("no");
    expect((await link(la, no.id, "after_no")).date.link?.status).toBe("live");
    const yes = await logDate("yes");
    expect((await errorOf(link(la, yes.id, "after_ended"))).code).toBe("not_allowed_yet");
    await updateDate(t.ctx, la, yes.id, { outcome: "ended" });
    expect((await link(la, yes.id, "after_ended")).date.link?.status).toBe("live");
  });

  it("makes a live link for 7 days, logs the event and fixes the context it was made for", async () => {
    const no = await makeDate(t.ctx, user.id, { outcome: "no" });
    const ended = await makeDate(t.ctx, user.id, { outcome: "ended" });
    const silent = await makeDate(t.ctx, user.id, { outcome: "waiting", dateOfDate: "2026-11-19", askedOn: "2026-11-20" });
    const now = t.clock.now();
    const expiresAt = addDays(now, 7);

    const results = [
      await link(user, no.id, "after_no"),
      await link(user, ended.id, "after_ended"),
      await link(user, silent.id, "link_only"),
    ];

    const rows = await linkRowsFor(t.ctx, user.id);
    const rowFor = (dateId: string) => rows.find((r) => r.dateId === dateId)!;
    expect(rowFor(no.id)).toMatchObject({ templateId: "after_no", context: "single_date" });
    expect(rowFor(ended.id)).toMatchObject({ templateId: "after_ended", context: "ended_after_dates" });
    expect(rowFor(silent.id)).toMatchObject({ templateId: "link_only", context: "single_date" });
    for (const row of rows) expect(row).toMatchObject({ status: "live", createdAt: now, expiresAt, closedAt: null, userId: user.id });

    const events = await t.ctx.db.select().from(requesterEvents).where(eq(requesterEvents.userId, user.id));
    expect(events.map((e) => [e.kind, e.createdAt])).toEqual([
      ["link_created", now],
      ["link_created", now],
      ["link_created", now],
    ]);

    for (const result of results) {
      expect(() => CreateLinkResponse.parse(result)).not.toThrow();
      expect(result.link.expiresAt).toBe(expiresAt.toISOString());
      expect(result.date.linkOffer).toEqual(NO_OFFER);
      expect(result.date.link).toMatchObject({ status: "live", createdAt: now.toISOString(), expiresAt: expiresAt.toISOString() });
    }
    expect(results.map((r) => r.date.link?.templateId)).toEqual(["after_no", "after_ended", "link_only"]);
  });

  it("stores the token only as a hash and hands it out once, in the link's URL", async () => {
    const date = await makeDate(t.ctx, user.id, { outcome: "no", label: "Sam from salsa" });
    const result = await link(user, date.id);

    const match = /^http:\/\/localhost:3000\/r\/([A-Za-z0-9_-]+)$/.exec(result.link.url);
    expect(match).not.toBeNull();
    const token = match![1]!;
    expect(isWellFormedToken(token, LINK_TOKEN_BYTES)).toBe(true);
    expect(JSON.stringify(result).split(token)).toHaveLength(2);

    const [row] = await linkRowsFor(t.ctx, user.id);
    expect(row!.tokenHash).toBe(hashToken(token));
    expect((await everyStoredRow(t.ctx)).filter((stored) => stored.includes(token))).toEqual([]);
    const logs = JSON.stringify(t.logger.entries);
    expect(logs).not.toContain(token);
    expect(logs).not.toContain("Sam from salsa");
    expect(t.logger.entries.find((e) => e.event === "feedback_link_created")?.fields).toEqual({
      user_id: user.id,
      date_id: date.id,
      request_id: row!.id,
      template_id: "after_no",
    });
  });

  it("takes the suggested message or link only, and for an ending the after-a-no message too", async () => {
    const cases: { outcome: DateOutcome; allowed: TemplateId[]; refused: TemplateId[] }[] = [
      { outcome: "no", allowed: ["after_no", "link_only"], refused: ["after_silence", "after_ended"] },
      { outcome: "ended", allowed: ["after_ended", "after_no", "link_only"], refused: ["after_silence"] },
      { outcome: "waiting", allowed: ["after_silence", "link_only"], refused: ["after_no", "after_ended"] },
    ];
    for (const { outcome, allowed, refused } of cases) {
      const askedOn = outcome === "waiting" ? "2026-11-20" : null;
      for (const templateId of refused) {
        const date = await makeDate(t.ctx, user.id, { outcome, dateOfDate: "2026-11-19", askedOn });
        const error = await errorOf(link(user, date.id, templateId));
        expect({ outcome, templateId, code: error.code }).toEqual({ outcome, templateId, code: "bad_request" });
      }
      for (const templateId of allowed) {
        const date = await makeDate(t.ctx, user.id, { outcome, dateOfDate: "2026-11-19", askedOn });
        expect((await link(user, date.id, templateId)).date.link?.templateId).toBe(templateId);
      }
    }
    const rows = await linkRowsFor(t.ctx, user.id);
    expect(rows).toHaveLength(7);
  });

  describe("checks its preconditions in order", () => {
    it("1. the account is active: a suspended or banned requester can't make links", async () => {
      for (const status of ["suspended", "banned"] as const) {
        const blocked = await makeRequester(t.ctx, { status, onboarded: false });
        const own = await makeDate(t.ctx, blocked.id, { outcome: "no" });
        const someoneElses = await makeDate(t.ctx, user.id, { outcome: "no" });
        for (const dateId of [own.id, someoneElses.id, "not-a-uuid"]) {
          expect(await errorOf(link(blocked, dateId))).toMatchObject({
            code: "forbidden",
            message: "Your account can't send feedback links right now.",
          });
        }
      }
      expect(await t.ctx.db.select().from(requesterEvents)).toEqual([]);
    });

    it("1. reads the account's status fresh rather than trusting the caller's copy", async () => {
      const date = await makeDate(t.ctx, user.id, { outcome: "no" });
      await t.ctx.db.update(users).set({ status: "suspended" }).where(eq(users.id, user.id));
      expect((await errorOf(link(user, date.id))).code).toBe("forbidden");
      expect((await errorOf(link({ id: randomUUID() }, date.id))).code).toBe("unauthorized");
    });

    it("2. onboarding is finished", async () => {
      const fresh = await makeRequester(t.ctx, { onboarded: false });
      const someoneElses = await makeDate(t.ctx, user.id, { outcome: "no" });
      expect(await errorOf(link(fresh, someoneElses.id))).toMatchObject({
        code: "forbidden",
        details: { reason: "onboarding_required" },
      });
    });

    it("3. the date is the requester's", async () => {
      const other = await makeRequester(t.ctx);
      const theirs = await makeDate(t.ctx, other.id, { outcome: "no" });
      await makeRequest(t.ctx, await makeDate(t.ctx, other.id, { outcome: "no" }));
      for (const dateId of [theirs.id, randomUUID(), "not-a-uuid"]) {
        expect(await errorOf(link(user, dateId))).toMatchObject({ code: "not_found", message: "Date not found." });
      }
      expect(await linkRowsFor(t.ctx, user.id)).toEqual([]);
    });

    it("4. the date has no link yet, whatever that link's status", async () => {
      await addLinkEvents(user, 12);
      for (const status of ["live", "expired", "stopped", "wrong_person"] as const) {
        // Offer closed, template wrong and cap reached too: the existing link is what's reported.
        const date = await notYetDate(user);
        await makeRequest(t.ctx, date, { status });
        expect(await errorOf(link(user, date.id, "after_ended"))).toMatchObject({
          code: "conflict",
          message: "This date already has a feedback link. Links can't be reissued.",
        });
      }
    });

    it("5. the offer is open", async () => {
      await addLinkEvents(user, 12);
      const date = await notYetDate(user);
      expect(await errorOf(link(user, date.id, "after_ended"))).toMatchObject({
        code: "not_allowed_yet",
        details: { availableOn: "2026-12-04" },
      });
    });

    it("6. the template fits the offer", async () => {
      await addLinkEvents(user, 12);
      const date = await makeDate(t.ctx, user.id, { outcome: "no" });
      expect((await errorOf(link(user, date.id, "after_silence"))).code).toBe("bad_request");
    });

    it("7. fewer than 12 links in the last 30 days", async () => {
      await addLinkEvents(user, 12);
      const date = await makeDate(t.ctx, user.id, { outcome: "no" });
      const error = await errorOf(link(user, date.id));
      expect(error.code).toBe("limit_reached");
      expect(error.status).toBe(429);
      expect(await linkRowsFor(t.ctx, user.id)).toEqual([]);
    });
  });

  describe("the 12-links-per-30-days cap", () => {
    it("counts links of deleted dates, and says when a slot frees up", async () => {
      t.clock.set("2026-11-01T03:00:00.000Z");
      const la = await makeRequester(t.ctx, { timeZone: "America/Los_Angeles" });
      const madeFor: string[] = [];
      for (let i = 0; i < 12; i++) {
        const date = await makeDate(t.ctx, la.id, { outcome: "no", dateOfDate: "2026-10-30" });
        await link(la, date.id);
        madeFor.push(date.id);
        t.clock.advance(HOUR_MS);
      }
      for (const dateId of madeFor) await deleteDate(t.ctx, la, dateId);

      t.clock.set("2026-11-20T12:00:00.000Z");
      const next = await makeDate(t.ctx, la.id, { outcome: "no", dateOfDate: "2026-11-19" });
      // The oldest link (Nov 1, 03:00 UTC) leaves the window on Dec 1 at 03:00 UTC: Nov 30, 19:00 in Los Angeles.
      expect(await errorOf(link(la, next.id))).toMatchObject({
        code: "limit_reached",
        details: {
          retryAfterSeconds: (Date.parse("2026-12-01T03:00:00.000Z") - Date.parse("2026-11-20T12:00:00.000Z")) / 1000,
          availableOn: "2026-11-30",
        },
      });
      t.clock.set("2026-12-01T02:59:59.999Z");
      expect((await errorOf(link(la, next.id))).details).toMatchObject({ retryAfterSeconds: 1 });
      t.clock.set("2026-12-01T03:00:00.000Z");
      expect((await link(la, next.id)).date.link?.status).toBe("live");

      // Full again: the next slot frees when the second-oldest link ages out, an hour later.
      const after = await makeDate(t.ctx, la.id, { outcome: "no", dateOfDate: "2026-11-30" });
      expect((await errorOf(link(la, after.id))).details).toEqual({ retryAfterSeconds: 3600, availableOn: "2026-11-30" });
    });

    it("counts only this requester's link_created events from the last 30 days", async () => {
      const other = await makeRequester(t.ctx);
      await addLinkEvents(other, 12);
      await addLinkEvents(user, 5, 30 * DAY_MS);
      await addLinkEvents(user, 5, 45 * DAY_MS);
      for (const kind of ["link_stopped", "fast_answer"] as const) {
        await t.ctx.db.insert(requesterEvents).values({ id: randomUUID(), userId: user.id, kind, createdAt: t.clock.now() });
      }
      await addLinkEvents(user, 10, 30 * DAY_MS - 1);

      const eleventh = await makeDate(t.ctx, user.id, { outcome: "no" });
      await link(user, eleventh.id);
      const twelfth = await makeDate(t.ctx, user.id, { outcome: "no" });
      await link(user, twelfth.id);
      const thirteenth = await makeDate(t.ctx, user.id, { outcome: "no" });
      expect(await errorOf(link(user, thirteenth.id))).toMatchObject({
        code: "limit_reached",
        details: { retryAfterSeconds: 1 },
      });
    });

    it("can't be raced past", async () => {
      await addLinkEvents(user, 11);
      const [a, b] = [await makeDate(t.ctx, user.id, { outcome: "no" }), await makeDate(t.ctx, user.id, { outcome: "no" })];
      const results = await Promise.allSettled([link(user, a.id), link(user, b.id)]);
      expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(rejected.reason).toMatchObject({ code: "limit_reached" });
      expect(await linkRowsFor(t.ctx, user.id)).toHaveLength(1);
      expect(await t.ctx.db.select().from(requesterEvents)).toHaveLength(12);
    });
  });

  it("makes one link when two requests for the same date race", async () => {
    const date = await makeDate(t.ctx, user.id, { outcome: "no" });
    const results = await Promise.allSettled([link(user, date.id), link(user, date.id, "link_only")]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: "conflict" });
    expect(await linkRowsFor(t.ctx, user.id)).toHaveLength(1);
    expect(await t.ctx.db.select().from(requesterEvents)).toHaveLength(1);
  });

  it("never offers or makes a second link for a date, even after the first expired", async () => {
    const date = await makeDate(t.ctx, user.id, { outcome: "no" });
    await link(user, date.id);
    t.clock.advance(8 * DAY_MS);
    expect((await errorOf(link(user, date.id))).code).toBe("conflict");
    expect(await getOffer(user, date.id)).toEqual(NO_OFFER);
  });
});
