import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CreateLinkResponse } from "@/lib/contracts";
import { GET as listDatesRoute } from "@/app/api/dates/route";
import { GET as getDateRoute } from "@/app/api/dates/[id]/route";
import { POST as createLinkRoute } from "@/app/api/dates/[id]/request/route";
import { GET as statsRoute } from "@/app/api/stats/route";
import { addDays } from "@/server/clock";
import { hashToken, isWellFormedToken, LINK_TOKEN_BYTES } from "@/server/crypto/tokens";
import { requesterEvents, requests } from "@/server/db/schema";
import { createTestContext, type TestContext } from "../../helpers/context";
import { makeDate, makeRequest } from "../../helpers/fixtures";
import { callRoute, useContextForRoutes } from "../../helpers/http";
import { CROSS_SITE, CROSS_SITE_ERROR, everyStoredRow, SIGN_IN_ERROR, signedInRequester } from "./support";

const NOW = "2026-11-28T15:00:00.000Z";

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

function makeLink(id: string, body: unknown, cookies?: Record<string, string>, origin?: string | null) {
  return callRoute(createLinkRoute, { method: "POST", path: `/api/dates/${id}/request`, params: { id }, body, cookies, origin });
}

describe("POST /api/dates/{id}/request", () => {
  it("refuses without a session", async () => {
    const { user } = await signedInRequester(t.ctx);
    const date = await makeDate(t.ctx, user.id, { outcome: "no" });
    const res = await makeLink(date.id, { templateId: "after_no" });
    expect(res.status).toBe(401);
    expect(res.json).toEqual(SIGN_IN_ERROR);
    expect(await t.ctx.db.select().from(requests)).toHaveLength(0);
  });

  it("makes the link (201) and returns its URL once; the token is stored, logged and returned nowhere else", async () => {
    const { user, cookies } = await signedInRequester(t.ctx);
    const date = await makeDate(t.ctx, user.id, { outcome: "no", label: "Riley from the bookshop" });

    const res = await makeLink(date.id, { templateId: "after_no" }, cookies);
    expect(res.status).toBe(201);
    const made = CreateLinkResponse.parse(res.json);
    expect(made.link.expiresAt).toBe(addDays(t.clock.now(), 7).toISOString());
    expect(made.date).toMatchObject({
      id: date.id,
      linkOffer: { available: false, reason: null, availableOn: null, suggestedTemplateId: null },
      link: { status: "live", templateId: "after_no", expiresAt: made.link.expiresAt },
    });

    const match = /^http:\/\/localhost:3000\/r\/([A-Za-z0-9_-]+)$/.exec(made.link.url);
    expect(match).not.toBeNull();
    const token = match![1]!;
    expect(isWellFormedToken(token, LINK_TOKEN_BYTES)).toBe(true);
    expect(res.text.split(token)).toHaveLength(2);

    // Stored only as a hash; never in any row, any log line, or any later response.
    const [row] = await t.ctx.db.select().from(requests);
    expect(row!.tokenHash).toBe(hashToken(token));
    expect((await everyStoredRow(t.ctx)).filter((stored) => stored.includes(token))).toEqual([]);
    const logs = JSON.stringify(t.logger.entries);
    expect(logs).not.toContain(token);
    expect(logs).not.toContain("Riley");

    const later = [
      await callRoute(listDatesRoute, { path: "/api/dates", cookies }),
      await callRoute(getDateRoute, { path: `/api/dates/${date.id}`, params: { id: date.id }, cookies }),
      await callRoute(statsRoute, { path: "/api/stats", cookies }),
      await makeLink(date.id, { templateId: "after_no" }, cookies),
    ];
    for (const response of later) {
      expect(response.text).not.toContain(token);
      expect(response.text).not.toContain(row!.tokenHash);
    }
    expect(later[3]!.status).toBe(409);
    expect(later[3]!.json.error.code).toBe("conflict");
    expect(await t.ctx.db.select().from(requests)).toHaveLength(1);
  });

  it("takes link only, and refuses a template that doesn't fit the offer or isn't known", async () => {
    const { user, cookies } = await signedInRequester(t.ctx);
    const silent = await makeDate(t.ctx, user.id, { outcome: "waiting", dateOfDate: "2026-11-10", askedOn: "2026-11-11" });
    expect((await makeLink(silent.id, { templateId: "after_no" }, cookies)).status).toBe(400);
    expect((await makeLink(silent.id, { templateId: "something_else" }, cookies)).status).toBe(400);
    expect((await makeLink(silent.id, {}, cookies)).status).toBe(400);
    const res = await makeLink(silent.id, { templateId: "link_only" }, cookies);
    expect(res.status).toBe(201);
    expect(res.json.date.link.templateId).toBe("link_only");
  });

  it("passes the offer errors through: a waiting date says the day the link opens", async () => {
    const { user, cookies } = await signedInRequester(t.ctx);
    const waiting = await makeDate(t.ctx, user.id, { outcome: "waiting", dateOfDate: "2026-11-24", askedOn: "2026-11-25" });
    const early = await makeLink(waiting.id, { templateId: "after_silence" }, cookies);
    expect(early.status).toBe(409);
    expect(early.json.error).toMatchObject({ code: "not_allowed_yet", availableOn: "2026-12-02" });

    const yes = await makeDate(t.ctx, user.id, { outcome: "yes" });
    const none = await makeLink(yes.id, { templateId: "after_no" }, cookies);
    expect(none.status).toBe(409);
    expect(none.json.error).toMatchObject({ code: "not_allowed_yet", availableOn: null });
    expect(await t.ctx.db.select().from(requests)).toHaveLength(0);
  });

  it("passes the cap through with retryAfterSeconds, availableOn and a Retry-After header", async () => {
    const { user, cookies } = await signedInRequester(t.ctx);
    const now = t.clock.now();
    for (let i = 0; i < 12; i += 1) {
      await t.ctx.db
        .insert(requesterEvents)
        .values({ id: randomUUID(), userId: user.id, kind: "link_created", createdAt: addDays(now, -10 + i * 0.5) });
    }
    const date = await makeDate(t.ctx, user.id, { outcome: "no" });
    const res = await makeLink(date.id, { templateId: "after_no" }, cookies);
    expect(res.status).toBe(429);
    expect(res.json.error).toMatchObject({ code: "limit_reached", availableOn: "2026-12-18", retryAfterSeconds: 20 * 24 * 3600 });
    expect(res.headers.get("retry-after")).toBe(String(20 * 24 * 3600));
    expect(await t.ctx.db.select().from(requests)).toHaveLength(0);
  });

  it("is forbidden for a suspended account, and refuses a second link even after the first expired", async () => {
    const suspended = await signedInRequester(t.ctx, { status: "suspended" });
    const date = await makeDate(t.ctx, suspended.user.id, { outcome: "no" });
    const refused = await makeLink(date.id, { templateId: "after_no" }, suspended.cookies);
    expect(refused.status).toBe(403);
    expect(refused.json.error.code).toBe("forbidden");

    const active = await signedInRequester(t.ctx);
    const used = await makeDate(t.ctx, active.user.id, { outcome: "no" });
    await makeRequest(t.ctx, used, { createdAt: addDays(t.clock.now(), -20), status: "expired" });
    const again = await makeLink(used.id, { templateId: "after_no" }, active.cookies);
    expect(again.status).toBe(409);
    expect(again.json.error.code).toBe("conflict");
  });

  it("is 404 for another requester's date, and makes nothing", async () => {
    const me = await signedInRequester(t.ctx);
    const other = await signedInRequester(t.ctx);
    const theirs = await makeDate(t.ctx, other.user.id, { outcome: "no" });
    for (const id of [theirs.id, "nope"]) {
      const res = await makeLink(id, { templateId: "after_no" }, me.cookies);
      expect(res.status).toBe(404);
    }
    expect(await t.ctx.db.select().from(requests)).toHaveLength(0);
  });

  it("refuses a cross-site request and makes nothing", async () => {
    const { user, cookies } = await signedInRequester(t.ctx);
    const date = await makeDate(t.ctx, user.id, { outcome: "no" });
    for (const origin of [CROSS_SITE, null]) {
      const res = await makeLink(date.id, { templateId: "after_no" }, cookies, origin);
      expect(res.status).toBe(403);
      expect(res.json).toEqual(CROSS_SITE_ERROR);
    }
    expect(await t.ctx.db.select().from(requests)).toHaveLength(0);
  });
});
