import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { NextRequest } from "next/server";
import type { ReactElement, ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { RETURN_PATH_HEADER } from "@/lib/return-path";
import { authMagicLinks } from "@/server/db/schema";
import { requestMagicLink } from "@/server/auth";
import { runDueJobs } from "@/server/jobs/runner";
import { POST as requestLink } from "@/app/api/auth/magic-link/route";
import { POST as requestStaffLink } from "@/app/api/auth/staff/magic-link/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { GET as startOAuth } from "@/app/api/auth/oauth/[provider]/route";
import { GET as googleCallback } from "@/app/api/auth/oauth/google/callback/route";
import { POST as appleCallback } from "@/app/api/auth/oauth/apple/callback/route";
import { createStagingTestContext, createTestContext, STAGING_PASSCODE, STAGING_URL, type StagingTestContext, type TestContext } from "../../helpers/context";
import { makeStaff, makeUser } from "../../helpers/fixtures";
import { callRoute, useContextForRoutes } from "../../helpers/http";
import { setCookieNamed, setCookies, signedInRequester, tokenFromEmail } from "./support";

/**
 * Decision 9, the sign-in side: every way in carries the page to come back to and checks it again.
 * The emailed link gets `?next=` before its `#t=` fragment (requester links only), the verify page
 * lands there once onboarding is done, the login page sends a signed-in requester there, and Google
 * and Apple keep it in a flow cookie. None of it changes what anyone is told, and none of it is logged.
 * The pages read cookies and headers through next/headers, stood in for here.
 */

const jar = vi.hoisted(() => new Map<string, string>());
const incoming = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined) }),
  headers: async () => incoming.headers,
}));

const { proxy } = await import("@/proxy");
const { default: ReportPage } = await import("@/app/(app)/reports/[id]/page");
const { default: LoginPage } = await import("@/app/login/page");
const { EmailSignInForm, magicLinkRequestBody } = await import("@/app/login/_components/EmailSignInForm");
const { landingAfterVerify } = await import("@/app/auth/verify/_components/VerifySignIn");

const APP = "http://localhost:3000";
const GOOGLE = { clientId: "test-client.apps.googleusercontent.com", clientSecret: "google-test-client-secret" };
const APPLE = { clientId: "com.example.feedback.web", teamId: "TEAM123456", keyId: "KEY1234567" };
const REPORT_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const DATE_ID = "0b6f6d1e-2a4b-4c8e-9a1f-1c2d3e4f5a6b";
const REPORT_PAGE = `/reports/${REPORT_ID}`;
const ALLOWED = ["/dashboard", "/dates/new", `/dates/${DATE_ID}`, "/reports", "/reports/all-time", REPORT_PAGE, "/settings"];
const INVALID_STRINGS = [
  "https://evil.example",
  "//evil.example",
  "/\\evil.example",
  "/staff",
  "/staff/test",
  "/r/abcdefghijklmnopqrstuv",
  "/api/reports",
  "/onboarding",
  "/reports/../staff",
  "/dashboard?x=1",
  "/dashboard#x",
  "/dashboard/",
  `/dates/${DATE_ID}/link`,
  `/reports/${REPORT_ID.toUpperCase()}`,
  "%2Fdashboard",
  "",
];
/** What a crafted request body could hold instead: every one is read as no `next` at all. */
const INVALID_VALUES: unknown[] = [...INVALID_STRINGS, 42, null, true, ["/dashboard"], { path: "/dashboard" }, `/reports/${"a".repeat(70)}`];

let t: TestContext;
beforeAll(async () => {
  const applePrivateKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  t = await createTestContext({
    env: {
      GOOGLE_CLIENT_ID: GOOGLE.clientId,
      GOOGLE_CLIENT_SECRET: GOOGLE.clientSecret,
      APPLE_CLIENT_ID: APPLE.clientId,
      APPLE_TEAM_ID: APPLE.teamId,
      APPLE_KEY_ID: APPLE.keyId,
      APPLE_PRIVATE_KEY: applePrivateKey,
    },
  });
});
beforeEach(async () => {
  await t.reset();
  useContextForRoutes(t.ctx);
});
afterEach(() => {
  vi.unstubAllGlobals();
  jar.clear();
  incoming.headers = new Headers();
});
afterAll(async () => {
  await t.close();
});

