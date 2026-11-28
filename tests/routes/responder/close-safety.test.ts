import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { MINUTE_MS } from "@/server/clock";
import { LINK_TOKEN_BYTES, randomToken } from "@/server/crypto/tokens";
import { interviews, requests, responderSessions, responses, safetyReports, themeItems } from "@/server/db/schema";
import { OWNER_PREVIEW_MESSAGE, RESPONDER_LIMITS, resumeCookieName } from "@/server/responder";
import { createTestContext, type TestContext } from "../../helpers/context";
import { useContextForRoutes } from "../../helpers/http";
import {
  callResponder,
  Device,
  makeLink,
  ownerCookies,
  QUICK,
  resetAll,
  ROUTES,
  setCookies,
  VALID_BODIES,
  type RouteName,
} from "./support";

const WRITES = (Object.keys(ROUTES) as RouteName[]).filter((name): name is Exclude<RouteName, "state"> => name !== "state");

describe("close, safety and the guards every responder write shares", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
    useContextForRoutes(t.ctx);
  });
  beforeEach(async () => {
    await resetAll(t);
  });
  afterAll(async () => {
    await t.close();
  });

  async function linkStatus(requestId: string) {
    const [row] = await t.ctx.db.select({ status: requests.status }).from(requests).where(eq(requests.id, requestId));
    return row?.status;
  }

  async function responderRows() {
    return {
      sessions: (await t.ctx.db.select().from(responderSessions)).length,
      responses: (await t.ctx.db.select().from(responses)).length,
      items: (await t.ctx.db.select().from(themeItems)).length,
      interviews: (await t.ctx.db.select().from(interviews)).length,
      safetyReports: (await t.ctx.db.select().from(safetyReports)).length,
    };
  }

  describe("POST /api/r/[token]/close", () => {
    it("stops the link, keeps what was sent, and clears this device's resume cookie", async () => {
      const link = await makeLink(t);
      const device = new Device(link.token);
      await device.consent();
      await device.call("quick", QUICK);
      expect(device.resumeCookie).toBeDefined();

      const res = await device.call("close", { reason: "stop" });
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ ok: true });
      const cleared = setCookies(res.headers);
      expect(cleared.map((cookie) => [cookie.name, cookie.value, cookie.attributes["max-age"]])).toEqual([
        [resumeCookieName(link.token), "", "0"],
      ]);
      expect(cleared[0]!.attributes).toMatchObject({ httponly: true, samesite: "Lax", path: "/" });
      expect(device.resumeCookie).toBeUndefined();

      expect(await linkStatus(link.requestId)).toBe("stopped");
      expect((await responderRows()).items).toBe(4);
      expect((await device.state()).json).toEqual({ state: "closed" });
    });

    it("marks the wrong person from a device that never confirmed 18+, and deletes what a device sent", async () => {
      const fresh = await makeLink(t);
      const res = await callResponder("close", fresh.token, { body: { reason: "wrong_person" } });
      expect(res.status).toBe(200);
      expect(setCookies(res.headers).map((cookie) => cookie.name)).toEqual([resumeCookieName(fresh.token)]);
      expect(await linkStatus(fresh.requestId)).toBe("wrong_person");

      const answered = await makeLink(t);
      const device = new Device(answered.token);
      await device.consent();
      await device.call("quick", QUICK);
      expect((await device.call("close", { reason: "wrong_person" })).status).toBe(200);
      expect(await t.ctx.db.select().from(responses).where(eq(responses.requestId, answered.requestId))).toHaveLength(0);
    });

    it("refuses an unknown reason and a link that is already closed", async () => {
      const link = await makeLink(t);
      expect((await callResponder("close", link.token, { body: { reason: "bored" } })).status).toBe(400);
      expect((await callResponder("close", link.token, { body: { reason: "stop" } })).status).toBe(200);
      const again = await callResponder("close", link.token, { body: { reason: "wrong_person" } });
      expect(again.status).toBe(410);
      expect(await linkStatus(link.requestId)).toBe("stopped");
    });
  });

  describe("POST /api/r/[token]/safety", () => {
    it("files a report for moderation from any device, with no 18+ step, and leaves the link as it was", async () => {
      const link = await makeLink(t);
      const res = await callResponder("safety", link.token, { body: { category: "felt_unsafe", details: "  He followed me home.  " } });
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ ok: true });
      const [report] = await t.ctx.db.select().from(safetyReports);
      expect(report).toMatchObject({ requestId: link.requestId, userId: link.requesterId, source: "form", category: "felt_unsafe", status: "open" });
      // Details are stored encrypted only.
      expect(report!.detailsEnc).not.toContain("followed");
      expect(await linkStatus(link.requestId)).toBe("live");
      expect((await callResponder("state", link.token)).json).toMatchObject({ state: "live", session: null });
    });

    it("works on expired and closed links while the token exists", async () => {
      const expired = await makeLink(t, { createdAt: new Date(t.clock.now().getTime() - 8 * 24 * 3600 * 1000) });
      const stopped = await makeLink(t, { status: "stopped" });
      const wrongPerson = await makeLink(t, { status: "wrong_person" });
      for (const link of [expired, stopped, wrongPerson]) {
        expect((await callResponder("state", link.token)).json.state).not.toBe("live");
        const res = await callResponder("safety", link.token, { body: { category: "other" } });
        expect(res.status).toBe(200);
      }
      expect((await t.ctx.db.select().from(safetyReports)).map((report) => report.requestId).sort()).toEqual(
        [expired.requestId, stopped.requestId, wrongPerson.requestId].sort(),
      );
    });

    it("refuses a token that doesn't exist, an unknown category and details over 2,000 characters", async () => {
      const unknown = await callResponder("safety", randomToken(LINK_TOKEN_BYTES), { body: { category: "other" } });
      expect(unknown.status).toBe(404);
      const link = await makeLink(t);
      expect((await callResponder("safety", link.token, { body: { category: "rude" } })).status).toBe(400);
      expect((await callResponder("safety", link.token, { body: { category: "other", details: "x".repeat(2001) } })).status).toBe(400);
      expect((await callResponder("safety", link.token, { body: { category: "other", details: "x".repeat(2000) } })).status).toBe(200);
      expect(await t.ctx.db.select().from(safetyReports)).toHaveLength(1);
    });

    it("takes at most 5 reports per link per day", async () => {
      const link = await makeLink(t);
      for (let i = 0; i < RESPONDER_LIMITS.safetyReportsPerLinkPerDay; i += 1) {
        expect((await callResponder("safety", link.token, { body: { category: "other" } })).status).toBe(200);
        t.clock.advance(MINUTE_MS);
      }
      const limited = await callResponder("safety", link.token, { body: { category: "other" } });
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(60);
    });
  });

  describe("owner preview", () => {
    it("refuses every write from the owner's signed-in browser with 403 and stores nothing", async () => {
      const link = await makeLink(t);
      const owner = await ownerCookies(t, link);
      expect((await callResponder("state", link.token, { cookies: owner })).json).toMatchObject({ preview: true });

      for (const name of WRITES) {
        const res = await callResponder(name, link.token, { body: VALID_BODIES[name], cookies: owner });
        expect(res.status, name).toBe(403);
        expect(res.json.error, name).toEqual({ code: "forbidden", message: OWNER_PREVIEW_MESSAGE });
        expect(res.headers.getSetCookie(), name).toEqual([]);
      }
      expect(await responderRows()).toEqual({ sessions: 0, responses: 0, items: 0, interviews: 0, safetyReports: 0 });
      expect(await linkStatus(link.requestId)).toBe("live");
    });

    it("treats another requester's session as an ordinary responder", async () => {
      const link = await makeLink(t);
      const someoneElse = await makeLink(t);
      const cookies = await ownerCookies(t, someoneElse);
      expect((await callResponder("state", link.token, { cookies })).json).toMatchObject({ preview: false });
      expect((await callResponder("consent", link.token, { body: VALID_BODIES.consent, cookies })).status).toBe(200);
    });
  });

  describe("cross-origin requests", () => {
    it("refuses every write from another origin, or with no Origin or Referer, and stores nothing", async () => {
      const link = await makeLink(t);
      const device = new Device(link.token);
      await device.consent();
      const before = await responderRows();

      for (const name of WRITES) {
        for (const origin of ["https://evil.example", null]) {
          const res = await callResponder(name, link.token, { body: VALID_BODIES[name], cookies: device.cookies, origin });
          expect(res.status, `${name} from ${origin}`).toBe(403);
          expect(res.json.error.code).toBe("forbidden");
        }
      }
      expect(await responderRows()).toEqual(before);
      expect(await linkStatus(link.requestId)).toBe("live");

      // A same-origin Referer is enough when a browser leaves Origin out.
      const referred = await callResponder("safety", link.token, {
        body: VALID_BODIES.safety,
        origin: null,
        headers: { referer: `http://localhost:3000/r/${link.token}` },
      });
      expect(referred.status).toBe(200);
    });
  });
});
