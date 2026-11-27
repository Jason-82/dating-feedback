import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { AppContext } from "@/server/context";
import { MINUTE_MS, HOUR_MS, DAY_MS } from "@/server/clock";
import { hashToken } from "@/server/crypto/tokens";
import { authMagicLinks, authSessions, staffUsers, users } from "@/server/db/schema";
import { isAppError } from "@/server/errors";
import {
  getStaffForSession,
  getUserForSession,
  MAGIC_LINK_EXPIRED_MESSAGE,
  purgeSpentMagicLinks,
  requestMagicLink,
  verifyMagicLink,
} from "@/server/auth";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeStaff, makeUser } from "../helpers/fixtures";
import { resetDatabase, tokenFromEmail } from "./helpers";

const IP = "203.0.113.7";

describe("magic links", () => {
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

  async function requestRequesterLink(email: string, ip = IP): Promise<string> {
    await requestMagicLink(t.ctx, { email, purpose: "requester", ip });
    return tokenFromEmail(t.email.sent.at(-1));
  }

  async function expectExpiredLinkError(promise: Promise<unknown>): Promise<void> {
    await expect(promise).rejects.toMatchObject({ code: "unauthorized", message: MAGIC_LINK_EXPIRED_MESSAGE });
  }

  describe("requester sign-up and sign-in", () => {
    it("signs a new requester up: request, read the link from the email, verify, and the session works", async () => {
      await requestMagicLink(t.ctx, { email: "  New.Person@Example.COM ", purpose: "requester", ip: IP });

      expect(t.email.sent).toHaveLength(1);
      const message = t.email.sent[0]!;
      expect(message).toMatchObject({ to: "new.person@example.com", tag: "magic_link" });
      expect(message.text).toContain("http://localhost:3000/auth/verify#t=");
      expect(message.text).toContain("15 minutes");
      const token = tokenFromEmail(message);

      // Only the hash is stored, and no account exists until the link is used.
      const [link] = await t.ctx.db.select().from(authMagicLinks);
      expect(link).toMatchObject({ tokenHash: hashToken(token), email: "new.person@example.com", purpose: "requester", usedAt: null });
      expect(JSON.stringify(link)).not.toContain(token);
      expect(link!.expiresAt.getTime() - t.clock.now().getTime()).toBe(15 * MINUTE_MS);
      expect(await t.ctx.db.select().from(users)).toHaveLength(0);

      const result = await verifyMagicLink(t.ctx, token, "requester");
      expect(result).toMatchObject({ kind: "requester", next: "/onboarding" });

      const [user] = await t.ctx.db.select().from(users);
      expect(user).toMatchObject({
        id: result.userId,
        email: "new.person@example.com",
        authProvider: "email",
        plan: "beta",
        status: "active",
        onboardedAt: null,
        createdAt: t.clock.now(),
      });
      expect((await getUserForSession(t.ctx, result.sessionToken))?.id).toBe(result.userId);
      expect(result.sessionExpiresAt.getTime() - t.clock.now().getTime()).toBe(30 * DAY_MS);
    });

    it("signs an existing, onboarded requester in to the same account and sends them to the dashboard", async () => {
      const existing = await makeUser(t.ctx, { email: "sam@example.com" });
      const token = await requestRequesterLink("SAM@example.com");

      const result = await verifyMagicLink(t.ctx, token, "requester");

      expect(result).toMatchObject({ kind: "requester", userId: existing.id, next: "/dashboard" });
      expect(await t.ctx.db.select().from(users)).toHaveLength(1);
    });

    it("sends a requester who never finished onboarding back to onboarding", async () => {
      await makeUser(t.ctx, { email: "half@example.com", onboarded: false });
      const token = await requestRequesterLink("half@example.com");

      expect((await verifyMagicLink(t.ctx, token, "requester")).next).toBe("/onboarding");
    });

    it("lets suspended requesters sign in", async () => {
      const suspended = await makeUser(t.ctx, { email: "paused@example.com", status: "suspended" });
      const token = await requestRequesterLink("paused@example.com");

      expect((await verifyMagicLink(t.ctx, token, "requester")).userId).toBe(suspended.id);
    });

    it("refuses banned requesters and starts no session", async () => {
      await makeUser(t.ctx, { email: "closed@example.com", status: "banned" });
      const token = await requestRequesterLink("closed@example.com");

      await expect(verifyMagicLink(t.ctx, token, "requester")).rejects.toMatchObject({
        code: "forbidden",
        message: "This account is closed.",
      });
      expect(await t.ctx.db.select().from(authSessions)).toHaveLength(0);
    });
  });

  describe("single use and expiry", () => {
    it("works once", async () => {
      const token = await requestRequesterLink("once@example.com");
      await verifyMagicLink(t.ctx, token, "requester");

      await expectExpiredLinkError(verifyMagicLink(t.ctx, token, "requester"));
    });

    it("works once even when two verifications race", async () => {
      const token = await requestRequesterLink("race@example.com");

      const results = await Promise.allSettled([
        verifyMagicLink(t.ctx, token, "requester"),
        verifyMagicLink(t.ctx, token, "requester"),
      ]);

      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(rejected?.reason).toMatchObject({ code: "unauthorized", message: MAGIC_LINK_EXPIRED_MESSAGE });
      expect(await t.ctx.db.select().from(authSessions)).toHaveLength(1);
      expect(await t.ctx.db.select().from(users)).toHaveLength(1);
    });

    it("works until 15 minutes after it was sent, and not at 15 minutes", async () => {
      const early = await requestRequesterLink("early@example.com");
      t.clock.advance(15 * MINUTE_MS - 1000);
      await expect(verifyMagicLink(t.ctx, early, "requester")).resolves.toMatchObject({ kind: "requester" });

      const late = await requestRequesterLink("late@example.com");
      t.clock.advance(15 * MINUTE_MS);
      await expectExpiredLinkError(verifyMagicLink(t.ctx, late, "requester"));
    });

    it("gives unknown and malformed tokens the same error as expired ones", async () => {
      await expectExpiredLinkError(verifyMagicLink(t.ctx, "A".repeat(43), "requester"));
      await expectExpiredLinkError(verifyMagicLink(t.ctx, "not-a-token", "requester"));
      await expectExpiredLinkError(verifyMagicLink(t.ctx, "", "staff"));
    });

    it("rejects a link verified for the wrong purpose without using it up", async () => {
      const token = await requestRequesterLink("purpose@example.com");

      await expectExpiredLinkError(verifyMagicLink(t.ctx, token, "staff"));
      await expect(verifyMagicLink(t.ctx, token, "requester")).resolves.toMatchObject({ kind: "requester" });
    });

    it("rejects a staff link verified as a requester link", async () => {
      const staff = await makeStaff(t.ctx, { email: "mod@example.com" });
      await requestMagicLink(t.ctx, { email: staff.email, purpose: "staff", ip: IP });
      const token = tokenFromEmail(t.email.sent.at(-1));

      await expectExpiredLinkError(verifyMagicLink(t.ctx, token, "requester"));
      expect(await t.ctx.db.select().from(users)).toHaveLength(0);
    });

    it("purges used and expired links, keeping live ones", async () => {
      const used = await requestRequesterLink("used@example.com");
      await verifyMagicLink(t.ctx, used, "requester");
      await requestRequesterLink("old@example.com");
      t.clock.advance(16 * MINUTE_MS);
      await requestRequesterLink("live@example.com");

      expect(await purgeSpentMagicLinks(t.ctx)).toBe(2);
      const remaining = await t.ctx.db.select({ email: authMagicLinks.email }).from(authMagicLinks);
      expect(remaining).toEqual([{ email: "live@example.com" }]);
    });
  });

  describe("no account enumeration", () => {
    it("treats known and unknown addresses the same and creates nothing until a link is used", async () => {
      await makeUser(t.ctx, { email: "known@example.com" });

      await expect(requestMagicLink(t.ctx, { email: "known@example.com", purpose: "requester", ip: IP })).resolves.toBeUndefined();
      await expect(requestMagicLink(t.ctx, { email: "unknown@example.com", purpose: "requester", ip: IP })).resolves.toBeUndefined();

      const [known, unknown] = t.email.sent.map((m) => ({ subject: m.subject, tag: m.tag, text: m.text.replace(/#t=[\w-]+/, "#t=…") }));
      expect(known).toEqual(unknown);
      expect(await t.ctx.db.select().from(users)).toHaveLength(1);
    });

    it("sends staff links only to active staff, and resolves the same way for everyone else", async () => {
      await makeStaff(t.ctx, { email: "mod@example.com" });
      const disabled = await makeStaff(t.ctx, { email: "former@example.com" });
      await t.ctx.db.update(staffUsers).set({ disabledAt: t.clock.now() }).where(eq(staffUsers.id, disabled.id));
      await makeUser(t.ctx, { email: "requester@example.com" });

      for (const email of ["nobody@example.com", "former@example.com", "requester@example.com"]) {
        await expect(requestMagicLink(t.ctx, { email, purpose: "staff", ip: IP })).resolves.toBeUndefined();
      }
      expect(t.email.sent).toHaveLength(0);
      expect(await t.ctx.db.select().from(authMagicLinks)).toHaveLength(0);

      await expect(requestMagicLink(t.ctx, { email: "MOD@example.com", purpose: "staff", ip: IP })).resolves.toBeUndefined();
      expect(t.email.sent).toHaveLength(1);
      expect(t.email.sent[0]).toMatchObject({ to: "mod@example.com", tag: "staff_magic_link" });
      expect(t.email.sent[0]!.text).toContain("http://localhost:3000/staff/verify#t=");
    });
  });

  describe("staff sign-in", () => {
    it("signs active staff in to a staff session", async () => {
      const staff = await makeStaff(t.ctx, { email: "mod@example.com" });
      await requestMagicLink(t.ctx, { email: "mod@example.com", purpose: "staff", ip: IP });

      const result = await verifyMagicLink(t.ctx, tokenFromEmail(t.email.sent[0]), "staff");

      expect(result).toMatchObject({ kind: "staff", staffId: staff.id, next: "/staff" });
      expect(result.sessionExpiresAt.getTime() - t.clock.now().getTime()).toBe(12 * HOUR_MS);
      expect((await getStaffForSession(t.ctx, result.sessionToken))?.id).toBe(staff.id);
      expect(await getUserForSession(t.ctx, result.sessionToken)).toBeNull();
      expect(await t.ctx.db.select().from(users)).toHaveLength(0);
    });

    it("refuses a staff link once that staff member has been disabled", async () => {
      const staff = await makeStaff(t.ctx, { email: "mod@example.com" });
      await requestMagicLink(t.ctx, { email: "mod@example.com", purpose: "staff", ip: IP });
      await t.ctx.db.update(staffUsers).set({ disabledAt: t.clock.now() }).where(eq(staffUsers.id, staff.id));

      await expectExpiredLinkError(verifyMagicLink(t.ctx, tokenFromEmail(t.email.sent[0]), "staff"));
      expect(await t.ctx.db.select().from(authSessions)).toHaveLength(0);
    });
  });

  describe("rate limits", () => {
    it("silently stops sending after 5 requests an hour for one address", async () => {
      for (let i = 0; i < 5; i++) {
        await requestMagicLink(t.ctx, { email: "busy@example.com", purpose: "requester", ip: `198.51.100.${i}` });
      }
      expect(t.email.sent).toHaveLength(5);

      await expect(
        requestMagicLink(t.ctx, { email: "busy@example.com", purpose: "requester", ip: "198.51.100.99" }),
      ).resolves.toBeUndefined();
      expect(t.email.sent).toHaveLength(5);
      expect(await t.ctx.db.select().from(authMagicLinks)).toHaveLength(5);

      t.clock.advance(HOUR_MS);
      await requestMagicLink(t.ctx, { email: "busy@example.com", purpose: "requester", ip: "198.51.100.99" });
      expect(t.email.sent).toHaveLength(6);
    });

    it("counts requester and staff requests for an address separately", async () => {
      await makeStaff(t.ctx, { email: "mod@example.com" });
      for (let i = 0; i < 6; i++) {
        await requestMagicLink(t.ctx, { email: "mod@example.com", purpose: "requester", ip: `198.51.100.${i}` });
      }
      expect(t.email.sent).toHaveLength(5);

      await requestMagicLink(t.ctx, { email: "mod@example.com", purpose: "staff", ip: "198.51.100.50" });
      expect(t.email.sent.at(-1)?.tag).toBe("staff_magic_link");
    });

    it("refuses an IP after 20 requests in 24 hours, with a retry time", async () => {
      for (let i = 0; i < 20; i++) {
        await requestMagicLink(t.ctx, { email: `person${i}@example.com`, purpose: i % 2 ? "requester" : "staff", ip: IP });
      }

      const refused = await requestMagicLink(t.ctx, { email: "one-more@example.com", purpose: "requester", ip: IP }).catch((e: unknown) => e);
      expect(isAppError(refused) && refused.code).toBe("rate_limited");
      const retryAfter = isAppError(refused) ? refused.details?.retryAfterSeconds : undefined;
      expect(retryAfter).toBe(24 * 60 * 60);
      expect(t.email.sent.some((m) => m.to === "one-more@example.com")).toBe(false);

      // Other addresses on other IPs are unaffected; the refused address's own allowance wasn't used.
      for (let i = 0; i < 5; i++) {
        await requestMagicLink(t.ctx, { email: "one-more@example.com", purpose: "requester", ip: `192.0.2.${i}` });
      }
      expect(t.email.sent.filter((m) => m.to === "one-more@example.com")).toHaveLength(5);

      t.clock.advance(DAY_MS);
      await expect(requestMagicLink(t.ctx, { email: "next-day@example.com", purpose: "requester", ip: IP })).resolves.toBeUndefined();
    });

    it("keeps no IP address or email in the rate limiter's keys", async () => {
      const keys: string[] = [];
      const spyCtx: AppContext = {
        ...t.ctx,
        rateLimiter: {
          hit: (key, limit, windowMs) => {
            keys.push(key);
            return t.ctx.rateLimiter.hit(key, limit, windowMs);
          },
          reset: () => t.ctx.rateLimiter.reset(),
        },
      };
      await requestMagicLink(spyCtx, { email: "private@example.com", purpose: "requester", ip: IP });

      expect(keys).toHaveLength(2);
      for (const key of keys) {
        expect(key).not.toContain(IP);
        expect(key).not.toContain("private@example.com");
        expect(key).not.toContain(hashToken(IP));
      }
    });
  });

  describe("input and delivery failures", () => {
    it("rejects an invalid address before doing anything", async () => {
      await expect(requestMagicLink(t.ctx, { email: "not an email", purpose: "requester", ip: IP })).rejects.toMatchObject({
        code: "bad_request",
      });
      expect(await t.ctx.db.select().from(authMagicLinks)).toHaveLength(0);
    });

    it("reports a failed send for requester links and discards the undelivered link", async () => {
      const failing: AppContext = {
        ...t.ctx,
        email: {
          send: async () => {
            throw new Error("provider rejected fail@example.com");
          },
        },
      };

      const error = await requestMagicLink(failing, { email: "fail@example.com", purpose: "requester", ip: IP }).catch((e: unknown) => e);

      expect(error).toMatchObject({ code: "unavailable" });
      expect(String((error as Error).message)).not.toContain("fail@example.com");
      expect(await t.ctx.db.select().from(authMagicLinks)).toHaveLength(0);
    });

    it("swallows a failed send for staff links so staff requests all look alike", async () => {
      await makeStaff(t.ctx, { email: "mod@example.com" });
      const failing: AppContext = {
        ...t.ctx,
        email: {
          send: async () => {
            throw new Error("provider down");
          },
        },
      };

      await expect(requestMagicLink(failing, { email: "mod@example.com", purpose: "staff", ip: IP })).resolves.toBeUndefined();
      expect(await t.ctx.db.select().from(authMagicLinks)).toHaveLength(0);
      expect(t.logger.entries.some((e) => e.event === "magic_link_send_failed")).toBe(true);
    });
  });

  it("never logs emails, tokens or IP addresses", async () => {
    await makeStaff(t.ctx, { email: "mod@example.com" });
    const token = await requestRequesterLink("logged@example.com");
    const result = await verifyMagicLink(t.ctx, token, "requester");
    await requestMagicLink(t.ctx, { email: "mod@example.com", purpose: "staff", ip: IP });
    const staffToken = tokenFromEmail(t.email.sent.at(-1));
    await verifyMagicLink(t.ctx, staffToken, "staff");
    await verifyMagicLink(t.ctx, token, "requester").catch(() => undefined);

    const logged = JSON.stringify(t.logger.entries);
    for (const secret of ["logged@example.com", "mod@example.com", token, staffToken, result.sessionToken, IP]) {
      expect(logged).not.toContain(secret);
    }
    // The ids and codes that make the logs useful survive the scrubber.
    expect(t.logger.entries).toContainEqual(
      expect.objectContaining({ event: "sign_in", fields: { method: "magic_link", user_id: result.userId, new_account: true } }),
    );
    expect(t.logger.entries).toContainEqual(expect.objectContaining({ event: "magic_link_sent", fields: { purpose: "staff" } }));
  });
});