function postMagicLink(body: Record<string, unknown>, ip = "203.0.113.7") {
  return callRoute(requestLink, { method: "POST", path: "/api/auth/magic-link", body, headers: { "x-forwarded-for": ip } });
}

/** The i-th of many requests: its own address and network, so no rate limit drops or refuses it. */
function fresh(i: number) {
  return { email: `person${i}@example.com`, ip: `198.18.${Math.floor(i / 200)}.${i % 200}` };
}

/** The sign-in link in the newest email, as the person would tap it. */
function emailedLink(): URL {
  const match = /https?:\/\/\S+/.exec(t.email.sent.at(-1)?.text ?? "");
  if (!match) throw new Error("No link in the email");
  return new URL(match[0]);
}

/** Where a redirect() thrown by a Server Component goes (its digest is NEXT_REDIRECT;<type>;<url>;<status>;). */
async function redirectOf(rendering: Promise<unknown>): Promise<string> {
  try {
    await rendering;
  } catch (error) {
    const digest = (error as { digest?: unknown }).digest;
    if (typeof digest === "string" && digest.startsWith("NEXT_REDIRECT;")) return digest.split(";").slice(2, -2).join(";");
    throw error;
  }
  throw new Error("Expected a redirect");
}

/** Every EmailSignInForm a page renders, by its props. */
function emailForms(node: ReactNode): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  const visit = (child: ReactNode): void => {
    if (Array.isArray(child)) child.forEach(visit);
    else if (child !== null && typeof child === "object" && "props" in child) {
      const element = child as ReactElement<{ children?: ReactNode }>;
      if (element.type === EmailSignInForm) found.push(element.props as Record<string, unknown>);
      visit(element.props.children);
    }
  };
  visit(node);
  return found;
}

/** Everything logged so far, for checking that no return path got into it. */
function expectNothingLoggedAbout(...values: string[]) {
  const logged = JSON.stringify(t.logger.entries);
  for (const value of [...values, "/reports/", "%2Freports", "next="]) expect(logged).not.toContain(value);
}

