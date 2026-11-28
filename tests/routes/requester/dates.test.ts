import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { DateListResponse, DateResponse } from "@/lib/contracts";
import { GET as listDatesRoute, POST as createDateRoute } from "@/app/api/dates/route";
import { DELETE as deleteDateRoute, GET as getDateRoute, PATCH as patchDateRoute } from "@/app/api/dates/[id]/route";
import { dates, requesterEvents, requests, responses } from "@/server/db/schema";
import { createTestContext, type TestContext } from "../../helpers/context";
import { makeDate, makeRequest, makeResponse } from "../../helpers/fixtures";
import { callRoute, useContextForRoutes } from "../../helpers/http";
import { CROSS_SITE, CROSS_SITE_ERROR, SIGN_IN_ERROR, signedInRequester } from "./support";

const NOW = "2026-11-28T15:00:00.000Z";
const TODAY = "2026-11-28";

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

const validDate = { label: "Sam, Nov 21", dateOfDate: "2026-11-21", metVia: "app" };

function create(body: unknown, cookies?: Record<string, string>, origin?: string | null) {
  return callRoute(createDateRoute, { method: "POST", path: "/api/dates", body, cookies, origin });
}
function list(cookies?: Record<string, string>) {
  return callRoute(listDatesRoute, { path: "/api/dates", cookies });
}
function getOne(id: string, cookies?: Record<string, string>) {
  return callRoute(getDateRoute, { path: `/api/dates/${id}`, params: { id }, cookies });
}
function patch(id: string, body: unknown, cookies?: Record<string, string>, origin?: string | null) {
  return callRoute(patchDateRoute, { method: "PATCH", path: `/api/dates/${id}`, params: { id }, body, cookies, origin });
}
function remove(id: string, cookies?: Record<string, string>, origin?: string | null) {
  return callRoute(deleteDateRoute, { method: "DELETE", path: `/api/dates/${id}`, params: { id }, cookies, origin });
}

describe("requester date routes: sessions", () => {
  it("refuse every method without a session, or with an unknown one", async () => {
    const { user } = await signedInRequester(t.ctx);
    const date = await makeDate(t.ctx, user.id);
    for (const cookies of [undefined, { sid: "not-a-real-session-token-at-all-000000000000" }]) {
      const results = [
        await list(cookies),
        await create(validDate, cookies),
        await getOne(date.id, cookies),
        await patch(date.id, { label: "Changed" }, cookies),
        await remove(date.id, cookies),
      ];
      for (const res of results) {
        expect(res.status).toBe(401);
        expect(res.json).toEqual(SIGN_IN_ERROR);
      }
    }
    expect(await t.ctx.db.select().from(dates)).toHaveLength(1);
  });

  it("send a requester who hasn't finished onboarding back to it", async () => {
    const { cookies } = await signedInRequester(t.ctx, { onboarded: false });
    const res = await create(validDate, cookies);
    expect(res.status).toBe(403);
    expect(res.json.error).toMatchObject({ code: "forbidden", reason: "onboarding_required" });
    expect((await list(cookies)).status).toBe(403);
  });
});

describe("POST /api/dates", () => {
  it("logs a date and returns it with 201; the log lists it", async () => {
    const { user, cookies } = await signedInRequester(t.ctx);
    const res = await create({ ...validDate, outcome: "no" }, cookies);
    expect(res.status).toBe(201);
    const { date } = DateResponse.parse(res.json);
    expect(date).toMatchObject({
      label: "Sam, Nov 21",
      dateOfDate: "2026-11-21",
      metVia: "app",
      outcome: "no",
      displayOutcome: "no",
      link: null,
      linkOffer: { available: true, reason: "outcome_no", suggestedTemplateId: "after_no" },
    });

    const [row] = await t.ctx.db.select().from(dates).where(eq(dates.id, date.id));
    expect(row!.userId).toBe(user.id);
    expect(row!.labelEnc).not.toContain("Sam");

    const listed = await list(cookies);
    expect(listed.status).toBe(200);
    expect(DateListResponse.parse(listed.json).dates.map((d) => d.id)).toEqual([date.id]);
  });

  it("counts a waiting date from today when the day asked is left out", async () => {
    const { cookies } = await signedInRequester(t.ctx);
    const res = await create({ ...validDate, outcome: "waiting" }, cookies);
    expect(res.status).toBe(201);
    expect(res.json.date).toMatchObject({
      outcome: "waiting",
      askedOn: TODAY,
      linkOffer: { available: false, availableOn: "2026-12-05" },
    });
  });

  it("validates the body: shape in the route, rules in the service", async () => {
    const { cookies } = await signedInRequester(t.ctx);
    const refused = [
      {},
      { ...validDate, label: "" },
      { ...validDate, label: "x".repeat(61) },
      { ...validDate, dateOfDate: "21/11/2026" },
      { ...validDate, dateOfDate: "2026-11-29" },
      { ...validDate, dateOfDate: "2025-11-27" },
      { ...validDate, metVia: "bar" },
      { ...validDate, outcome: "maybe" },
      { ...validDate, outcome: "ended" },
      { ...validDate, outcome: "i_ended" },
      { ...validDate, outcome: "waiting", askedOn: "2026-11-20" },
      { ...validDate, outcome: "waiting", askedOn: "2026-11-29" },
    ];
    for (const body of refused) {
      const res = await create(body, cookies);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json.error.code).toBe("bad_request");
    }
    const malformed = await callRoute(createDateRoute, { method: "POST", path: "/api/dates", rawBody: "{not json", cookies });
    expect(malformed.status).toBe(400);
    expect(await t.ctx.db.select().from(dates)).toHaveLength(0);
  });

  it("never echoes the label in an error", async () => {
    const { cookies } = await signedInRequester(t.ctx);
    const res = await create({ ...validDate, label: "Jordan from the climbing gym", dateOfDate: "2030-01-01" }, cookies);
    expect(res.status).toBe(400);
    expect(res.text).not.toContain("Jordan");
  });
});

