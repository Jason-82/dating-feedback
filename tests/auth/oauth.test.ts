import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import { eq } from "drizzle-orm";
import type { AppConfig } from "@/server/config";
import type { AppContext } from "@/server/context";
import { authSessions, userIdentities, users } from "@/server/db/schema";
import {
  beginOAuth,
  clearOAuthCookies,
  completeOAuth,
  getUserForSession,
  oauthAvailability,
  oauthCallbackUrl,
  readOAuthCookies,
  type OAuthCookieValues,
  type OAuthProvider,
} from "@/server/auth";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeUser } from "../helpers/fixtures";
import { cookieHeaderFrom, parseSetCookie, resetDatabase } from "./helpers";

const GOOGLE = { clientId: "test-client.apps.googleusercontent.com", clientSecret: "google-test-client-secret" };
const SIGN_IN_FAILED = { code: "unauthorized", message: "Sign-in didn't complete. Please try again." };

interface TokenCall {
  url: string;
  body: URLSearchParams;
}

/** A fake ID token: real JWT shape, unsigned (we never verify signatures on tokens from the token endpoint). */
function fakeIdToken(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "RS256", kid: "test" })}.${part(claims)}.c2lnbmF0dXJl`;
}

/** Stubs the provider's token endpoint; records each call. */
function tokenEndpoint(respond: (call: TokenCall) => Response | Promise<Response>) {
  const calls: TokenCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), body: new URLSearchParams(String(init?.body ?? "")) };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function returningIdToken(claims: Record<string, unknown>) {
  return tokenEndpoint(() => Response.json({ access_token: "provider-access-token", token_type: "Bearer", id_token: fakeIdToken(claims) }));
}

/** A browser's cookies across flows: each Set-Cookie sets its cookie, and a Max-Age of 0 removes it. */
function browserJar() {
  const jar = new Map<string, string>();
  return {
    take(setCookies: readonly string[]) {
      for (const { name, value, attributes } of setCookies.map(parseSetCookie)) {
        if (attributes["max-age"] === "0") jar.delete(name);
        else jar.set(name, value);
      }
    },
    cookies: () => new Map(jar),
    header: () => [...jar].map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("; "),
  };
}

describe("OAuth sign-in", () => {
  let t: TestContext;
  let ctx: AppContext;
  let apple: NonNullable<AppConfig["oauth"]["apple"]>;
  let applePublicKey: KeyObject;

  beforeAll(async () => {
    t = await createTestContext();
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    applePublicKey = pair.publicKey;
    apple = {
      clientId: "com.example.feedback.web",
      teamId: "TEAM123456",
      keyId: "KEY1234567",
      privateKeyPem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    };
    ctx = { ...t.ctx, config: { ...t.ctx.config, oauth: { google: GOOGLE, apple } } };
  });
  beforeEach(async () => {
    await resetDatabase(t);
  });
  afterAll(async () => {
    await t.close();
  });

  const nowSeconds = () => Math.floor(t.clock.now().getTime() / 1000);

  /** Runs beginOAuth and returns what the provider and the callback would see. */
  function startFlow(provider: OAuthProvider, context: AppContext = ctx) {
    const begun = beginOAuth(context, provider);
    const url = new URL(begun.redirectUrl);
    const callbackRequest = new Request(oauthCallbackUrl(context, provider), { headers: { cookie: cookieHeaderFrom(begun.setCookies) } });
    return {
      begun,
      url,
      state: url.searchParams.get("state")!,
      nonce: url.searchParams.get("nonce")!,
      cookies: readOAuthCookies(callbackRequest, provider),
    };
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
      aud: apple.clientId,
      sub: "001234.abcdef0123456789.1234",
      email: "abc123@privaterelay.appleid.com",
      email_verified: "true",
      is_private_email: "true",
      iat: nowSeconds(),
      exp: nowSeconds() + 600,
      nonce,
      ...overrides,
    };
  }

  async function expectNothingCreated() {
    expect(await t.ctx.db.select().from(users)).toHaveLength(0);
    expect(await t.ctx.db.select().from(userIdentities)).toHaveLength(0);
    expect(await t.ctx.db.select().from(authSessions)).toHaveLength(0);
  }

  describe("availability", () => {
    it("offers a provider only when it is configured", () => {
      expect(oauthAvailability(ctx)).toEqual({ google: true, apple: true });
      expect(oauthAvailability(t.ctx)).toEqual({ google: false, apple: false });
    });

    it("refuses to start or finish an unconfigured provider", async () => {
      expect(() => beginOAuth(t.ctx, "google")).toThrow(expect.objectContaining({ code: "not_found" }));
      await expect(completeOAuth(t.ctx, "apple", { code: "c", state: "s", cookies: {} })).rejects.toMatchObject({ code: "not_found" });
    });
  });

  describe("Google", () => {
    it("starts an authorization code request with state, nonce and PKCE S256, kept in short-lived Lax cookies", () => {
      const { begun, url, state, nonce, cookies } = startFlow("google");

      expect(`${url.origin}${url.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
      expect(Object.fromEntries(url.searchParams)).toMatchObject({
        response_type: "code",
        client_id: GOOGLE.clientId,
        redirect_uri: "http://localhost:3000/api/auth/oauth/google/callback",
        scope: "openid email",
        code_challenge_method: "S256",
      });
      expect(cookies).toEqual({ state, nonce, verifier: expect.any(String) });
      expect(url.searchParams.get("code_challenge")).toBe(createHash("sha256").update(cookies.verifier!).digest("base64url"));
      expect(url.searchParams.has("code_verifier")).toBe(false);
      expect(state).not.toBe(nonce);

      // The three flow cookies, and the page to come back to cleared, since this flow names none.
      const parsed = begun.setCookies.map(parseSetCookie);
      expect(parsed.map((c) => c.name)).toEqual(["oauth_google_state", "oauth_google_nonce", "oauth_google_verifier", "oauth_google_next"]);
      for (const { name, value, attributes } of parsed) {
        const cleared = name === "oauth_google_next";
        expect(attributes).toMatchObject({ httponly: true, samesite: "Lax", path: "/api/auth/oauth/google", "max-age": cleared ? "0" : "600" });
        if (cleared) expect(value).toBe("");
        expect(attributes.secure).toBeUndefined();
      }
    });

    it("signs a new person up: exchanges the code with the secret and verifier, creates the account and links the identity", async () => {
      const flow = startFlow("google");
      const provider = returningIdToken(googleClaims(flow.nonce, { email: "New.Person@Example.com" }));

      const result = await completeOAuth(ctx, "google", { code: "auth-code-1", state: flow.state, cookies: flow.cookies, fetchImpl: provider.fetchImpl });

      expect(result).toMatchObject({ kind: "requester", next: "/onboarding" });
      expect(provider.calls).toHaveLength(1);
      expect(provider.calls[0]!.url).toBe("https://oauth2.googleapis.com/token");
      expect(Object.fromEntries(provider.calls[0]!.body)).toEqual({
        grant_type: "authorization_code",
        code: "auth-code-1",
        redirect_uri: "http://localhost:3000/api/auth/oauth/google/callback",
        client_id: GOOGLE.clientId,
        client_secret: GOOGLE.clientSecret,
        code_verifier: flow.cookies.verifier,
      });

      const [user] = await t.ctx.db.select().from(users);
      expect(user).toMatchObject({ id: result.userId, email: "new.person@example.com", authProvider: "google", status: "active", plan: "beta" });
      expect(await t.ctx.db.select({ provider: userIdentities.provider, subject: userIdentities.subject, userId: userIdentities.userId }).from(userIdentities)).toEqual([
        { provider: "google", subject: "google-subject-1", userId: result.userId },
      ]);
      expect((await getUserForSession(t.ctx, result.sessionToken))?.id).toBe(result.userId);
    });

    it("links to an existing account with the same verified email", async () => {
      const existing = await makeUser(t.ctx, { email: "person@example.com" });
      const flow = startFlow("google");
      const provider = returningIdToken(googleClaims(flow.nonce, { email: "Person@Example.com" }));

      const result = await completeOAuth(ctx, "google", { code: "c", state: flow.state, cookies: flow.cookies, fetchImpl: provider.fetchImpl });

      expect(result).toMatchObject({ userId: existing.id, next: "/dashboard" });
      expect(await t.ctx.db.select().from(users)).toHaveLength(1);
      const [identity] = await t.ctx.db.select().from(userIdentities);
      expect(identity).toMatchObject({ userId: existing.id, provider: "google", subject: "google-subject-1" });
      const [user] = await t.ctx.db.select().from(users);
      expect(user!.authProvider).toBe("email");
    });

    it("signs a linked identity in to its account even if the provider email changed", async () => {
      const existing = await makeUser(t.ctx, { email: "old@example.com" });
      await t.ctx.db.insert(userIdentities).values({
        id: crypto.randomUUID(),
        userId: existing.id,
        provider: "google",
        subject: "google-subject-1",
        createdAt: t.clock.now(),
      });
      const flow = startFlow("google");
      const provider = returningIdToken(googleClaims(flow.nonce, { email: "renamed@example.com" }));

      const result = await completeOAuth(ctx, "google", { code: "c", state: flow.state, cookies: flow.cookies, fetchImpl: provider.fetchImpl });

      expect(result.userId).toBe(existing.id);
      expect(await t.ctx.db.select().from(users)).toHaveLength(1);
    });

    it("accepts the bare accounts.google.com issuer and a one-element audience list", async () => {
      const flow = startFlow("google");
      const provider = returningIdToken(googleClaims(flow.nonce, { iss: "accounts.google.com", aud: [GOOGLE.clientId] }));

      await expect(
        completeOAuth(ctx, "google", { code: "c", state: flow.state, cookies: flow.cookies, fetchImpl: provider.fetchImpl }),
      ).resolves.toMatchObject({ kind: "requester" });
    });

    it("rejects a state that doesn't match this browser's cookie, before calling Google", async () => {
      const flow = startFlow("google");
      const provider = returningIdToken(googleClaims(flow.nonce));

      for (const input of [
        { state: "someone-elses-state", cookies: flow.cookies },
        { state: flow.state, cookies: { ...flow.cookies, state: undefined } },
        { state: null, cookies: flow.cookies },
      ]) {
        await expect(completeOAuth(ctx, "google", { code: "c", ...input, fetchImpl: provider.fetchImpl })).rejects.toMatchObject(SIGN_IN_FAILED);
      }
      expect(provider.calls).toHaveLength(0);
      await expectNothingCreated();
    });

    it("rejects a callback whose nonce or PKCE cookie is gone, or that has no code", async () => {
      const flow = startFlow("google");
      const provider = returningIdToken(googleClaims(flow.nonce));
      const without = (key: keyof OAuthCookieValues) => ({ ...flow.cookies, [key]: undefined });

      await expect(completeOAuth(ctx, "google", { code: "c", state: flow.state, cookies: without("nonce"), fetchImpl: provider.fetchImpl })).rejects.toMatchObject(SIGN_IN_FAILED);
      await expect(completeOAuth(ctx, "google", { code: "c", state: flow.state, cookies: without("verifier"), fetchImpl: provider.fetchImpl })).rejects.toMatchObject(SIGN_IN_FAILED);
      await expect(completeOAuth(ctx, "google", { code: "", state: flow.state, cookies: flow.cookies, fetchImpl: provider.fetchImpl })).rejects.toMatchObject(SIGN_IN_FAILED);
      expect(provider.calls).toHaveLength(0);
    });

    it.each([
      ["a different nonce", { nonce: "another-browsers-nonce" }],
      ["a token for another client", { aud: "someone-else.apps.googleusercontent.com" }],
      ["several audiences without us as the authorized party", { aud: [GOOGLE.clientId, "other-client"] }],
      ["another issuer", { iss: "https://evil.example" }],
      ["an expired token", { exp: Math.floor(Date.parse("2026-11-02T14:00:00Z") / 1000) }],
      ["no subject", { sub: undefined }],
    ])("rejects an ID token with %s", async (_label, overrides) => {
      const flow = startFlow("google");
      const provider = returningIdToken(googleClaims(flow.nonce, overrides));

      await expect(
        completeOAuth(ctx, "google", { code: "c", state: flow.state, cookies: flow.cookies, fetchImpl: provider.fetchImpl }),
      ).rejects.toMatchObject(SIGN_IN_FAILED);
      await expectNothingCreated();
    });

    it("accepts several audiences when we are the authorized party", async () => {
      const flow = startFlow("google");
      const provider = returningIdToken(googleClaims(flow.nonce, { aud: [GOOGLE.clientId, "other-client"], azp: GOOGLE.clientId }));

      await expect(
        completeOAuth(ctx, "google", { code: "c", state: flow.state, cookies: flow.cookies, fetchImpl: provider.fetchImpl }),
      ).resolves.toMatchObject({ kind: "requester" });
    });

    it.each([
      ["unverified", { email_verified: false }],
      ["verified only as a string (Google sends booleans)", { email_verified: "true" }],
      ["missing", { email: undefined }],
    ])("refuses an email that is %s", async (_label, overrides) => {
      const flow = startFlow("google");
      const provider = returningIdToken(googleClaims(flow.nonce, overrides));

      await expect(
        completeOAuth(ctx, "google", { code: "c", state: flow.state, cookies: flow.cookies, fetchImpl: provider.fetchImpl }),
      ).rejects.toMatchObject({ code: "unauthorized", message: expect.stringContaining("verified email address from Google") });
      await expectNothingCreated();
    });

    it("rejects a code Google refuses, and a reply without an ID token", async () => {
      const refused = tokenEndpoint(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
      const flow = startFlow("google");
      await expect(completeOAuth(ctx, "google", { code: "used", state: flow.state, cookies: flow.cookies, fetchImpl: refused.fetchImpl })).rejects.toMatchObject(SIGN_IN_FAILED);

      const empty = tokenEndpoint(() => Response.json({ access_token: "x" }));
      await expect(completeOAuth(ctx, "google", { code: "c", state: flow.state, cookies: flow.cookies, fetchImpl: empty.fetchImpl })).rejects.toMatchObject(SIGN_IN_FAILED);

      const garbled = tokenEndpoint(() => Response.json({ id_token: "not-a-jwt" }));
      await expect(completeOAuth(ctx, "google", { code: "c", state: flow.state, cookies: flow.cookies, fetchImpl: garbled.fetchImpl })).rejects.toMatchObject(SIGN_IN_FAILED);
      await expectNothingCreated();
    });

    it("reports Google being unreachable as temporarily unavailable", async () => {
      const flow = startFlow("google");
      const down = tokenEndpoint(() => {
        throw new TypeError("fetch failed");
      });

      await expect(completeOAuth(ctx, "google", { code: "c", state: flow.state, cookies: flow.cookies, fetchImpl: down.fetchImpl })).rejects.toMatchObject({
        code: "unavailable",
      });
    });

    it("refuses a banned account without linking anything to it", async () => {
      await makeUser(t.ctx, { email: "person@example.com", status: "banned" });
      const flow = startFlow("google");
      const provider = returningIdToken(googleClaims(flow.nonce));

      await expect(
        completeOAuth(ctx, "google", { code: "c", state: flow.state, cookies: flow.cookies, fetchImpl: provider.fetchImpl }),
      ).rejects.toMatchObject({ code: "forbidden", message: "This account is closed." });
      expect(await t.ctx.db.select().from(userIdentities)).toHaveLength(0);
      expect(await t.ctx.db.select().from(authSessions)).toHaveLength(0);
    });

    it("refuses a linked identity whose account was banned", async () => {
      const banned = await makeUser(t.ctx, { email: "person@example.com", status: "banned" });
      await t.ctx.db.insert(userIdentities).values({ id: crypto.randomUUID(), userId: banned.id, provider: "google", subject: "google-subject-1", createdAt: t.clock.now() });
      const flow = startFlow("google");
      const provider = returningIdToken(googleClaims(flow.nonce));

      await expect(
        completeOAuth(ctx, "google", { code: "c", state: flow.state, cookies: flow.cookies, fetchImpl: provider.fetchImpl }),
      ).rejects.toMatchObject({ code: "forbidden" });
    });
  });

  describe("Apple", () => {
    it("starts a form_post request whose cookies survive Apple's cross-site POST (SameSite=None; Secure)", () => {
      const { begun, url, state, nonce, cookies } = startFlow("apple");

      expect(`${url.origin}${url.pathname}`).toBe("https://appleid.apple.com/auth/authorize");
      expect(Object.fromEntries(url.searchParams)).toEqual({
        response_type: "code",
        client_id: apple.clientId,
        redirect_uri: "http://localhost:3000/api/auth/oauth/apple/callback",
        scope: "email",
        state,
        nonce,
        response_mode: "form_post",
      });
      expect(cookies).toEqual({ state, nonce });
      const parsed = begun.setCookies.map(parseSetCookie);
      expect(parsed.map((c) => c.name)).toEqual(["oauth_apple_state", "oauth_apple_nonce", "oauth_apple_next"]);
      for (const { name, attributes } of parsed) {
        expect(attributes).toMatchObject({
          httponly: true,
          samesite: "None",
          secure: true,
          path: "/api/auth/oauth/apple",
          "max-age": name === "oauth_apple_next" ? "0" : "600",
        });
      }
    });

    it("exchanges the code with an ES256 client_secret JWT that verifies with the team's public key", async () => {
      const flow = startFlow("apple");
      const provider = returningIdToken(appleClaims(flow.nonce));

      const result = await completeOAuth(ctx, "apple", { code: "apple-code", state: flow.state, cookies: flow.cookies, fetchImpl: provider.fetchImpl });
      expect(result).toMatchObject({ kind: "requester", next: "/onboarding" });

      const call = provider.calls[0]!;
      expect(call.url).toBe("https://appleid.apple.com/auth/token");
      expect(call.body.get("grant_type")).toBe("authorization_code");
      expect(call.body.get("code")).toBe("apple-code");
      expect(call.body.get("client_id")).toBe(apple.clientId);
      expect(call.body.get("redirect_uri")).toBe("http://localhost:3000/api/auth/oauth/apple/callback");
      expect(call.body.has("code_verifier")).toBe(false);

      const [header, claims, signature] = call.body.get("client_secret")!.split(".");
      const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
      expect(decode(header!)).toEqual({ alg: "ES256", kid: apple.keyId });
      expect(decode(claims!)).toEqual({
        iss: apple.teamId,
        iat: nowSeconds(),
        exp: nowSeconds() + 300,
        aud: "https://appleid.apple.com",
        sub: apple.clientId,
      });
      const rawSignature = Buffer.from(signature!, "base64url");
      expect(rawSignature).toHaveLength(64);
      expect(verify("sha256", Buffer.from(`${header}.${claims}`), { key: applePublicKey, dsaEncoding: "ieee-p1363" }, rawSignature)).toBe(true);

      const [user] = await t.ctx.db.select().from(users);
      expect(user).toMatchObject({ email: "abc123@privaterelay.appleid.com", authProvider: "apple" });
    });

    it("accepts email_verified as a boolean too", async () => {
      const flow = startFlow("apple");
      const provider = returningIdToken(appleClaims(flow.nonce, { email_verified: true }));

      await expect(
        completeOAuth(ctx, "apple", { code: "c", state: flow.state, cookies: flow.cookies, fetchImpl: provider.fetchImpl }),
      ).resolves.toMatchObject({ kind: "requester" });
    });

    it.each([
      ["email_verified false", { email_verified: false }, "verified email address from Apple"],
      ["email_verified \"false\"", { email_verified: "false" }, "verified email address from Apple"],
      ["an audience of another app", { aud: "com.example.other" }, "didn't complete"],
      ["Google as the issuer", { iss: "https://accounts.google.com" }, "didn't complete"],
      ["an expired token", { exp: nowSecondsAt("2026-11-02T14:59:59Z") }, "didn't complete"],
      ["a different nonce", { nonce: "nope" }, "didn't complete"],
    ])("rejects an ID token with %s", async (_label, overrides, message) => {
      const flow = startFlow("apple");
      const provider = returningIdToken(appleClaims(flow.nonce, overrides));

      await expect(
        completeOAuth(ctx, "apple", { code: "c", state: flow.state, cookies: flow.cookies, fetchImpl: provider.fetchImpl }),
      ).rejects.toMatchObject({ code: "unauthorized", message: expect.stringContaining(message) });
      await expectNothingCreated();
    });

    it("rejects a state mismatch before calling Apple", async () => {
      const flow = startFlow("apple");
      const provider = returningIdToken(appleClaims(flow.nonce));

      await expect(
        completeOAuth(ctx, "apple", { code: "c", state: `${flow.state}x`, cookies: flow.cookies, fetchImpl: provider.fetchImpl }),
      ).rejects.toMatchObject(SIGN_IN_FAILED);
      expect(provider.calls).toHaveLength(0);
    });

    it("fails safely when the configured Apple key is unusable", async () => {
      const broken: AppContext = { ...ctx, config: { ...ctx.config, oauth: { google: null, apple: { ...apple, privateKeyPem: "not a key" } } } };
      const flow = startFlow("apple", broken);
      const provider = returningIdToken(appleClaims(flow.nonce));

      await expect(
        completeOAuth(broken, "apple", { code: "c", state: flow.state, cookies: flow.cookies, fetchImpl: provider.fetchImpl }),
      ).rejects.toMatchObject({ code: "unavailable" });
      expect(provider.calls).toHaveLength(0);
    });
  });

  describe("clearing flow cookies", () => {
    it("expires each flow cookie with the attributes it was set with", () => {
      const google = clearOAuthCookies(ctx, "google").map(parseSetCookie);
      expect(google.map((c) => c.name)).toEqual(["oauth_google_state", "oauth_google_nonce", "oauth_google_verifier", "oauth_google_next"]);
      for (const cookie of google) expect(cookie.attributes).toMatchObject({ "max-age": "0", path: "/api/auth/oauth/google", samesite: "Lax" });

      const appleCookies = clearOAuthCookies(ctx, "apple").map(parseSetCookie);
      expect(appleCookies.map((c) => c.name)).toEqual(["oauth_apple_state", "oauth_apple_nonce", "oauth_apple_next"]);
      for (const cookie of appleCookies) {
        expect(cookie.attributes).toMatchObject({ "max-age": "0", path: "/api/auth/oauth/apple", samesite: "None", secure: true });
      }
    });

    it("expires the next cookie along with the others, so a finished sign-in leaves none behind", () => {
      for (const provider of ["google", "apple"] as const) {
        const cleared = clearOAuthCookies(ctx, provider).map(parseSetCookie);
        expect(cleared.find((c) => c.name === `oauth_${provider}_next`)).toMatchObject({ value: "", attributes: { "max-age": "0" } });
      }
    });

    it("makes the Google cookies Secure when the app is served over https", () => {
      const https: AppContext = { ...ctx, config: { ...ctx.config, appUrl: "https://feedback.example" } };
      const { url, begun } = startFlow("google", https);

      expect(url.searchParams.get("redirect_uri")).toBe("https://feedback.example/api/auth/oauth/google/callback");
      for (const header of begun.setCookies) expect(parseSetCookie(header).attributes.secure).toBe(true);
    });
  });

  describe("the page to land on (decision 9)", () => {
    const REPORT_PAGE = "/reports/7c9e6679-7425-40de-944b-e07fc1f90ae7";

    it("keeps an allowed requester page in one more flow cookie, set like the others, and reads it back", () => {
      for (const provider of ["google", "apple"] as const) {
        const begun = beginOAuth(ctx, provider, { next: REPORT_PAGE });
        const parsed = begun.setCookies.map(parseSetCookie);
        expect(parsed.map((c) => c.name)).toEqual(
          provider === "google"
            ? ["oauth_google_state", "oauth_google_nonce", "oauth_google_verifier", "oauth_google_next"]
            : ["oauth_apple_state", "oauth_apple_nonce", "oauth_apple_next"],
        );
        const next = parsed.find((c) => c.name === `oauth_${provider}_next`)!;
        expect(next.value).toBe(REPORT_PAGE);
        expect(next.attributes).toEqual(parsed[0]!.attributes);
        // The provider never sees it.
        expect(new URL(begun.redirectUrl).searchParams.has("next")).toBe(false);
        expect(begun.redirectUrl).not.toContain(encodeURIComponent(REPORT_PAGE));
        expect(begun.redirectUrl).not.toContain(REPORT_PAGE);

        const callbackRequest = new Request(oauthCallbackUrl(ctx, provider), { headers: { cookie: cookieHeaderFrom(begun.setCookies) } });
        expect(readOAuthCookies(callbackRequest, provider).next).toBe(REPORT_PAGE);
      }
    });

    it("clears the next cookie, rather than setting one, for anything that isn't an allowed requester page", () => {
      for (const next of [undefined, null, "", "//evil.example", "https://evil.example", "/staff", "/api/reports", "/onboarding", `${REPORT_PAGE}/`, "/dashboard?x=1"]) {
        for (const provider of ["google", "apple"] as const) {
          const parsed = beginOAuth(ctx, provider, { next }).setCookies.map(parseSetCookie);
          const cookie = parsed.filter((c) => c.name === `oauth_${provider}_next`);
          expect(cookie, `${provider} ${String(next)}`).toEqual([
            { name: `oauth_${provider}_next`, value: "", attributes: { ...parsed[0]!.attributes, "max-age": "0" } },
          ]);
        }
      }
    });

    it("replaces an earlier flow's page, so a sign-in given up on can't send the next one, in the same browser, to its page", () => {
      for (const provider of ["google", "apple"] as const) {
        // One person starts from their report and gives up at the provider; the browser keeps that flow's cookies.
        const jar = browserJar();
        jar.take(beginOAuth(ctx, provider, { next: REPORT_PAGE }).setCookies);
        expect(jar.cookies().get(`oauth_${provider}_next`), provider).toBe(REPORT_PAGE);
        // Minutes later someone signs in from the plain login page.
        const begun = beginOAuth(ctx, provider);
        jar.take(begun.setCookies);
        expect(jar.cookies().has(`oauth_${provider}_next`), provider).toBe(false);
        const callbackRequest = new Request(oauthCallbackUrl(ctx, provider), { headers: { cookie: jar.header() } });
        expect(readOAuthCookies(callbackRequest, provider).next, provider).toBeUndefined();
      }
    });

    it("leaves completeOAuth as it was: it answers with the requester's home whatever the cookie holds, and the callback decides", async () => {
      await makeUser(t.ctx, { email: "person@example.com" });
      const begun = beginOAuth(ctx, "google", { next: REPORT_PAGE });
      const url = new URL(begun.redirectUrl);
      const cookies = readOAuthCookies(new Request(oauthCallbackUrl(ctx, "google"), { headers: { cookie: cookieHeaderFrom(begun.setCookies) } }), "google");
      const provider = returningIdToken(googleClaims(url.searchParams.get("nonce")!));

      const result = await completeOAuth(ctx, "google", { code: "c", state: url.searchParams.get("state")!, cookies, fetchImpl: provider.fetchImpl });

      expect(cookies.next).toBe(REPORT_PAGE);
      expect(result).toMatchObject({ kind: "requester", next: "/dashboard" });
    });
  });

  it("never logs codes, tokens, state, nonces or emails", async () => {
    const flow = startFlow("google");
    const provider = returningIdToken(googleClaims(flow.nonce, { email: "private@example.com" }));
    const result = await completeOAuth(ctx, "google", { code: "secret-code", state: flow.state, cookies: flow.cookies, fetchImpl: provider.fetchImpl });
    await completeOAuth(ctx, "google", { code: "secret-code", state: "bad-state", cookies: flow.cookies, fetchImpl: provider.fetchImpl }).catch(() => undefined);

    const logged = JSON.stringify(t.logger.entries);
    for (const secret of ["secret-code", "private@example.com", flow.state, flow.nonce, flow.cookies.verifier!, result.sessionToken, "bad-state"]) {
      expect(logged).not.toContain(secret);
    }
    expect(t.logger.entries).toContainEqual(
      expect.objectContaining({ event: "sign_in", fields: { method: "google", user_id: result.userId, new_account: true } }),
    );
    expect(t.logger.entries).toContainEqual(expect.objectContaining({ event: "oauth_rejected", fields: { provider: "google", reason: "state" } }));
    expect(await t.ctx.db.select().from(users).where(eq(users.email, "private@example.com"))).toHaveLength(1);
  });
});

function nowSecondsAt(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}