describe("the emailed sign-in link", () => {
  it("carries an allowed page in its query, before the #t= fragment that holds the token", async () => {
    for (const [i, page] of ALLOWED.entries()) {
      expect((await postMagicLink({ email: fresh(i).email, next: page }, fresh(i).ip)).status).toBe(200);
      const link = emailedLink();
      expect(`${link.origin}${link.pathname}`, page).toBe(`${APP}/auth/verify`);
      expect(link.search, page).toBe(`?next=${encodeURIComponent(page)}`);
      expect(link.hash, page).toMatch(/^#t=[A-Za-z0-9_-]{20,}$/);
      expect(link.search, page).not.toContain(tokenFromEmail(t.email.sent.at(-1)));
    }
  });

  it("leaves anything else out of the link entirely", async () => {
    for (const [i, next] of INVALID_VALUES.entries()) {
      expect((await postMagicLink({ email: fresh(i).email, next }, fresh(i).ip)).status, JSON.stringify(next)).toBe(200);
      const text = t.email.sent.at(-1)!.text;
      expect(text, JSON.stringify(next)).toMatch(/^http:\/\/localhost:3000\/auth\/verify#t=[A-Za-z0-9_-]+$/m);
      expect(text, JSON.stringify(next)).not.toContain("?");
    }
  });

  it("answers exactly the same with or without next, valid or not, for an account or not, doing the same work", async () => {
    const answers: { status: number; text: string; headers: [string, string][] }[] = [];
    for (const [i, next] of [undefined, REPORT_PAGE, "/dashboard", "//evil.example", "/staff", 42, "x".repeat(65)].entries()) {
      const known = fresh(2 * i);
      const unknown = fresh(2 * i + 1);
      await makeUser(t.ctx, { email: known.email });
      for (const { email, ip } of [known, unknown]) {
        const res = await postMagicLink(next === undefined ? { email } : { email, next }, ip);
        answers.push({ status: res.status, text: res.text, headers: [...res.headers] });
      }
    }
    for (const answer of answers) expect(answer).toEqual(answers[0]);
    expect(answers[0]).toMatchObject({ status: 200, text: JSON.stringify({ ok: true }) });
    expect(answers[0]!.headers.map(([name]) => name)).not.toContain("set-cookie");
    expect(t.email.sent).toHaveLength(answers.length);
    expect(await t.ctx.db.select().from(authMagicLinks)).toHaveLength(answers.length);
  });

  it("sends a next that is too long or not a string through as no next, still within the rate limits", async () => {
    for (let i = 0; i < 20; i++) expect((await postMagicLink({ email: `p${i}@example.com`, next: i % 2 ? 7 : "/".repeat(80) }, "198.51.100.9")).status).toBe(200);
    expect((await postMagicLink({ email: "one-more@example.com", next: REPORT_PAGE }, "198.51.100.9")).status).toBe(429);
  });

  it("keeps staff links as they were, whatever the request says", async () => {
    const staff = await makeStaff(t.ctx, { email: "mod@example.com" });
    const res = await callRoute(requestStaffLink, { method: "POST", path: "/api/auth/staff/magic-link", body: { email: staff.email, next: REPORT_PAGE } });
    expect(res.json).toEqual({ ok: true });
    await runDueJobs(t.ctx);
    expect(t.email.sent.at(-1)!.text).toMatch(/^http:\/\/localhost:3000\/staff\/verify#t=[A-Za-z0-9_-]+$/m);

    await requestMagicLink(t.ctx, { email: staff.email, purpose: "staff", ip: "203.0.113.8", next: "/dashboard" });
    await runDueJobs(t.ctx);
    expect(t.email.sent.at(-1)!.text).toMatch(/^http:\/\/localhost:3000\/staff\/verify#t=[A-Za-z0-9_-]+$/m);
  });

  it("never logs the return path", async () => {
    await postMagicLink({ email: "private@example.com", next: REPORT_PAGE });
    await postMagicLink({ email: "private@example.com", next: "//evil.example" });
    expectNothingLoggedAbout(REPORT_ID, "evil.example");
  });
});

describe("the verify page", () => {
  async function verifyLink(link: URL) {
    const res = await callRoute(verify, { method: "POST", path: "/api/auth/verify", body: { token: link.hash.replace(/^#t=/, "") } });
    expect(res.status).toBe(200);
    return res.json as { ok: true; next: string };
  }

  it("lands an onboarded requester on the page the link asked for", async () => {
    await makeUser(t.ctx, { email: "sam@example.com" });
    await postMagicLink({ email: "sam@example.com", next: REPORT_PAGE });
    const link = emailedLink();

    const answer = await verifyLink(link);

    // The route is unchanged: it never sees the query, and answers with the requester's home.
    expect(answer).toEqual({ ok: true, next: "/dashboard" });
    expect(landingAfterVerify(answer.next, link.search)).toBe(REPORT_PAGE);
  });

  it("sends a new account to onboarding first, even with a page in the link", async () => {
    await postMagicLink({ email: "brand.new@example.com", next: REPORT_PAGE });
    const link = emailedLink();

    const answer = await verifyLink(link);

    expect(answer.next).toBe("/onboarding");
    expect(landingAfterVerify(answer.next, link.search)).toBe("/onboarding");
  });

  it("checks the link's next again, since anyone can edit a link, and never follows the server off the site", () => {
    for (const next of INVALID_STRINGS) expect(landingAfterVerify("/dashboard", `?next=${encodeURIComponent(next)}`), next).toBe("/dashboard");
    expect(landingAfterVerify("/dashboard", "")).toBe("/dashboard");
    expect(landingAfterVerify("/dashboard", `?next=${encodeURIComponent("/settings")}&next=//evil.example`)).toBe("/settings");
    for (const serverNext of ["//evil.example", "https://evil.example", "/\\evil.example"]) {
      expect(landingAfterVerify(serverNext, "")).toBe("/dashboard");
      expect(landingAfterVerify(serverNext, `?next=${encodeURIComponent(REPORT_PAGE)}`)).toBe(REPORT_PAGE);
    }
  });
});

describe("the login page", () => {
  const login = (next?: string | string[]) => LoginPage({ searchParams: Promise.resolve(next === undefined ? {} : { next }) });

  it("sends a signed-in requester straight to the page they asked for", async () => {
    const { cookies } = await signedInRequester(t);
    for (const [name, value] of Object.entries(cookies)) jar.set(name, value);
    for (const page of ALLOWED) expect(await redirectOf(login(page)), page).toBe(page);
  });

  it("sends a signed-in requester to the dashboard when next isn't an allowed page", async () => {
    const { cookies } = await signedInRequester(t);
    for (const [name, value] of Object.entries(cookies)) jar.set(name, value);
    for (const next of [...INVALID_STRINGS, [REPORT_PAGE, "/settings"]]) expect(await redirectOf(login(next)), JSON.stringify(next)).toBe("/dashboard");
    expect(await redirectOf(login())).toBe("/dashboard");
  });

  it("sends a signed-in requester who hasn't finished onboarding there first", async () => {
    const { cookies } = await signedInRequester(t, { onboarded: false });
    for (const [name, value] of Object.entries(cookies)) jar.set(name, value);
    expect(await redirectOf(login(REPORT_PAGE))).toBe("/onboarding");
  });

  it("hands an allowed next to the email form and to each provider's form, as its only field", async () => {
    const page = await login(REPORT_PAGE);
    expect(emailForms(page).map((props) => props.next)).toEqual([REPORT_PAGE]);

    const markup = renderToString(page);
    const providerForms = markup.match(/<form[^>]*\smethod="get"[^>]*>.*?<\/form>/g) ?? [];
    expect(providerForms.map((form) => /action="([^"]+)"/.exec(form)?.[1])).toEqual(["/api/auth/oauth/apple", "/api/auth/oauth/google"]);
    for (const form of providerForms) expect(form.match(/\sname="[^"]*"/g)).toEqual([' name="next"']);
    expect(markup.match(/<input type="hidden" name="next" value="[^"]*"\/>/g)).toEqual([
      `<input type="hidden" name="next" value="${REPORT_PAGE}"/>`,
      `<input type="hidden" name="next" value="${REPORT_PAGE}"/>`,
    ]);
  });

  it("hands nothing on when next isn't an allowed page", async () => {
    for (const next of [...INVALID_STRINGS, [REPORT_PAGE]]) {
      const page = await login(next);
      expect(emailForms(page).map((props) => props.next), JSON.stringify(next)).toEqual([undefined]);
      expect(renderToString(page), JSON.stringify(next)).not.toContain('name="next"');
    }
  });

  it("has the email form send next in its body only when there is one, so a plain sign-in sends what it always did", async () => {
    expect(magicLinkRequestBody({ email: "a@example.com", passcode: "", next: undefined })).toEqual({ email: "a@example.com" });
    expect(magicLinkRequestBody({ email: "a@example.com", passcode: "pw", next: undefined })).toEqual({ email: "a@example.com", passcode: "pw" });
    const body = magicLinkRequestBody({ email: "a@example.com", passcode: "", next: REPORT_PAGE });
    expect(body).toEqual({ email: "a@example.com", next: REPORT_PAGE });

    await postMagicLink(body);
    expect(emailedLink().searchParams.get("next")).toBe(REPORT_PAGE);
  });
});

describe("Google and Apple sign-in", () => {
  const nowSeconds = () => Math.floor(t.clock.now().getTime() / 1000);

  function fakeIdToken(claims: Record<string, unknown>): string {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    return `${part({ alg: "RS256", kid: "test" })}.${part(claims)}.c2lnbmF0dXJl`;
  }

  /** The provider's token endpoint, answering with an ID token for this flow's nonce; nothing reaches the network. */
  function providerReturns(provider: "google" | "apple", nonce: string, email: string) {
    const claims =
      provider === "google"
        ? { iss: "https://accounts.google.com", aud: GOOGLE.clientId, sub: "google-subject-1", email, email_verified: true }
        : { iss: "https://appleid.apple.com", aud: APPLE.clientId, sub: "001234.abcdef.1234", email, email_verified: "true" };
    vi.stubGlobal("fetch", async () => Response.json({ id_token: fakeIdToken({ ...claims, iat: nowSeconds(), exp: nowSeconds() + 600, nonce }) }));
  }

  async function startFlow(provider: "google" | "apple", next?: unknown) {
    const query = next === undefined ? "" : `?${new URLSearchParams({ next: String(next) })}`;
    const res = await callRoute(startOAuth, { path: `/api/auth/oauth/${provider}${query}`, params: { provider } });
    expect(res.status).toBe(303);
    const location = new URL(res.headers.get("location")!);
    const cookies = Object.fromEntries(setCookies(res.headers).map((cookie) => [cookie.name, cookie.value]));
    return { res, location, state: location.searchParams.get("state")!, nonce: location.searchParams.get("nonce")!, cookies };
  }

  function finish(provider: "google" | "apple", params: Record<string, string>, cookies: Record<string, string>) {
    return provider === "google"
      ? callRoute(googleCallback, { path: `/api/auth/oauth/google/callback?${new URLSearchParams(params)}`, cookies, origin: null })
      : callRoute(appleCallback, {
          method: "POST",
          path: "/api/auth/oauth/apple/callback",
          rawBody: new URLSearchParams(params).toString(),
          headers: { "content-type": "application/x-www-form-urlencoded" },
          origin: "https://appleid.apple.com",
          cookies,
        });
  }

  it("keeps an allowed next in a flow cookie with the same attributes as the others, and never tells the provider", async () => {
    for (const provider of ["google", "apple"] as const) {
      const { res, location, cookies } = await startFlow(provider, REPORT_PAGE);
      expect(cookies[`oauth_${provider}_next`]).toBe(REPORT_PAGE);
      const all = setCookies(res.headers);
      const next = setCookieNamed(res.headers, `oauth_${provider}_next`)!;
      expect(next.attributes).toEqual(all.find((cookie) => cookie.name === `oauth_${provider}_state`)!.attributes);
      expect(next.attributes).toMatchObject({ httponly: true, path: `/api/auth/oauth/${provider}`, "max-age": "600", samesite: provider === "apple" ? "None" : "Lax" });
      expect(location.searchParams.has("next")).toBe(false);
      expect(location.href).not.toContain(REPORT_ID);
    }
  });

  it("clears the next cookie, rather than setting one, for anything that isn't an allowed page", async () => {
    for (const next of INVALID_STRINGS) {
      const google = await startFlow("google", next);
      expect(Object.keys(google.cookies).sort(), next).toEqual(["oauth_google_next", "oauth_google_nonce", "oauth_google_state", "oauth_google_verifier"]);
      expect(google.cookies.oauth_google_next, next).toBe("");
      expect(setCookieNamed(google.res.headers, "oauth_google_next")?.attributes, next).toMatchObject({ "max-age": "0", path: "/api/auth/oauth/google" });
      const apple = await startFlow("apple", next);
      expect(Object.keys(apple.cookies).sort(), next).toEqual(["oauth_apple_next", "oauth_apple_nonce", "oauth_apple_state"]);
      expect(setCookieNamed(apple.res.headers, "oauth_apple_next")?.attributes, next).toMatchObject({ "max-age": "0", path: "/api/auth/oauth/apple" });
    }
  });

  it("lands on the dashboard when a sign-in from the plain login page follows one given up on, in the same browser", async () => {
    await makeUser(t.ctx, { email: "person@example.com" });
    for (const provider of ["google", "apple"] as const) {
      // Someone starts from their report and gives up at the provider: the browser keeps that flow's cookies.
      const abandoned = await startFlow(provider, REPORT_PAGE);
      // Within the cookies' ten minutes, someone signs in from /login with no page asked for.
      const flow = await startFlow(provider);
      const browser = { ...abandoned.cookies, ...flow.cookies };
      for (const cookie of setCookies(flow.res.headers)) if (cookie.attributes["max-age"] === "0") delete browser[cookie.name];
      expect(browser, provider).not.toHaveProperty(`oauth_${provider}_next`);
      providerReturns(provider, flow.nonce, "person@example.com");

      const res = await finish(provider, { code: "c", state: flow.state }, browser);

      expect(res.headers.get("location"), provider).toBe(`${APP}/dashboard`);
    }
  });

  it("lands an onboarded requester on the page the sign-in started from, and clears the next cookie with the others", async () => {
    for (const provider of ["google", "apple"] as const) {
      await t.reset();
      await makeUser(t.ctx, { email: "person@example.com" });
      const flow = await startFlow(provider, REPORT_PAGE);
      providerReturns(provider, flow.nonce, "person@example.com");

      const res = await finish(provider, { code: "c", state: flow.state }, flow.cookies);

      expect(res.status, provider).toBe(303);
      expect(res.headers.get("location"), provider).toBe(`${APP}${REPORT_PAGE}`);
      expect(setCookieNamed(res.headers, `oauth_${provider}_next`)?.attributes, provider).toMatchObject({ "max-age": "0", path: `/api/auth/oauth/${provider}` });
      expect(setCookieNamed(res.headers, "sid"), provider).toBeDefined();
    }
  });

  it("sends a new account to onboarding first", async () => {
    const flow = await startFlow("google", REPORT_PAGE);
    providerReturns("google", flow.nonce, "brand.new@example.com");

    const res = await finish("google", { code: "c", state: flow.state }, flow.cookies);

    expect(res.headers.get("location")).toBe(`${APP}/onboarding`);
  });

  it("checks the cookie again when it comes back: a tampered one lands on the dashboard", async () => {
    await makeUser(t.ctx, { email: "person@example.com" });
    for (const tampered of ["https://evil.example", "//evil.example", "/staff", "/api/reports", `${REPORT_PAGE}/`]) {
      const flow = await startFlow("google", REPORT_PAGE);
      providerReturns("google", flow.nonce, "person@example.com");

      const res = await finish("google", { code: "c", state: flow.state }, { ...flow.cookies, oauth_google_next: tampered });

      expect(res.headers.get("location"), tampered).toBe(`${APP}/dashboard`);
    }
  });

  it("lands on the dashboard as before when the sign-in started without a page", async () => {
    await makeUser(t.ctx, { email: "person@example.com" });
    const flow = await startFlow("google");
    providerReturns("google", flow.nonce, "person@example.com");

    expect((await finish("google", { code: "c", state: flow.state }, flow.cookies)).headers.get("location")).toBe(`${APP}/dashboard`);
  });

  it("clears the next cookie when the person cancels too, and goes back to the login page as before", async () => {
    for (const provider of ["google", "apple"] as const) {
      const flow = await startFlow(provider, REPORT_PAGE);
      const res = await finish(provider, { error: provider === "google" ? "access_denied" : "user_cancelled_authorize", state: flow.state }, flow.cookies);
      expect(res.headers.get("location")).toBe(`${APP}/login?error=cancelled`);
      expect(setCookieNamed(res.headers, `oauth_${provider}_next`)?.attributes).toMatchObject({ "max-age": "0" });
    }
  });

  it("never logs the return path", async () => {
    await makeUser(t.ctx, { email: "person@example.com" });
    const flow = await startFlow("google", REPORT_PAGE);
    providerReturns("google", flow.nonce, "person@example.com");
    await finish("google", { code: "c", state: flow.state }, flow.cookies);
    await finish("google", { code: "c", state: "wrong" }, flow.cookies);

    expectNothingLoggedAbout(REPORT_ID);
    expect(t.logger.entries).toContainEqual(expect.objectContaining({ event: "sign_in", fields: expect.objectContaining({ method: "google" }) }));
  });
});

describe("from the report-ready email back to the report", () => {
  it("takes a signed-out requester through the email sign-in and lands them on the report, every hop checking the path", async () => {
    const requester = await makeUser(t.ctx, { email: "sam@example.com" });
    // The link as src/server/reports/release.ts writes it.
    const reportUrl = `${APP}/reports/${REPORT_ID}`;

    // The visit: the proxy names the page, and the report page sends the signed-out visitor to sign in.
    const seen = proxy(new NextRequest(reportUrl));
    incoming.headers = new Headers({ [RETURN_PATH_HEADER]: seen.headers.get(`x-middleware-request-${RETURN_PATH_HEADER}`)! });
    const toLogin = new URL(await redirectOf(ReportPage({ params: Promise.resolve({ id: REPORT_ID }) })), APP);
    expect(`${toLogin.pathname}${toLogin.search}`).toBe(`/login?next=%2Freports%2F${REPORT_ID}`);

    // The login page hands the page to the email form, which sends it along with the address.
    const page = await LoginPage({ searchParams: Promise.resolve(Object.fromEntries(toLogin.searchParams)) });
    const [form] = emailForms(page);
    expect((await postMagicLink(magicLinkRequestBody({ email: requester.email, passcode: "", next: form!.next as string }))).json).toEqual({ ok: true });

    // The emailed link signs in, and the verify page lands on the report.
    const link = emailedLink();
    const answer = await callRoute(verify, { method: "POST", path: "/api/auth/verify", body: { token: link.hash.replace(/^#t=/, "") } });
    expect(landingAfterVerify(answer.json.next, link.search)).toBe(`/reports/${REPORT_ID}`);
    expectNothingLoggedAbout(REPORT_ID);
  });
});

describe("the test environment's passcode sign-in", () => {
  let staging: StagingTestContext;
  beforeAll(async () => {
    staging = await createStagingTestContext();
  });
  beforeEach(async () => {
    await staging.reset();
  });
  afterAll(async () => {
    await staging.close();
  });

  it("hands back a requester link that carries an allowed next, and a staff link that never does", async () => {
    const requester = await requestMagicLink(staging.ctx, { email: "pretend@example.com", purpose: "requester", ip: "203.0.113.9", passcode: STAGING_PASSCODE, next: REPORT_PAGE });
    expect(requester).toEqual({ url: expect.stringMatching(new RegExp(`^${STAGING_URL}/auth/verify\\?next=%2Freports%2F${REPORT_ID}#t=[A-Za-z0-9_-]+$`)) });

    const ignored = await requestMagicLink(staging.ctx, { email: "pretend@example.com", purpose: "requester", ip: "203.0.113.9", passcode: STAGING_PASSCODE, next: "/staff/test" });
    expect(ignored).toEqual({ url: expect.stringMatching(new RegExp(`^${STAGING_URL}/auth/verify#t=[A-Za-z0-9_-]+$`)) });

    await makeStaff(staging.ctx, { email: "founder@example.com" });
    const staff = await requestMagicLink(staging.ctx, { email: "founder@example.com", purpose: "staff", ip: "203.0.113.9", passcode: STAGING_PASSCODE, next: REPORT_PAGE });
    expect(staff).toEqual({ url: expect.stringMatching(new RegExp(`^${STAGING_URL}/staff/verify#t=[A-Za-z0-9_-]+$`)) });
  });
});