describe("GET /api/dates/{id}", () => {
  it("returns the requester's own date, and 404 for anyone else's or a malformed id", async () => {
    const me = await signedInRequester(t.ctx);
    const other = await signedInRequester(t.ctx);
    const mine = await makeDate(t.ctx, me.user.id, { label: "Mine" });
    const theirs = await makeDate(t.ctx, other.user.id, { label: "Theirs" });

    const own = await getOne(mine.id, me.cookies);
    expect(own.status).toBe(200);
    expect(DateResponse.parse(own.json).date).toMatchObject({ id: mine.id, label: "Mine" });

    for (const id of [theirs.id, "not-a-uuid", "00000000-0000-4000-8000-000000000000"]) {
      const res = await getOne(id, me.cookies);
      expect(res.status).toBe(404);
      expect(res.text).not.toContain("Theirs");
    }
    const list = await callRoute(listDatesRoute, { path: "/api/dates", cookies: me.cookies });
    expect(list.json.dates.map((d: { id: string }) => d.id)).toEqual([mine.id]);
  });
});

describe("PATCH /api/dates/{id}", () => {
  it("changes the label and the outcome", async () => {
    const { user, cookies } = await signedInRequester(t.ctx);
    const date = await makeDate(t.ctx, user.id, { outcome: null, dateOfDate: "2026-11-21" });
    const res = await patch(date.id, { label: "  Sam (salsa)  ", outcome: "waiting", askedOn: "2026-11-21" }, cookies);
    expect(res.status).toBe(200);
    expect(DateResponse.parse(res.json).date).toMatchObject({
      label: "Sam (salsa)",
      outcome: "waiting",
      askedOn: "2026-11-21",
      displayOutcome: "no_reply",
      linkOffer: { available: true, reason: "no_reply", suggestedTemplateId: "after_silence" },
    });
  });

  it("follows the outcome rules: endings only after a yes, and no clearing", async () => {
    const { user, cookies } = await signedInRequester(t.ctx);
    const date = await makeDate(t.ctx, user.id, { outcome: "no", dateOfDate: "2026-11-21" });

    for (const outcome of ["i_ended", "ended"]) {
      const early = await patch(date.id, { outcome }, cookies);
      expect(early.status).toBe(409);
      expect(early.json.error).toEqual({ code: "conflict", message: "A date can be marked as ended only after a yes." });
    }
    const cleared = await patch(date.id, { outcome: null }, cookies);
    expect(cleared.status).toBe(400);

    expect((await patch(date.id, { outcome: "yes" }, cookies)).json.date.outcome).toBe("yes");
    const ended = await patch(date.id, { outcome: "i_ended" }, cookies);
    expect(ended.status).toBe(200);
    expect(ended.json.date).toMatchObject({ outcome: "i_ended", linkOffer: { available: false } });
    const theyEnded = await patch(date.id, { outcome: "ended" }, cookies);
    expect(theyEnded.json.date).toMatchObject({ outcome: "ended", linkOffer: { available: true, reason: "outcome_ended" } });
    expect((await patch(date.id, { outcome: "not_asked" }, cookies)).json.date.outcome).toBe("not_asked");
    expect((await patch(date.id, { outcome: "ended" }, cookies)).status).toBe(409);

    const [row] = await t.ctx.db.select().from(dates).where(eq(dates.id, date.id));
    expect(row!.outcome).toBe("not_asked");
  });

  it("refuses an empty edit, an unknown field value, and a day asked in the future", async () => {
    const { user, cookies } = await signedInRequester(t.ctx);
    const date = await makeDate(t.ctx, user.id, { outcome: "waiting", askedOn: "2026-11-22", dateOfDate: "2026-11-21" });
    for (const body of [{}, { outcome: "maybe" }, { metVia: "bar" }, { askedOn: "2026-11-29" }, { askedOn: "2026-11-20" }]) {
      expect((await patch(date.id, body, cookies)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it("locks the date and how they met once the date has a link", async () => {
    const { user, cookies } = await signedInRequester(t.ctx);
    const date = await makeDate(t.ctx, user.id, { outcome: "no", dateOfDate: "2026-11-21" });
    await makeRequest(t.ctx, date);
    expect((await patch(date.id, { dateOfDate: "2026-11-20" }, cookies)).status).toBe(409);
    expect((await patch(date.id, { metVia: "work" }, cookies)).status).toBe(409);
    const relabeled = await patch(date.id, { label: "Still editable" }, cookies);
    expect(relabeled.status).toBe(200);
    expect(relabeled.json.date.link).toMatchObject({ status: "live" });
  });

  it("is 404 for another requester's date, and changes nothing", async () => {
    const me = await signedInRequester(t.ctx);
    const other = await signedInRequester(t.ctx);
    const theirs = await makeDate(t.ctx, other.user.id, { label: "Theirs", outcome: "no" });
    const res = await patch(theirs.id, { label: "Hijacked", outcome: "yes" }, me.cookies);
    expect(res.status).toBe(404);
    const after = await callRoute(getDateRoute, { path: `/api/dates/${theirs.id}`, params: { id: theirs.id }, cookies: other.cookies });
    expect(after.json.date).toMatchObject({ label: "Theirs", outcome: "no" });
  });
});

describe("DELETE /api/dates/{id}", () => {
  it("deletes the date, withdraws its live link, and keeps the link record, its response and the event log", async () => {
    const { user, cookies } = await signedInRequester(t.ctx);
    const date = await makeDate(t.ctx, user.id, { outcome: "no" });
    const link = await makeRequest(t.ctx, date);
    const response = await makeResponse(t.ctx, link, { items: [{ code: "positive.fun", polarity: "positive" }] });
    await t.ctx.db.insert(requesterEvents).values({ id: randomUUID(), userId: user.id, kind: "link_created", createdAt: t.clock.now() });

    const res = await remove(date.id, cookies);
    expect(res.status).toBe(204);
    expect(res.text).toBe("");

    expect(await t.ctx.db.select().from(dates)).toHaveLength(0);
    const [linkRow] = await t.ctx.db.select().from(requests).where(eq(requests.id, link.id));
    expect(linkRow).toMatchObject({ dateId: null, status: "withdrawn" });
    const [responseRow] = await t.ctx.db.select().from(responses).where(eq(responses.id, response.id));
    expect(responseRow).toBeDefined();
    expect(await t.ctx.db.select().from(requesterEvents)).toHaveLength(1);

    expect((await getOne(date.id, cookies)).status).toBe(404);
    expect((await remove(date.id, cookies)).status).toBe(404);
  });

  it("is 404 for another requester's date, which stays", async () => {
    const me = await signedInRequester(t.ctx);
    const other = await signedInRequester(t.ctx);
    const theirs = await makeDate(t.ctx, other.user.id);
    expect((await remove(theirs.id, me.cookies)).status).toBe(404);
    expect(await t.ctx.db.select().from(dates)).toHaveLength(1);
  });
});

describe("cross-site requests", () => {
  it("are refused for POST, PATCH and DELETE, with or without an Origin, and change nothing", async () => {
    const { user, cookies } = await signedInRequester(t.ctx);
    const date = await makeDate(t.ctx, user.id, { label: "Before", outcome: "no" });
    for (const origin of [CROSS_SITE, null]) {
      for (const res of [
        await create(validDate, cookies, origin),
        await patch(date.id, { label: "After" }, cookies, origin),
        await remove(date.id, cookies, origin),
      ]) {
        expect(res.status).toBe(403);
        expect(res.json).toEqual(CROSS_SITE_ERROR);
      }
    }
    const rows = await t.ctx.db.select().from(dates);
    expect(rows).toHaveLength(1);
    expect((await getOne(date.id, cookies)).json.date.label).toBe("Before");
  });
});
