import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { authSessions, userIdentities, users } from "@/server/db/schema";
import { SESSION_COOKIE } from "@/server/auth";
import { GET as startOAuth } from "@/app/api/auth/oauth/[provider]/route";
import { GET as googleCallback } from "@/app/api/auth/oauth/google/callback/route";
import { POST as appleCallback } from "@/app/api/auth/oauth/apple/callback/route";
import { GET as getAccount } from "@/app/api/account/route";
import { createTestContext, type TestContext } from "../../helpers/context";
import { makeUser } from "../../helpers/fixtures";
import { callRoute, useContextForRoutes } from "../../helpers/http";
import { setCookieNamed, setCookies } from "./support";

const GOOGLE = { clientId: "test-client.apps.googleusercontent.com", clientSecret: "google-test-client-secret" };
const APPLE = { clientId: "com.example.feedback.web", teamId: "TEAM123456", keyId: "KEY1234567" };
const APP = "http://localhost:3000";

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
  useContextForRoutes(t.ctx);
});
beforeEach(async () => {
  await t.reset();
});
afterEach(() => {
  vi.unstubAllGlobals();
  useContextForRoutes(t.ctx);
});
afterAll(async () => {
  await t.close();
});

const nowSeconds = () => Math.floor(t.clock.now().getTime() / 1000);

/** A fake ID token: real JWT shape, unsigned (tokens straight from the token endpoint aren't signature-checked). */
function fakeIdToken(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "RS256", kid: "test" })}.${part(claims)}.c2lnbmF0dXJl`;
}

/**
 * Replaces the global fetch the auth module uses for the provider's token endpoint, the same stub the
 * auth tests inject through fetchImpl. Records each call; nothing reaches the network.
 */
function stubTokenEndpoint(respond: () => Response) {
  const calls: { url: string; body: URLSearchParams }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: new URLSearchParams(String(init?.body ?? "")) });
    return respond();
  });
  return calls;
}

function returningIdToken(claims: Record<string, unknown>) {
  return stubTokenEndpoint(() => Response.json({ access_token: "provider-access-token", token_type: "Bearer", id_token: fakeIdToken(claims) }));
}

/** Runs the start route and returns what the provider and the callback would see. */
async function startFlow(provider: "google" | "apple") {
  const res = await callRoute(startOAuth, { path: `/api/auth/oauth/${provider}`, params: { provider } });
  expect(res.status).toBe(303);
  const location = new URL(res.headers.get("location")!);
  const cookies = Object.fromEntries(setCookies(res.headers).map((c) => [c.name, c.value]));
  return { res, location, state: location.searchParams.get("state")!, nonce: location.searchParams.get("nonce")!, cookies };
}

function googleClaims(nonce: string, overrides: Record<string, unknown> = {}) {
  return {
    iss: "https://accounts.google.com",
    aud: GOOGLE.clientId,
    sub: "google-subject-1",
    email: "person@example.com",
    email_verified: true,
    iat: nowSeconds(),
    exp: nowSeconds() + 3600,
    nonce,
    ...overrides,
  };
}

function appleClaims(nonce: string, overrides: Record<string, unknown> = {}) {
  return {
    iss: "https://appleid.apple.com",
    aud: APPLE.clientId,
    sub: "001234.abcdef0123456789.1234",
    email: "abc123@privaterelay.appleid.com",
    email_verified: "true",
    iat: nowSeconds(),
    exp: nowSeconds() + 600,
    nonce,
    ...overrides,
  };
}

function callGoogleCallback(query: Record<string, string>, cookies: Record<string, string>) {
  return callRoute(googleCallback, { path: `/api/auth/oauth/google/callback?${new URLSearchParams(query)}`, cookies, origin: null });
}

/** Apple's form_post: a cross-site POST from appleid.apple.com. */
function postAppleCallback(fields: Record<string, string>, cookies: Record<string, string>) {
  return callRoute(appleCallback, {
    method: "POST",
    path: "/api/auth/oauth/apple/callback",
    rawBody: new URLSearchParams(fields).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    origin: "https://appleid.apple.com",
    cookies,
  });
}

function expectFlowCookiesCleared(headers: Headers, provider: "google" | "apple") {
  const kinds = provider === "google" ? ["state", "nonce", "verifier"] : ["state", "nonce"];
  for (const kind of kinds) {
    expect(setCookieNamed(headers, `oauth_${provider}_${kind}`)?.attributes).toMatchObject({ "max-age": "0", path: `/api/auth/oauth/${provider}` });
  }
}

async function expectSignedOutRedirect(res: Awaited<ReturnType<typeof callRoute>>, code: string) {
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toBe(`${APP}/login?error=${code}`);
  expect(setCookieNamed(res.headers, SESSION_COOKIE)).toBeUndefined();
  expect(await t.ctx.db.select().from(authSessions)).toHaveLength(0);
}

describe("GET /api/auth/oauth/{provider}", () => {
  it("starts Google sign-in: a 303 to Google with state, nonce and PKCE, and the flow cookies", async () => {
    const { res, location, state, nonce, cookies } = await startFlow("google");

    expect(`${location.origin}${location.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(location.searchParams)).toMatchObject({
      response_type: "code",
      client_id: GOOGLE.clientId,
      redirect_uri: `${APP}/api/auth/oauth/google/callback`,
      scope: "openid email",
      code_challenge_method: "S256",
    });
    expect(Object.keys(cookies).sort()).toEqual(["oauth_google_next", "oauth_google_nonce", "oauth_google_state", "oauth_google_verifier"]);
    expect(cookies.oauth_google_state).toBe(state);
    expect(cookies.oauth_google_nonce).toBe(nonce);
    // No page to come back to was asked for, so any an earlier flow left is cleared.
    expect(cookies.oauth_google_next).toBe("");
    for (const cookie of setCookies(res.headers)) {
      const maxAge = cookie.name === "oauth_google_next" ? "0" : "600";
      expect(cookie.attributes).toMatchObject({ httponly: true, samesite: "Lax", path: "/api/auth/oauth/google", "max-age": maxAge });
    }
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("starts Apple sign-in with a form_post request whose cookies survive Apple's cross-site POST", async () => {
    const { res, location } = await startFlow("apple");

    expect(`${location.origin}${location.pathname}`).toBe("https://appleid.apple.com/auth/authorize");
    expect(location.searchParams.get("response_mode")).toBe("form_post");
    expect(location.searchParams.get("redirect_uri")).toBe(`${APP}/api/auth/oauth/apple/callback`);
    for (const cookie of setCookies(res.headers)) {
      expect(cookie.attributes).toMatchObject({ httponly: true, samesite: "None", secure: true, path: "/api/auth/oauth/apple" });
    }
  });

  it("is a 404 for a provider it doesn't know", async () => {
    const res = await callRoute(startOAuth, { path: "/api/auth/oauth/facebook", params: { provider: "facebook" } });

    expect(res.status).toBe(404);
    expect(res.json.error.code).toBe("not_found");
    expect(setCookies(res.headers)).toEqual([]);
  });

  it("is a 404, start and callbacks alike, for a provider that isn't configured", async () => {
    useContextForRoutes({ ...t.ctx, config: { ...t.ctx.config, oauth: { google: null, apple: null } } });
    const calls = stubTokenEndpoint(() => Response.json({}));

    const start = await callRoute(startOAuth, { path: "/api/auth/oauth/google", params: { provider: "google" } });
    const google = await callGoogleCallback({ code: "c", state: "s" }, {});
    const apple = await postAppleCallback({ code: "c", state: "s" }, {});

    for (const res of [start, google, apple]) {
      expect(res.status).toBe(404);
      expect(setCookies(res.headers)).toEqual([]);
    }
    expect(calls).toHaveLength(0);
  });
});

