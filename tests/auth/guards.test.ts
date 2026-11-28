import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { addDays, DAY_MS } from "@/server/clock";
import { hashToken } from "@/server/crypto/tokens";
import { authSessions, users } from "@/server/db/schema";
import {
  createSession,
  getRequester,
  getStaff,
  getUserForSession,
  requireRequester,
  requireRequesterSession,
  requireStaff,
  SESSION_COOKIE,
  signOut,
  STAFF_SESSION_COOKIE,
} from "@/server/auth";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeStaff, makeUser } from "../helpers/fixtures";
import { parseSetCookie, requestWithCookies, resetDatabase } from "./helpers";

describe("request guards", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await resetDatabase(t);
  });
  afterAll(async () => {
    await t.close();
  });

  async function signedInAs(overrides: Parameters<typeof makeUser>[1] = {}) {
    const user = await makeUser(t.ctx, overrides);
    const session = await createSession(t.ctx, { userId: user.id });
    return { user, session, request: requestWithCookies({ [SESSION_COOKIE]: session.token }) };
  }

  async function storedExpiry(token: string): Promise<Date | undefined> {
    const [row] = await t.ctx.db.select().from(authSessions).where(eq(authSessions.tokenHash, hashToken(token)));
    return row?.expiresAt;
  }

  describe("requireRequester", () => {
    it("rejects a request with no session cookie", async () => {
      await expect(requireRequester(t.ctx, requestWithCookies({}))).rejects.toMatchObject({ code: "unauthorized", status: 401 });
      expect(await getRequester(t.ctx, requestWithCookies({}))).toBeNull();
    });

    it("reads a garbled cookie as signed out instead of failing the request", async () => {
      const request = requestWithCookies({ [SESSION_COOKIE]: "%E0%A4%A" });

      expect(await getRequester(t.ctx, request)).toBeNull();
      await expect(requireRequester(t.ctx, request)).rejects.toMatchObject({ code: "unauthorized" });
    });

    it("returns the signed-in, onboarded requester", async () => {
      const { user, request } = await signedInAs();

      expect((await requireRequester(t.ctx, request)).id).toBe(user.id);
      expect((await getRequester(t.ctx, request))?.id).toBe(user.id);
    });

    it("requires finished onboarding by default, and allows it to be waived", async () => {
      const { user, request } = await signedInAs({ onboarded: false });

      const expected = { code: "forbidden", message: "Finish setting up your account first.", details: { reason: "onboarding_required" } };
      await expect(requireRequester(t.ctx, request)).rejects.toMatchObject(expected);
      await expect(requireRequester(t.ctx, request, {})).rejects.toMatchObject(expected);
      expect((await requireRequester(t.ctx, request, { onboarded: false })).id).toBe(user.id);
    });

    it("lets suspended requesters through (they keep access to their own data)", async () => {
      const { user, request } = await signedInAs({ status: "suspended" });

      expect((await requireRequester(t.ctx, request)).id).toBe(user.id);
    });

    it("treats banned requesters as signed out", async () => {
      const { user, request } = await signedInAs();
      await t.ctx.db.update(users).set({ status: "banned" }).where(eq(users.id, user.id));

      await expect(requireRequester(t.ctx, request)).rejects.toMatchObject({ code: "unauthorized" });
    });

    it("never renews the session, since the routes it guards send no cookie", async () => {
      const { user, session, request } = await signedInAs();
      t.clock.advance(16 * DAY_MS);

      expect((await requireRequester(t.ctx, request)).id).toBe(user.id);
      expect((await requireRequester(t.ctx, request, { onboarded: false })).id).toBe(user.id);
      expect((await getRequester(t.ctx, request))?.id).toBe(user.id);
      expect(await storedExpiry(session.token)).toEqual(session.expiresAt);
      // requireRequesterSession renews at this moment, so the check above isn't vacuous.
      expect((await requireRequesterSession(t.ctx, request)).cookie).toContain(session.token);
      expect(await storedExpiry(session.token)).toEqual(addDays(t.clock.now(), 30));
    });

    it("does not accept a staff session", async () => {
      const staff = await makeStaff(t.ctx);
      const staffSession = await createSession(t.ctx, { staffId: staff.id });

      await expect(requireRequester(t.ctx, requestWithCookies({ [SESSION_COOKIE]: staffSession.token }))).rejects.toMatchObject({
        code: "unauthorized",
      });
    });
  });

  describe("requireRequesterSession", () => {
    it("always hands back the cookie, with the server-side expiry, renewing past the halfway mark", async () => {
      const { user, session, request } = await signedInAs();

      // Not renewed yet: the cookie still re-syncs the browser to the server's expiry.
      t.clock.advance(5 * DAY_MS);
      const early = await requireRequesterSession(t.ctx, request);
      expect(early.user).toEqual(expect.objectContaining({ id: user.id }));
      expect(parseSetCookie(early.cookie).attributes["max-age"]).toBe(String(25 * 24 * 60 * 60));
      expect(await storedExpiry(session.token)).toEqual(addDays(t.clock.now(), 25));

      t.clock.advance(11 * DAY_MS);
      const renewed = parseSetCookie((await requireRequesterSession(t.ctx, request)).cookie);
      expect(renewed).toMatchObject({ name: "sid", value: session.token });
      expect(renewed.attributes["max-age"]).toBe(String(30 * 24 * 60 * 60));
      // The cookie lives exactly as long as the renewed session.
      expect(await storedExpiry(session.token)).toEqual(addDays(t.clock.now(), 30));
    });
  });

  describe("requireStaff", () => {
    it("returns the staff member for a staff session in the staff cookie", async () => {
      const staff = await makeStaff(t.ctx);
      const session = await createSession(t.ctx, { staffId: staff.id });
      const request = requestWithCookies({ [STAFF_SESSION_COOKIE]: session.token });

      expect((await requireStaff(t.ctx, request)).id).toBe(staff.id);
      expect((await getStaff(t.ctx, request))?.id).toBe(staff.id);
    });

    it("rejects requests without a staff session, including requester sessions in either cookie", async () => {
      const { session } = await signedInAs();
      const staff = await makeStaff(t.ctx);
      const staffSession = await createSession(t.ctx, { staffId: staff.id });

      const cases: Record<string, string>[] = [
        {},
        { [STAFF_SESSION_COOKIE]: session.token },
        { [SESSION_COOKIE]: session.token },
        { [SESSION_COOKIE]: staffSession.token },
      ];
      for (const cookies of cases) {
        await expect(requireStaff(t.ctx, requestWithCookies(cookies))).rejects.toMatchObject({ code: "unauthorized" });
      }
    });
  });

  describe("signOut", () => {
    it("ends the session and clears its cookie, and is safe when already signed out", async () => {
      const { session, request } = await signedInAs();

      const cleared = parseSetCookie(await signOut(t.ctx, request, SESSION_COOKIE));

      expect(cleared).toMatchObject({ name: "sid", value: "" });
      expect(cleared.attributes["max-age"]).toBe("0");
      expect(await getUserForSession(t.ctx, session.token)).toBeNull();
      expect(await t.ctx.db.select().from(authSessions)).toHaveLength(0);
      await expect(signOut(t.ctx, requestWithCookies({}), STAFF_SESSION_COOKIE)).resolves.toContain("ssid=");
    });
  });
});
