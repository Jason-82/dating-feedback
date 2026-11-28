import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { AppContext } from "@/server/context";
import { addDays, addMs, DAY_MS, HOUR_MS, MINUTE_MS } from "@/server/clock";
import { hashToken } from "@/server/crypto/tokens";
import { authSessions, staffUsers, users } from "@/server/db/schema";
import {
  clearSessionCookie,
  createSession,
  getStaffForSession,
  getUserForSession,
  peekRequesterSession,
  purgeExpiredSessions,
  revokeAllSessionsForStaff,
  revokeAllSessionsForUser,
  revokeSession,
  SESSION_COOKIE,
  sessionCookie,
  STAFF_SESSION_COOKIE,
  validateRequesterSession,
} from "@/server/auth";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeStaff, makeUser } from "../helpers/fixtures";
import { parseSetCookie, resetDatabase } from "./helpers";

describe("sessions", () => {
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

  async function sessionRow(token: string) {
    const [row] = await t.ctx.db.select().from(authSessions).where(eq(authSessions.tokenHash, hashToken(token)));
    return row;
  }

  describe("requester sessions", () => {
    it("are stored only as a hash and last 30 days", async () => {
      const user = await makeUser(t.ctx);
      const start = t.clock.now();
      const session = await createSession(t.ctx, { userId: user.id });

      expect(session.expiresAt).toEqual(addDays(start, 30));
      const row = await sessionRow(session.token);
      expect(row).toMatchObject({ userId: user.id, staffId: null, createdAt: start, lastUsedAt: start });
      expect(JSON.stringify(row)).not.toContain(session.token);
      expect((await getUserForSession(t.ctx, session.token))?.id).toBe(user.id);
    });

    it("slide: renewed to 30 days when used with under 15 days left, not before", async () => {
      const user = await makeUser(t.ctx);
      const start = t.clock.now();
      const session = await createSession(t.ctx, { userId: user.id });

      t.clock.advance(15 * DAY_MS); // exactly 15 days left: not renewed yet
      const notYet = await validateRequesterSession(t.ctx, session.token);
      expect(notYet).toMatchObject({ renewed: false, expiresAt: addDays(start, 30) });

      t.clock.advance(1000); // just under 15 days left
      const renewed = await validateRequesterSession(t.ctx, session.token);
      expect(renewed).toMatchObject({ renewed: true, expiresAt: addMs(t.clock.now(), 30 * DAY_MS) });
      expect((await sessionRow(session.token))?.expiresAt).toEqual(renewed!.expiresAt);

      // Still signed in after the original 30 days.
      t.clock.set(addDays(start, 31));
      expect((await getUserForSession(t.ctx, session.token))?.id).toBe(user.id);
    });

    it("never slide on a read that hands back no cookie: peekRequesterSession and getUserForSession", async () => {
      const user = await makeUser(t.ctx);
      const start = t.clock.now();
      const session = await createSession(t.ctx, { userId: user.id });

      t.clock.advance(16 * DAY_MS);
      expect((await peekRequesterSession(t.ctx, session.token))?.id).toBe(user.id);
      expect((await getUserForSession(t.ctx, session.token))?.id).toBe(user.id);
      expect(await validateRequesterSession(t.ctx, session.token, { renew: false })).toMatchObject({ renewed: false, expiresAt: addDays(start, 30) });
      expect(await sessionRow(session.token)).toMatchObject({ expiresAt: addDays(start, 30), lastUsedAt: start });
      // A renewing read at this moment does move it, so the checks above aren't vacuous.
      expect(await validateRequesterSession(t.ctx, session.token)).toMatchObject({ renewed: true });
    });

    it("expire after 30 days without use, and the expired row is deleted", async () => {
      const user = await makeUser(t.ctx);
      const session = await createSession(t.ctx, { userId: user.id });

      t.clock.advance(30 * DAY_MS);
      expect(await getUserForSession(t.ctx, session.token)).toBeNull();
      expect(await sessionRow(session.token)).toBeUndefined();
    });

    it("write last_used_at at most once an hour, from the read that may renew", async () => {
      const user = await makeUser(t.ctx);
      const start = t.clock.now();
      const session = await createSession(t.ctx, { userId: user.id });

      t.clock.advance(59 * MINUTE_MS);
      await validateRequesterSession(t.ctx, session.token);
      expect((await sessionRow(session.token))?.lastUsedAt).toEqual(start);

      t.clock.advance(MINUTE_MS);
      await validateRequesterSession(t.ctx, session.token);
      expect((await sessionRow(session.token))?.lastUsedAt).toEqual(t.clock.now());
    });

    it("stop working when the requester is banned, and the session is deleted", async () => {
      const user = await makeUser(t.ctx);
      const session = await createSession(t.ctx, { userId: user.id });
      await t.ctx.db.update(users).set({ status: "banned" }).where(eq(users.id, user.id));

      expect(await getUserForSession(t.ctx, session.token)).toBeNull();
      expect(await sessionRow(session.token)).toBeUndefined();
    });

    it("keep working for suspended requesters", async () => {
      const user = await makeUser(t.ctx, { status: "suspended" });
      const session = await createSession(t.ctx, { userId: user.id });

      expect((await getUserForSession(t.ctx, session.token))?.status).toBe("suspended");
    });

    it("resolve to null for missing, malformed and unknown tokens", async () => {
      expect(await getUserForSession(t.ctx, undefined)).toBeNull();
      expect(await getUserForSession(t.ctx, "")).toBeNull();
      expect(await getUserForSession(t.ctx, "short")).toBeNull();
      expect(await getUserForSession(t.ctx, "A".repeat(43))).toBeNull();
    });

    it("are not staff sessions, and staff sessions are not requester sessions", async () => {
      const user = await makeUser(t.ctx);
      const staff = await makeStaff(t.ctx);
      const requesterSession = await createSession(t.ctx, { userId: user.id });
      const staffSession = await createSession(t.ctx, { staffId: staff.id });

      expect(await getStaffForSession(t.ctx, requesterSession.token)).toBeNull();
      expect(await getUserForSession(t.ctx, staffSession.token)).toBeNull();
      // Neither lookup consumed or altered the other kind's session.
      expect((await getUserForSession(t.ctx, requesterSession.token))?.id).toBe(user.id);
      expect((await getStaffForSession(t.ctx, staffSession.token))?.id).toBe(staff.id);
    });
  });

  describe("staff sessions", () => {
    it("last 12 hours from sign-in and never slide", async () => {
      const staff = await makeStaff(t.ctx);
      const start = t.clock.now();
      const session = await createSession(t.ctx, { staffId: staff.id });
      expect(session.expiresAt).toEqual(addMs(start, 12 * HOUR_MS));

      t.clock.advance(11 * HOUR_MS);
      expect((await getStaffForSession(t.ctx, session.token))?.id).toBe(staff.id);
      expect((await sessionRow(session.token))?.expiresAt).toEqual(addMs(start, 12 * HOUR_MS));

      t.clock.advance(HOUR_MS);
      expect(await getStaffForSession(t.ctx, session.token)).toBeNull();
      expect(await sessionRow(session.token)).toBeUndefined();
    });

    it("end when the staff member is disabled, and stay ended if they are re-enabled", async () => {
      const staff = await makeStaff(t.ctx);
      const session = await createSession(t.ctx, { staffId: staff.id });
      await t.ctx.db.update(staffUsers).set({ disabledAt: t.clock.now() }).where(eq(staffUsers.id, staff.id));

      expect(await getStaffForSession(t.ctx, session.token)).toBeNull();
      await t.ctx.db.update(staffUsers).set({ disabledAt: null }).where(eq(staffUsers.id, staff.id));
      expect(await getStaffForSession(t.ctx, session.token)).toBeNull();
    });
  });

  describe("revoking", () => {
    it("revokes one session", async () => {
      const user = await makeUser(t.ctx);
      const a = await createSession(t.ctx, { userId: user.id });
      const b = await createSession(t.ctx, { userId: user.id });

      await revokeSession(t.ctx, a.token);
      await revokeSession(t.ctx, undefined);
      await revokeSession(t.ctx, "garbage");

      expect(await getUserForSession(t.ctx, a.token)).toBeNull();
      expect((await getUserForSession(t.ctx, b.token))?.id).toBe(user.id);
    });

    it("revokes every session of one requester and no one else's", async () => {
      const user = await makeUser(t.ctx);
      const other = await makeUser(t.ctx);
      const sessions = [await createSession(t.ctx, { userId: user.id }), await createSession(t.ctx, { userId: user.id })];
      const otherSession = await createSession(t.ctx, { userId: other.id });

      expect(await revokeAllSessionsForUser(t.ctx, user.id)).toBe(2);
      for (const s of sessions) expect(await getUserForSession(t.ctx, s.token)).toBeNull();
      expect((await getUserForSession(t.ctx, otherSession.token))?.id).toBe(other.id);
    });

    it("revokes every session of one staff member", async () => {
      const staff = await makeStaff(t.ctx);
      const other = await makeStaff(t.ctx);
      const session = await createSession(t.ctx, { staffId: staff.id });
      const otherSession = await createSession(t.ctx, { staffId: other.id });

      expect(await revokeAllSessionsForStaff(t.ctx, staff.id)).toBe(1);
      expect(await getStaffForSession(t.ctx, session.token)).toBeNull();
      expect((await getStaffForSession(t.ctx, otherSession.token))?.id).toBe(other.id);
    });

    it("purges expired sessions of both kinds", async () => {
      const user = await makeUser(t.ctx);
      const staff = await makeStaff(t.ctx);
      await createSession(t.ctx, { staffId: staff.id });
      t.clock.advance(13 * HOUR_MS);
      const live = await createSession(t.ctx, { userId: user.id });

      expect(await purgeExpiredSessions(t.ctx)).toBe(1);
      expect(await t.ctx.db.select({ id: authSessions.id }).from(authSessions)).toHaveLength(1);
      expect((await getUserForSession(t.ctx, live.token))?.id).toBe(user.id);
    });
  });

  describe("cookies", () => {
    const https = (): AppContext => ({ ...t.ctx, config: { ...t.ctx.config, appUrl: "https://feedback.example" } });

    it("are HttpOnly, SameSite=Lax, Path=/ and live as long as the session", async () => {
      const user = await makeUser(t.ctx);
      const session = await createSession(t.ctx, { userId: user.id });

      const cookie = parseSetCookie(sessionCookie(t.ctx, SESSION_COOKIE, session.token, session.expiresAt));

      expect(cookie).toMatchObject({ name: "sid", value: session.token });
      expect(cookie.attributes).toMatchObject({ httponly: true, samesite: "Lax", path: "/", "max-age": String(30 * 24 * 60 * 60) });
      expect(cookie.attributes.domain).toBeUndefined();
    });

    it("are Secure only when the app is served over https", () => {
      const expiresAt = addMs(t.clock.now(), 12 * HOUR_MS);
      const plain = parseSetCookie(sessionCookie(t.ctx, STAFF_SESSION_COOKIE, "token", expiresAt));
      const secure = parseSetCookie(sessionCookie(https(), STAFF_SESSION_COOKIE, "token", expiresAt));

      expect(plain.name).toBe("ssid");
      expect(plain.attributes.secure).toBeUndefined();
      expect(secure.attributes).toMatchObject({ secure: true, httponly: true, samesite: "Lax", "max-age": String(12 * 60 * 60) });
    });

    it("clear with Max-Age=0 and the same attributes", () => {
      const cleared = parseSetCookie(clearSessionCookie(https(), SESSION_COOKIE));

      expect(cleared).toMatchObject({ name: "sid", value: "" });
      expect(cleared.attributes).toMatchObject({ "max-age": "0", path: "/", samesite: "Lax", httponly: true, secure: true });
    });
  });
});