describe("GET /api/auth/oauth/google/callback", () => {
  it("signs a new person in: exchanges the code, sets the session cookie, clears the flow cookies and goes to onboarding", async () => {
    const flow = await startFlow("google");
    const calls = returningIdToken(googleClaims(flow.nonce, { email: "New.Person@Example.com" }));

    const res = await callGoogleCallback({ code: "auth-code-1", state: flow.state }, flow.cookies);

    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`${APP}/onboarding`);
    expectFlowCookiesCleared(res.headers, "google");
    const sid = setCookieNamed(res.headers, SESSION_COOKIE);
    expect(sid?.attributes).toEqual({ path: "/", httponly: true, samesite: "Lax", "max-age": String(30 * 24 * 60 * 60) });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://oauth2.googleapis.com/token");
    expect(calls[0]!.body.get("code")).toBe("auth-code-1");
    expect(calls[0]!.body.get("code_verifier")).toBe(flow.cookies.oauth_google_verifier);

    const me = await callRoute(getAccount, { path: "/api/account", cookies: { [SESSION_COOKIE]: sid!.value } });
    expect(me.json.user).toMatchObject({ email: "new.person@example.com", onboarded: false });
    expect(await t.ctx.db.select({ provider: userIdentities.provider }).from(userIdentities)).toEqual([{ provider: "google" }]);
  });

  it("sends an onboarded requester with the same verified email to the dashboard", async () => {
    await makeUser(t.ctx, { email: "person@example.com" });
    const flow = await startFlow("google");
    returningIdToken(googleClaims(flow.nonce));

    const res = await callGoogleCallback({ code: "c", state: flow.state }, flow.cookies);

    expect(res.headers.get("location")).toBe(`${APP}/dashboard`);
    expect(setCookieNamed(res.headers, SESSION_COOKIE)).toBeDefined();
  });

  it("goes back to the login page when the person cancels at Google, without calling Google", async () => {
    const flow = await startFlow("google");
    const calls = returningIdToken(googleClaims(flow.nonce));

    const res = await callGoogleCallback({ error: "access_denied", state: flow.state }, flow.cookies);

    await expectSignedOutRedirect(res, "cancelled");
    expectFlowCookiesCleared(res.headers, "google");
    expect(calls).toHaveLength(0);
  });

  it("goes back to the login page when the state isn't this browser's, without calling Google", async () => {
    const flow = await startFlow("google");
    const calls = returningIdToken(googleClaims(flow.nonce));

    const res = await callGoogleCallback({ code: "c", state: "someone-elses-state" }, flow.cookies);

    await expectSignedOutRedirect(res, "unauthorized");
    expectFlowCookiesCleared(res.headers, "google");
    expect(calls).toHaveLength(0);
    expect(await t.ctx.db.select().from(users)).toHaveLength(0);
  });

  it("goes back to the login page for a closed account", async () => {
    await makeUser(t.ctx, { email: "person@example.com", status: "banned" });
    const flow = await startFlow("google");
    returningIdToken(googleClaims(flow.nonce));

    await expectSignedOutRedirect(await callGoogleCallback({ code: "c", state: flow.state }, flow.cookies), "forbidden");
  });

  it("goes back to the login page when Google can't be reached", async () => {
    const flow = await startFlow("google");
    stubTokenEndpoint(() => {
      throw new TypeError("fetch failed");
    });

    await expectSignedOutRedirect(await callGoogleCallback({ code: "c", state: flow.state }, flow.cookies), "unavailable");
  });

  it("never logs the code, state, cookies or email", async () => {
    const flow = await startFlow("google");
    returningIdToken(googleClaims(flow.nonce, { email: "private@example.com" }));

    const res = await callGoogleCallback({ code: "secret-code", state: flow.state }, flow.cookies);

    const logged = JSON.stringify(t.logger.entries);
    for (const secret of ["secret-code", "private@example.com", flow.state, flow.nonce, flow.cookies.oauth_google_verifier!, setCookieNamed(res.headers, SESSION_COOKIE)!.value]) {
      expect(logged).not.toContain(secret);
    }
  });
});

