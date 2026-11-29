import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { POST as magicLinkRoute } from "@/app/api/auth/magic-link/route";
import { POST as staffMagicLinkRoute } from "@/app/api/auth/staff/magic-link/route";
import { POST as staffVerifyRoute } from "@/app/api/auth/staff/verify/route";
import { POST as verifyRoute } from "@/app/api/auth/verify/route";
import { POST as resetRoute } from "@/app/api/staff/test/reset/route.staging";
import { TEST_PASSCODE_GUESS_LIMITS } from "@/lib/domain";
import { MAGIC_LINK_LIMITS, SESSION_COOKIE, STAFF_SESSION_COOKIE } from "@/server/auth";
import { DAY_MS, FakeClock, HOUR_MS } from "@/server/clock";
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
import { signedInStaff } from "./support";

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

    for (let i = MAGIC_LINK_LIMITS.perEmail.limit + 1; i < MAGIC_LINK_LIMITS.perNetwork.limit; i += 1) {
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

describe("guessing the passcode", () => {
  const PER_NETWORK = TEST_PASSCODE_GUESS_LIMITS.wrongPerNetworkPerHour;
  const APP_WIDE = TEST_PASSCODE_GUESS_LIMITS.wrongAppWidePerDay;

  /** A staff sign-in request from `ip` (none: no usable address), as Vercel reports it. */
  function askStaffFrom(ip: string | null, body: Record<string, unknown>) {
    const headers: Record<string, string> = ip ? { "x-forwarded-for": ip } : {};
    return callRoute(staffMagicLinkRoute, { path: "/api/auth/staff/magic-link", body, origin: STAGING_URL, headers });
  }

  function askRequesterFrom(ip: string, body: Record<string, unknown>) {
    return callRoute(magicLinkRoute, { path: "/api/auth/magic-link", body, origin: STAGING_URL, headers: { "x-forwarded-for": ip } });
  }

  async function signsIn(ip: string | null): Promise<boolean> {
    const res = await askStaffFrom(ip, { email: "founder@example.com", passcode: STAGING_PASSCODE });
    expect(res.status).toBe(200);
    return res.json.testSignIn !== undefined;
  }

  beforeEach(async () => {
    await makeStaff(t.ctx, { email: "founder@example.com", role: "admin" });
  });

  it("stops one IPv6 /64 rotating its addresses: after 10 wrong passcodes in an hour even the right one gets the normal answer", async () => {
    const normal = visible(await askStaffFrom("2001:db8:1:2::1", { email: "founder@example.com" }));
    for (let host = 1; host <= PER_NETWORK; host += 1) {
      const res = await askStaffFrom(`2001:db8:1:2::${host.toString(16)}`, { email: `nobody${host}@example.com`, passcode: `wrong-guess-${host}` });
      expect(visible(res)).toEqual(normal);
    }
    // Another address of the same /64 sends the right passcode: the same bytes, and no link made.
    expect(visible(await askStaffFrom("2001:db8:1:2::ff", { email: "founder@example.com", passcode: STAGING_PASSCODE }))).toEqual(normal);
    expect(await t.ctx.db.select().from(authMagicLinks)).toEqual([]);

    // Other networks are unaffected, and the /64 itself gets its passcode back an hour after its first guess.
    expect(await signsIn("2001:db8:1:3::1")).toBe(true);
    t.clock.advance(HOUR_MS - 1);
    expect(await signsIn("2001:db8:1:2::abc")).toBe(false);
    t.clock.advance(1);
    expect(await signsIn("2001:db8:1:2::abc")).toBe(true);
  });

  it("counts the 20 sign-in requests a day per network, so a /64 can't buy more guesses with more addresses", async () => {
    for (let i = 0; i < MAGIC_LINK_LIMITS.perNetwork.limit; i += 1) {
      const passcode = i < PER_NETWORK ? `wrong-${i}` : undefined;
      expect((await askStaffFrom(`2001:db8:1:2::${(i + 1).toString(16)}`, { email: `p${i}@example.com`, passcode })).status).toBe(200);
      if (i === PER_NETWORK - 1) t.clock.advance(HOUR_MS);
    }
    const refused = await askStaffFrom("2001:db8:1:2::ffff", { email: "founder@example.com", passcode: STAGING_PASSCODE });
    expect(refused.status).toBe(429);
    // A refused request's passcode was never looked at, so it wasn't counted either.
    expect(t.logger.entries.filter((entry) => entry.event === "staging_passcode_rejected")).toHaveLength(PER_NETWORK);
  });

  it("caps wrong passcodes app-wide at 100 a day, across any number of networks", async () => {
    for (let i = 0; i < APP_WIDE; i += 1) {
      await askStaffFrom(`198.51.${Math.floor(i / 200)}.${i % 200}`, { email: `guess${i}@example.com`, passcode: `guess number ${i}` });
    }
    // A network that never guessed is refused too: the right passcode gets the normal answer.
    expect(await signsIn("203.0.113.50")).toBe(false);
    expect(await signsIn(null)).toBe(false);
    t.clock.advance(DAY_MS);
    expect(await signsIn("203.0.113.50")).toBe(true);
  });

  /** How many refused passcodes were judged while their limits were still open. */
  function judgedOpen(): number {
    return t.logger.entries.filter((entry) => entry.event === "staging_passcode_rejected" && entry.fields.locked === false).length;
  }

  it("judges guesses sent all at once one after another: a burst from many networks gets no more than 100 judged", async () => {
    const burst = Array.from({ length: APP_WIDE + 50 }, (_, i) =>
      askStaffFrom(`198.51.${Math.floor(i / 200)}.${i % 200}`, { email: `guess${i}@example.com`, passcode: `guess number ${i}` }),
    );
    // The right passcode arrives with them, after the first 100 wrong ones.
    const answers = await Promise.all([...burst, askStaffFrom("203.0.113.50", { email: "founder@example.com", passcode: STAGING_PASSCODE })]);
    expect(answers.map((res) => res.text)).toEqual(answers.map(() => NORMAL_ANSWER));
    expect(await t.ctx.db.select().from(authMagicLinks)).toEqual([]);
    expect(judgedOpen()).toBe(APP_WIDE);
  });

  it("judges a burst from one network the same way: 10 judged, and the right passcode after them refused", async () => {
    const burst = Array.from({ length: 2 * PER_NETWORK - 1 }, (_, i) =>
      askStaffFrom(`2001:db8:1:2::${(i + 1).toString(16)}`, { email: `guess${i}@example.com`, passcode: `guess number ${i}` }),
    );
    const answers = await Promise.all([...burst, askStaffFrom("2001:db8:1:2::ff", { email: "founder@example.com", passcode: STAGING_PASSCODE })]);
    expect(answers.map((res) => res.json)).toEqual(answers.map(() => ({ ok: true })));
    expect(await t.ctx.db.select().from(authMagicLinks)).toEqual([]);
    expect(judgedOpen()).toBe(PER_NETWORK);
  });

  it("lets the right passcode through when it is judged before the limit fills, even inside a burst", async () => {
    const first = askStaffFrom("203.0.113.50", { email: "founder@example.com", passcode: STAGING_PASSCODE });
    const burst = Array.from({ length: PER_NETWORK + 5 }, (_, i) =>
      askStaffFrom("203.0.113.50", { email: `guess${i}@example.com`, passcode: `guess number ${i}` }),
    );
    const [right] = await Promise.all([first, ...burst]);
    expect(right!.json.testSignIn.url).toMatch(/\/staff\/verify#t=/);
    expect(judgedOpen()).toBe(PER_NETWORK);
  });

  it("starts the app-wide count afresh when STAGING_PASSCODE changes", async () => {
    for (let i = 0; i < APP_WIDE; i += 1) {
      await askStaffFrom(`198.51.${Math.floor(i / 200)}.${i % 200}`, { email: `guess${i}@example.com`, passcode: `guess number ${i}` });
    }
    expect(await signsIn("203.0.113.50")).toBe(false);

    // The next deploy has a new passcode: the guesses at the old one say nothing about it.
    const passcode = "a brand new passcode";
    const redeployed: AppContext = { ...t.ctx, config: { ...t.ctx.config, staging: { ...t.ctx.config.staging!, passcode } } };
    useContextForRoutes(redeployed);
    const res = await askStaffFrom("203.0.113.50", { email: "founder@example.com", passcode });
    expect(res.json.testSignIn.url).toMatch(/\/staff\/verify#t=/);
    // ...and a network that guessed at the old passcode starts afresh too.
    expect((await askStaffFrom("198.51.0.0", { email: "founder@example.com", passcode })).json.testSignIn.url).toMatch(/#t=/);
  });

  it("shares one count among callers without a usable IP address", async () => {
    for (let i = 0; i < PER_NETWORK; i += 1) await askStaffFrom(null, { email: `p${i}@example.com`, passcode: `wrong-${i}` });
    expect(await signsIn(null)).toBe(false);
    expect(await signsIn("203.0.113.9")).toBe(true);
  });

  it("answers byte for byte as without a passcode throughout: wrong ones, the lockout, and the right one during it", async () => {
    const ip = "203.0.113.7";
    const normalStaff = visible(await askStaffFrom(ip, { email: "founder@example.com" }));
    const normalRequester = visible(await askRequesterFrom(ip, { email: "someone@example.com" }));
    expect(normalStaff).toMatchObject({ status: 200, text: NORMAL_ANSWER });
    expect(normalRequester).toEqual(normalStaff);
    for (let i = 0; i < PER_NETWORK + 3; i += 1) {
      const ask = i % 2 ? askRequesterFrom : askStaffFrom;
      expect(visible(await ask(ip, { email: `guess${i}@example.com`, passcode: `wrong ${i}` }))).toEqual(normalStaff);
    }
    expect(visible(await askStaffFrom(ip, { email: "founder@example.com", passcode: STAGING_PASSCODE }))).toEqual(normalStaff);
    expect(visible(await askRequesterFrom(ip, { email: "someone@example.com", passcode: STAGING_PASSCODE }))).toEqual(normalRequester);
    // A locked-out request still takes the normal path: the email goes to the outbox, and the founder's
    // staff link to its job, as for the request without a passcode.
    expect((await listOutboxEmails(t.ctx)).filter((email) => email.to === "someone@example.com")).toHaveLength(2);
    expect((await t.ctx.db.select().from(jobs)).filter((job) => job.kind === "send_staff_sign_in_link")).toHaveLength(2);
    expect((await t.ctx.db.select().from(authMagicLinks)).filter((link) => link.purpose === "staff")).toEqual([]);
  });

  it("doesn't count the right passcode, an empty one, or the reset's passcode check", async () => {
    const ip = "203.0.113.7";
    for (let i = 0; i < PER_NETWORK + 2; i += 1) {
      const passcode = i % 2 ? "" : "   ";
      expect((await askStaffFrom(ip, { email: `p${i}@example.com`, passcode })).json).toEqual({ ok: true });
    }
    const { cookies } = await signedInStaff(t.ctx);
    for (let i = 0; i < PER_NETWORK + 2; i += 1) {
      const res = await callRoute(resetRoute, { path: "/api/staff/test/reset", body: { passcode: `not it ${i}` }, cookies, origin: STAGING_URL, headers: { "x-forwarded-for": ip } });
      expect(res.status).toBe(403);
    }
    expect(await signsIn(ip)).toBe(true);
    expect(t.logger.entries.map((entry) => entry.event)).not.toContain("staging_passcode_rejected");
  });

  it("logs each refused passcode and each limit that fills, with counts and scopes only", async () => {
    const ip = "203.0.113.7";
    const guesses = Array.from({ length: PER_NETWORK + 1 }, (_, i) => `secret guess ${i}`);
    for (const [i, passcode] of guesses.entries()) await askStaffFrom(ip, { email: `guess${i}@example.com`, passcode });
    await askStaffFrom(ip, { email: "founder@example.com", passcode: STAGING_PASSCODE });

    const rejected = t.logger.entries.filter((entry) => entry.event === "staging_passcode_rejected");
    expect(rejected).toHaveLength(PER_NETWORK + 2);
    expect(rejected[0]).toEqual({
      level: "warn",
      event: "staging_passcode_rejected",
      fields: { purpose: "staff", locked: false, network_remaining: PER_NETWORK - 1, app_remaining: APP_WIDE - 1 },
    });
    // The guess after the tenth, and the right passcode after it, were refused because the network was locked.
    expect(rejected.slice(PER_NETWORK).map((entry) => entry.fields.locked)).toEqual([true, true]);
    const locked = t.logger.entries.filter((entry) => entry.event === "staging_passcode_locked");
    expect(locked).toEqual([{ level: "warn", event: "staging_passcode_locked", fields: { scope: "network", limit: PER_NETWORK } }]);

    const logged = JSON.stringify(t.logger.entries);
    for (const secret of [STAGING_PASSCODE, ...guesses, ip, "founder@example.com", "guess0@example.com"]) expect(logged).not.toContain(secret);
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
