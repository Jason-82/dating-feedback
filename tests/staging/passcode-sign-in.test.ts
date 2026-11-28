import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { POST as magicLinkRoute } from "@/app/api/auth/magic-link/route";
import { POST as staffMagicLinkRoute } from "@/app/api/auth/staff/magic-link/route";
import { POST as staffVerifyRoute } from "@/app/api/auth/staff/verify/route";
import { POST as verifyRoute } from "@/app/api/auth/verify/route";
import { MAGIC_LINK_LIMITS, SESSION_COOKIE, STAFF_SESSION_COOKIE } from "@/server/auth";
import { FakeClock } from "@/server/clock";
import { loadConfig } from "@/server/config";
import { createAppContext, type AppContext } from "@/server/context";
import { authMagicLinks, jobs, staffUsers } from "@/server/db/schema";
import { createMemoryEmailSender } from "@/server/email/dev";
import { listOutboxEmails } from "@/server/email/outbox";
import { createFakeLlm } from "@/server/llm/fake";
import { silentLogger } from "@/server/logger";
import { createStagingTestContext, STAGING_PASSCODE, STAGING_URL, truncateAll, type StagingTestContext } from "../helpers/context";
import { callRoute, cookiesFrom, useContextForRoutes } from "../helpers/http";
import { makeStaff } from "../helpers/fixtures";

/**
 * Signing in without email in the test environment: with STAGING_PASSCODE, the sign-in endpoints'
 * answer also carries the link. Without it (or with a wrong one, or anywhere else) the answer is
 * exactly the normal one, byte for byte, and the usual limits apply either way.
 */

const NOW = "2026-11-20T10:00:00.000Z";
const NORMAL_ANSWER = '{"ok":true}';

let t: StagingTestContext;
beforeAll(async () => {
  t = await createStagingTestContext({ now: NOW });
});
beforeEach(async () => {
  await t.reset(NOW);
  useContextForRoutes(t.ctx);
});
afterAll(async () => {
  await t.close();
});

function askRequesterLink(body: Record<string, unknown>) {
  return callRoute(magicLinkRoute, { path: "/api/auth/magic-link", body, origin: STAGING_URL });
}

function askStaffLink(body: Record<string, unknown>) {
  return callRoute(staffMagicLinkRoute, { path: "/api/auth/staff/magic-link", body, origin: STAGING_URL });
}

/** What a client can see of an answer: status, body and headers. */
function visible(res: Awaited<ReturnType<typeof callRoute>>) {
  return { status: res.status, text: res.text, headers: [...res.headers.entries()] };
}