describe("POST /api/auth/oauth/apple/callback", () => {
  it("accepts Apple's cross-site form post and signs the person in from the token endpoint's ID token only", async () => {
    const flow = await startFlow("apple");
    const calls = returningIdToken(appleClaims(flow.nonce));

    const res = await postAppleCallback(
      {
        code: "apple-code",
        state: flow.state,
        // Apple's front-channel fields are ignored: no name is kept, and this id_token is never trusted.
        user: JSON.stringify({ name: { firstName: "Real", lastName: "Name" }, email: "someone-else@example.com" }),
        id_token: fakeIdToken(appleClaims(flow.nonce, { email: "forged@example.com" })),
      },
      flow.cookies,
    );

    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`${APP}/onboarding`);
    expectFlowCookiesCleared(res.headers, "apple");
    expect(setCookieNamed(res.headers, SESSION_COOKIE)?.attributes).toMatchObject({ httponly: true, samesite: "Lax" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.get("code")).toBe("apple-code");

    const [user] = await t.ctx.db.select().from(users);
    expect(user).toMatchObject({ email: "abc123@privaterelay.appleid.com", authProvider: "apple", firstName: null });
  });

  it("goes back to the login page when the person cancels at Apple", async () => {
    const flow = await startFlow("apple");
    const calls = returningIdToken(appleClaims(flow.nonce));

    const res = await postAppleCallback({ error: "user_cancelled_authorize", state: flow.state }, flow.cookies);

    await expectSignedOutRedirect(res, "cancelled");
    expectFlowCookiesCleared(res.headers, "apple");
    expect(calls).toHaveLength(0);
  });

  it("refuses a forged cross-site post that doesn't carry this browser's state cookie", async () => {
    const flow = await startFlow("apple");
    const calls = returningIdToken(appleClaims(flow.nonce));

    const res = await postAppleCallback({ code: "attacker-code", state: flow.state }, {});

    await expectSignedOutRedirect(res, "unauthorized");
    expect(calls).toHaveLength(0);
    expect(await t.ctx.db.select().from(users)).toHaveLength(0);
  });

  it("refuses an oversized body", async () => {
    const res = await postAppleCallback({ code: "c", state: "s", padding: "x".repeat(20_000) }, {});

    expect(res.status).toBe(413);
  });
});