function fragmentToken(url: string): string {
  const token = new URL(url).hash.replace(/^#t=/, "");
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  return token;
}

describe("a requester's sign-in in the test environment", () => {
  it("with the passcode, answers with the link, which signs in; the email lands in the outbox as well", async () => {
    const res = await askRequesterLink({ email: "Pretend.One@Example.com", passcode: STAGING_PASSCODE });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, testSignIn: { url: expect.stringMatching(/^https:\/\/date-feedback-test\.vercel\.app\/auth\/verify#t=/) } });
    const url: string = res.json.testSignIn.url;
    const [email] = await listOutboxEmails(t.ctx);
    expect(email).toMatchObject({ to: "pretend.one@example.com" });
    expect(email!.text).toContain(url);

    const signIn = await callRoute(verifyRoute, { path: "/api/auth/verify", body: { token: fragmentToken(url) }, origin: STAGING_URL });
    expect(signIn.status).toBe(200);
    expect(signIn.json).toEqual({ ok: true, next: "/onboarding" });
    const [cookie] = cookiesFrom(signIn.headers).raw;
    expect(cookie).toMatch(new RegExp(`^${SESSION_COOKIE}=`));
    expect(cookie).toContain("; Secure");
  });

  it("ignores surrounding spaces in the passcode, as config does in the variable", async () => {
    const res = await askRequesterLink({ email: "pretend@example.com", passcode: `  ${STAGING_PASSCODE} ` });
    expect(res.json.testSignIn.url).toContain("/auth/verify#t=");
  });

  it("without the right passcode, answers exactly as everywhere else and only emails the link", async () => {
    const normal = visible(await askRequesterLink({ email: "pretend@example.com" }));
    expect(normal).toMatchObject({ status: 200, text: NORMAL_ANSWER });
    for (const passcode of ["wrong passcode", "", STAGING_PASSCODE.slice(0, -1), `${STAGING_PASSCODE}x`, 12345678, null, { passcode: STAGING_PASSCODE }, "x".repeat(5000)]) {
      expect(visible(await askRequesterLink({ email: "pretend@example.com", passcode }))).toEqual(normal);
    }
    // Every one of those was an ordinary request: each sent its email (until the per-address limit).
    expect(await listOutboxEmails(t.ctx)).toHaveLength(MAGIC_LINK_LIMITS.perEmail.limit);
  });

  it("keeps the limits: past the per-address limit no link is made, and past the per-network limit it is refused", async () => {
    for (let i = 0; i < MAGIC_LINK_LIMITS.perEmail.limit; i += 1) {
      expect((await askRequesterLink({ email: "busy@example.com", passcode: STAGING_PASSCODE })).json.testSignIn.url).toBeTruthy();
    }
    const over = await askRequesterLink({ email: "busy@example.com", passcode: STAGING_PASSCODE });
    expect(over.json).toEqual({ ok: true, testSignIn: { url: null, reason: "email_limit" } });
    expect(await t.ctx.db.select().from(authMagicLinks)).toHaveLength(MAGIC_LINK_LIMITS.perEmail.limit);

    for (let i = MAGIC_LINK_LIMITS.perEmail.limit + 1; i < MAGIC_LINK_LIMITS.perIp.limit; i += 1) {
      await askRequesterLink({ email: `pretend-${i}@example.com`, passcode: STAGING_PASSCODE });
    }
    const refused = await askRequesterLink({ email: "one-more@example.com", passcode: STAGING_PASSCODE });
    expect(refused.status).toBe(429);
    expect(refused.json.error.code).toBe("rate_limited");
  });
});

describe("a staff sign-in in the test environment", () => {
  it("with the passcode, issues the link at once instead of queuing the email job, and it signs in", async () => {
    await makeStaff(t.ctx, { email: "founder@example.com", role: "admin" });
    const res = await askStaffLink({ email: "Founder@example.com", passcode: STAGING_PASSCODE });
    expect(res.json).toEqual({ ok: true, testSignIn: { url: expect.stringMatching(/^https:\/\/date-feedback-test\.vercel\.app\/staff\/verify#t=/) } });
    expect(await t.ctx.db.select().from(jobs)).toEqual([]);
    expect(await listOutboxEmails(t.ctx)).toEqual([]);

    const signIn = await callRoute(staffVerifyRoute, {
      path: "/api/auth/staff/verify",
      body: { token: fragmentToken(res.json.testSignIn.url) },
      origin: STAGING_URL,
    });
    expect(signIn.json).toEqual({ ok: true, next: "/staff" });
    expect(cookiesFrom(signIn.headers).raw[0]).toMatch(new RegExp(`^${STAFF_SESSION_COOKIE}=.*; Secure`));
  });

  it("with the passcode, says so when no active staff member has the address", async () => {
    const gone = await makeStaff(t.ctx, { email: "gone@example.com" });
    await t.ctx.db.update(staffUsers).set({ disabledAt: t.ctx.clock.now() }).where(eq(staffUsers.id, gone.id));
    for (const email of ["nobody@example.com", "gone@example.com"]) {
      expect((await askStaffLink({ email, passcode: STAGING_PASSCODE })).json).toEqual({ ok: true, testSignIn: { url: null, reason: "not_staff" } });
    }
    expect(await t.ctx.db.select().from(authMagicLinks)).toEqual([]);
  });

  it("without the right passcode, answers exactly the normal way and leaves the link to the job", async () => {
    await makeStaff(t.ctx, { email: "founder@example.com" });
    const normal = visible(await askStaffLink({ email: "founder@example.com" }));
    expect(normal).toMatchObject({ status: 200, text: NORMAL_ANSWER });
    expect(visible(await askStaffLink({ email: "founder@example.com", passcode: "not the passcode" }))).toEqual(normal);
    expect(visible(await askStaffLink({ email: "stranger@example.com", passcode: "not the passcode" }))).toEqual(normal);
    expect((await t.ctx.db.select().from(jobs)).map((job) => job.kind)).toEqual(["send_staff_sign_in_link", "send_staff_sign_in_link"]);
    expect(await t.ctx.db.select().from(authMagicLinks)).toEqual([]);
  });
});

describe("the passcode anywhere else", () => {
  let production: AppContext & { close(): Promise<void> };
  const PRODUCTION_URL = "https://feedback.example.com";
  beforeAll(async () => {
    const config = loadConfig({
      APP_ENV: "production",
      APP_URL: PRODUCTION_URL,
      FIELD_ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 9).toString("base64")}`,
      ANTHROPIC_API_KEY: "sk-test-never-called",
      EMAIL_PROVIDER: "resend",
      RESEND_API_KEY: "re-test-never-called",
      CRON_SECRET: "cron-test",
      DATABASE_URL: "postgres://app:pw@db.example.com:5432/app",
    });
    production = await createAppContext(
      { ...config, databaseUrl: null, pgliteDataDir: "memory://" },
      { clock: new FakeClock(NOW), llm: createFakeLlm(), email: createMemoryEmailSender(), logger: silentLogger },
    );
  });
  afterAll(async () => {
    await production.close();
  });

  it("does nothing in production: the answer is byte for byte the one without it, and staff links still go by the job", async () => {
    useContextForRoutes(production);
    try {
      await makeStaff(production, { email: "mod@example.com" });
      const ask = (route: typeof magicLinkRoute, path: string, body: Record<string, unknown>) =>
        callRoute(route, { path, body, origin: PRODUCTION_URL }).then(visible);
      const requesterNormal = await ask(magicLinkRoute, "/api/auth/magic-link", { email: "someone@example.com" });
      const staffNormal = await ask(staffMagicLinkRoute, "/api/auth/staff/magic-link", { email: "mod@example.com" });
      expect(requesterNormal).toMatchObject({ status: 200, text: NORMAL_ANSWER });
      expect(await ask(magicLinkRoute, "/api/auth/magic-link", { email: "someone@example.com", passcode: STAGING_PASSCODE })).toEqual(requesterNormal);
      expect(await ask(staffMagicLinkRoute, "/api/auth/staff/magic-link", { email: "mod@example.com", passcode: STAGING_PASSCODE })).toEqual(staffNormal);
      expect((await production.db.select().from(jobs)).filter((job) => job.kind === "send_staff_sign_in_link")).toHaveLength(2);

      // And the test environment's normal answer is the same bytes as production's.
      useContextForRoutes(t.ctx);
      expect(visible(await askRequesterLink({ email: "someone@example.com" }))).toEqual(requesterNormal);
    } finally {
      await truncateAll(production.db);
      useContextForRoutes(t.ctx);
    }
  });
});
