import { createHash, createPrivateKey, randomUUID, sign, type KeyObject } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { MagicLinkBody } from "@/lib/contracts";
import { requesterReturnPath } from "@/lib/return-path";
import type { AppConfig } from "../config";
import type { AppContext } from "../context";
import { constantTimeEqual, randomToken, SECRET_TOKEN_BYTES } from "../crypto/tokens";
import { userIdentities, users } from "../db/schema";
import { AppError } from "../errors";
import { clearCookie, serializeCookie, type CookieOptions } from "../http";
import { errorFields, type LogFields } from "../logger";
import {
  assertRequesterMaySignIn,
  cookiesAreSecure,
  findOrCreateRequesterByEmail,
  normalizeEmail,
  readRequestCookie,
  startRequesterSession,
  withTransaction,
  type RequesterSignIn,
  type UserRow,
} from "./sessions";

/**
 * Sign in with Google and Sign in with Apple: the OpenID Connect authorization code flow, written
 * with fetch and node:crypto only (no OAuth library).
 *
 * - `state` (CSRF), `nonce` (ties the ID token to this browser) and, for Google, a PKCE S256
 *   verifier are kept in 10-minute HttpOnly cookies scoped to the provider's OAuth routes. So is
 *   `next`, the requester page to land on afterwards (decision 9), when the sign-in started with an
 *   allowed one; it is checked again where it is used.
 * - Only the `email` scope (plus `openid` for Google) is requested: no name, photo or profile ever
 *   reaches us. Apple's form_post `user` field and its front-channel `id_token` are ignored.
 * - Provider tokens are used once to read the ID token and never stored.
 */

export type OAuthProvider = "google" | "apple";
export const OAUTH_PROVIDERS = ["google", "apple"] as const satisfies readonly OAuthProvider[];

/** How long a started sign-in can take before the state cookies lapse. */
export const OAUTH_COOKIE_MAX_AGE_SECONDS = 10 * 60;
const OAUTH_HTTP_TIMEOUT_MS = 10_000;
const APPLE_CLIENT_SECRET_TTL_SECONDS = 5 * 60;
const APPLE_AUDIENCE = "https://appleid.apple.com";
/** Real codes are well under 1 KB; anything longer isn't worth sending to the provider. */
const MAX_CODE_LENGTH = 2048;
const MAX_SUBJECT_LENGTH = 255;

interface ProviderEndpoints {
  displayName: string;
  authorizeUrl: string;
  tokenUrl: string;
  issuers: readonly string[];
  scope: string;
}

const PROVIDERS: Record<OAuthProvider, ProviderEndpoints> = {
  google: {
    displayName: "Google",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    issuers: ["https://accounts.google.com", "accounts.google.com"],
    scope: "openid email",
  },
  apple: {
    displayName: "Apple",
    authorizeUrl: "https://appleid.apple.com/auth/authorize",
    tokenUrl: "https://appleid.apple.com/auth/token",
    issuers: ["https://appleid.apple.com"],
    scope: "email",
  },
};

type OAuthCookieKind = "state" | "nonce" | "verifier" | "next";
const COOKIE_KINDS: Record<OAuthProvider, readonly OAuthCookieKind[]> = {
  google: ["state", "nonce", "verifier", "next"],
  apple: ["state", "nonce", "next"],
};

export interface OAuthCookieValues {
  state?: string;
  nonce?: string;
  verifier?: string;
  /** The page to land on once signed in, as the browser sent it back: check it with requesterReturnPath before use. */
  next?: string;
}

export interface OAuthCallbackInput {
  /** `code` from the provider's callback (query string for Google, form body for Apple). */
  code: string | null | undefined;
  /** `state` from the provider's callback. */
  state: string | null | undefined;
  /** The values `beginOAuth` stored; read them with `readOAuthCookies`. */
  cookies: OAuthCookieValues;
  /** Tests stub the provider's token endpoint here. */
  fetchImpl?: typeof fetch;
}

const SIGN_IN_FAILED_MESSAGE = "Sign-in didn't complete. Please try again.";

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Which sign-in buttons to show: a provider is available only when its credentials are configured. */
export function oauthAvailability(ctx: Pick<AppContext, "config">): { google: boolean; apple: boolean } {
  return { google: ctx.config.oauth.google !== null, apple: ctx.config.oauth.apple !== null };
}

/** The redirect URI registered with each provider. */
export function oauthCallbackUrl(ctx: Pick<AppContext, "config">, provider: OAuthProvider): string {
  return `${ctx.config.appUrl}/api/auth/oauth/${provider}/callback`;
}

/**
 * Starts a sign-in: where to send the browser, and the cookies that let the callback check it. `next`
 * (the start route's `?next=`) is kept only when it is an allowed requester page; anything else is
 * dropped, and the callback lands where it would have anyway.
 */
export function beginOAuth(
  ctx: AppContext,
  provider: OAuthProvider,
  options: { next?: string | null } = {},
): { redirectUrl: string; setCookies: string[] } {
  const clientId = clientIdFor(ctx, provider);
  const state = randomToken(SECRET_TOKEN_BYTES);
  const nonce = randomToken(SECRET_TOKEN_BYTES);
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: oauthCallbackUrl(ctx, provider),
    scope: PROVIDERS[provider].scope,
    state,
    nonce,
  });
  const setCookies = [oauthCookie(ctx, provider, "state", state), oauthCookie(ctx, provider, "nonce", nonce)];

  if (provider === "google") {
    const verifier = randomToken(SECRET_TOKEN_BYTES);
    params.set("code_challenge", pkceChallenge(verifier));
    params.set("code_challenge_method", "S256");
    // Ask which account to use rather than silently taking whichever is signed in (shared devices).
    params.set("prompt", "select_account");
    setCookies.push(oauthCookie(ctx, provider, "verifier", verifier));
  } else {
    // Apple requires form_post whenever a scope is requested; its callback is a cross-site POST.
    params.set("response_mode", "form_post");
  }
  const returnPath = requesterReturnPath(options.next);
  // Every flow replaces or removes the page to come back to, so a flow given up on earlier in this
  // browser can't send the next sign-in, maybe someone else's, to its page.
  setCookies.push(
    returnPath ? oauthCookie(ctx, provider, "next", returnPath) : clearCookie(oauthCookieName(provider, "next"), oauthCookieOptions(ctx, provider)),
  );
  return { redirectUrl: `${PROVIDERS[provider].authorizeUrl}?${params.toString()}`, setCookies };
}

/**
 * Finishes a sign-in: checks state, exchanges the code, checks the ID token, then finds, links or
 * creates the requester and starts a session. Every check failure gives the same safe message.
 */
export async function completeOAuth(ctx: AppContext, provider: OAuthProvider, input: OAuthCallbackInput): Promise<RequesterSignIn> {
  const clientId = clientIdFor(ctx, provider);
  const flow = checkCallback(ctx, provider, input);
  const idToken = await exchangeCodeForIdToken(ctx, provider, flow, input.fetchImpl ?? fetch);
  const identity = verifyIdTokenClaims(ctx, provider, clientId, idToken, flow.nonce);

  const outcome = await withTransaction(ctx, async (tx) => {
    const { user, created } = await resolveRequesterForIdentity(tx, provider, identity);
    return { result: await startRequesterSession(tx, user), created };
  });
  ctx.logger.info("sign_in", { method: provider, user_id: outcome.result.userId, new_account: outcome.created });
  return outcome.result;
}

/** Set-Cookie values that remove the flow cookies; send them from the callback whether it succeeded or not. */
export function clearOAuthCookies(ctx: Pick<AppContext, "config">, provider: OAuthProvider): string[] {
  return COOKIE_KINDS[provider].map((kind) => clearCookie(oauthCookieName(provider, kind), oauthCookieOptions(ctx, provider)));
}

/** Reads the flow cookies `beginOAuth` set, for `completeOAuth`. */
export function readOAuthCookies(request: Request, provider: OAuthProvider): OAuthCookieValues {
  const values: OAuthCookieValues = {};
  for (const kind of COOKIE_KINDS[provider]) {
    const value = readRequestCookie(request, oauthCookieName(provider, kind));
    if (value) values[kind] = value;
  }
  return values;
}

export function oauthCookieName(provider: OAuthProvider, kind: OAuthCookieKind): string {
  return `oauth_${provider}_${kind}`;
}

// ---------------------------------------------------------------------------
// Flow cookies
// ---------------------------------------------------------------------------

/**
 * Scoped to the provider's OAuth routes so they ride along with nothing else. Google's callback is a
 * top-level GET redirect, which Lax cookies survive. Apple's is a cross-site POST, which only
 * SameSite=None cookies survive (serializeCookie adds the Secure attribute None requires).
 */
function oauthCookieOptions(ctx: Pick<AppContext, "config">, provider: OAuthProvider): Omit<CookieOptions, "maxAgeSeconds"> {
  return {
    path: `/api/auth/oauth/${provider}`,
    sameSite: provider === "apple" ? "None" : "Lax",
    secure: cookiesAreSecure(ctx),
  };
}

function oauthCookie(ctx: Pick<AppContext, "config">, provider: OAuthProvider, kind: OAuthCookieKind, value: string): string {
  return serializeCookie(oauthCookieName(provider, kind), value, {
    ...oauthCookieOptions(ctx, provider),
    maxAgeSeconds: OAUTH_COOKIE_MAX_AGE_SECONDS,
  });
}

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

// ---------------------------------------------------------------------------
// Callback checks and the token exchange
// ---------------------------------------------------------------------------

interface CheckedFlow {
  code: string;
  nonce: string;
  verifier: string | null;
}

/** The callback must carry a code and the state this browser was given; the flow cookies must still be there. */
function checkCallback(ctx: AppContext, provider: OAuthProvider, input: OAuthCallbackInput): CheckedFlow {
  const { code, state, cookies } = input;
  if (typeof code !== "string" || code.length === 0 || code.length > MAX_CODE_LENGTH) throw rejection(ctx, provider, "code");
  if (typeof state !== "string" || !cookies.state || !constantTimeEqual(cookies.state, state)) {
    throw rejection(ctx, provider, "state");
  }
  if (!cookies.nonce) throw rejection(ctx, provider, "nonce_cookie");
  if (provider === "google" && !cookies.verifier) throw rejection(ctx, provider, "verifier_cookie");
  return { code, nonce: cookies.nonce, verifier: provider === "google" ? (cookies.verifier ?? null) : null };
}

async function exchangeCodeForIdToken(
  ctx: AppContext,
  provider: OAuthProvider,
  flow: CheckedFlow,
  fetchImpl: typeof fetch,
): Promise<string> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: flow.code,
    redirect_uri: oauthCallbackUrl(ctx, provider),
    client_id: clientIdFor(ctx, provider),
    client_secret: clientSecretFor(ctx, provider),
  });
  if (flow.verifier) body.set("code_verifier", flow.verifier);

  let response: Response;
  try {
    response = await fetchImpl(PROVIDERS[provider].tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: body.toString(),
      signal: AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS),
    });
  } catch (error) {
    ctx.logger.warn("oauth_token_request_failed", { provider, ...errorFields(error) });
    throw new AppError("unavailable", `We couldn't reach ${PROVIDERS[provider].displayName}. Please try again.`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw rejection(ctx, provider, "token_endpoint", { status: response.status });
  }
  const data: unknown = await response.json().catch(() => null);
  const idToken = isRecord(data) ? data.id_token : undefined;
  if (typeof idToken !== "string") throw rejection(ctx, provider, "no_id_token");
  return idToken;
}

interface VerifiedIdentity {
  subject: string;
  email: string;
}

/**
 * Checks the ID token's claims. Its signature is not checked: it came straight from the provider's
 * token endpoint over TLS in this request, which OpenID Connect Core 1.0 section 3.1.3.7 allows in
 * place of signature validation. That only holds for this token, never for one that came through
 * the browser (such as the id_token Apple also posts to the callback, which is ignored).
 */
function verifyIdTokenClaims(
  ctx: AppContext,
  provider: OAuthProvider,
  clientId: string,
  idToken: string,
  expectedNonce: string,
): VerifiedIdentity {
  const claims = decodeJwtPayload(idToken);
  if (!claims) throw rejection(ctx, provider, "id_token_malformed");
  if (typeof claims.iss !== "string" || !PROVIDERS[provider].issuers.includes(claims.iss)) throw rejection(ctx, provider, "iss");
  if (!audienceMatches(claims.aud, claims.azp, clientId)) throw rejection(ctx, provider, "aud");
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= ctx.clock.now().getTime()) throw rejection(ctx, provider, "exp");
  if (typeof claims.nonce !== "string" || !constantTimeEqual(claims.nonce, expectedNonce)) throw rejection(ctx, provider, "nonce");
  if (typeof claims.sub !== "string" || claims.sub.length === 0 || claims.sub.length > MAX_SUBJECT_LENGTH) {
    throw rejection(ctx, provider, "sub");
  }

  const email = typeof claims.email === "string" ? normalizeEmail(claims.email) : "";
  if (!MagicLinkBody.shape.email.safeParse(email).success || !isEmailVerified(provider, claims.email_verified)) {
    ctx.logger.warn("oauth_rejected", { provider, reason: "email_unverified" });
    throw new AppError(
      "unauthorized",
      `We need a verified email address from ${PROVIDERS[provider].displayName}. Verify it there, or sign in with an email link instead.`,
    );
  }
  return { subject: claims.sub, email };
}

/** Google sends a boolean; Apple has sent both a boolean and the string "true". */
function isEmailVerified(provider: OAuthProvider, value: unknown): boolean {
  return provider === "apple" ? value === true || value === "true" : value === true;
}

/** `aud` may be a string or an array; with several audiences, `azp` must name us (OIDC Core 3.1.3.7). */
function audienceMatches(aud: unknown, azp: unknown, clientId: string): boolean {
  if (typeof aud === "string") return aud === clientId;
  if (!Array.isArray(aud) || !aud.includes(clientId)) return false;
  return aud.length === 1 || azp === clientId;
}

function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return isRecord(payload) ? payload : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Account linking
// ---------------------------------------------------------------------------

/**
 * An identity already linked wins. Otherwise the provider's verified email decides: it joins the
 * account with that email (the same address a magic link would sign in to) or creates one. A closed
 * account is refused before anything is linked to it.
 */
async function resolveRequesterForIdentity(
  ctx: AppContext,
  provider: OAuthProvider,
  identity: VerifiedIdentity,
): Promise<{ user: UserRow; created: boolean }> {
  const linked = await findUserByIdentity(ctx, provider, identity.subject);
  if (linked) return { user: linked, created: false };

  const { user, created } = await findOrCreateRequesterByEmail(ctx, identity.email, provider);
  assertRequesterMaySignIn(user);
  await ctx.db
    .insert(userIdentities)
    .values({ id: randomUUID(), userId: user.id, provider, subject: identity.subject, createdAt: ctx.clock.now() })
    .onConflictDoNothing({ target: [userIdentities.provider, userIdentities.subject] });
  return { user, created };
}

async function findUserByIdentity(ctx: AppContext, provider: OAuthProvider, subject: string): Promise<UserRow | null> {
  const [row] = await ctx.db
    .select({ user: users })
    .from(userIdentities)
    .innerJoin(users, eq(userIdentities.userId, users.id))
    .where(and(eq(userIdentities.provider, provider), eq(userIdentities.subject, subject)))
    .limit(1);
  return row?.user ?? null;
}

// ---------------------------------------------------------------------------
// Provider credentials
// ---------------------------------------------------------------------------

type GoogleCredentials = NonNullable<AppConfig["oauth"]["google"]>;
type AppleCredentials = NonNullable<AppConfig["oauth"]["apple"]>;

function googleCredentials(ctx: Pick<AppContext, "config">): GoogleCredentials {
  const google = ctx.config.oauth.google;
  if (!google) throw notOffered();
  return google;
}

function appleCredentials(ctx: Pick<AppContext, "config">): AppleCredentials {
  const apple = ctx.config.oauth.apple;
  if (!apple) throw notOffered();
  return apple;
}

function clientIdFor(ctx: Pick<AppContext, "config">, provider: OAuthProvider): string {
  return provider === "google" ? googleCredentials(ctx).clientId : appleCredentials(ctx).clientId;
}

function clientSecretFor(ctx: AppContext, provider: OAuthProvider): string {
  return provider === "google" ? googleCredentials(ctx).clientSecret : appleClientSecret(ctx, appleCredentials(ctx));
}

/**
 * Apple's client_secret is a short-lived JWT signed (ES256) with the team's .p8 key. Minted per
 * exchange and valid for 5 minutes, so a leaked one is useless almost at once.
 */
function appleClientSecret(ctx: AppContext, apple: AppleCredentials): string {
  const key = loadAppleSigningKey(ctx, apple.privateKeyPem);
  const iat = Math.floor(ctx.clock.now().getTime() / 1000);
  const header = base64UrlJson({ alg: "ES256", kid: apple.keyId });
  const claims = base64UrlJson({
    iss: apple.teamId,
    iat,
    exp: iat + APPLE_CLIENT_SECRET_TTL_SECONDS,
    aud: APPLE_AUDIENCE,
    sub: apple.clientId,
  });
  const signingInput = `${header}.${claims}`;
  // JWS wants the raw 64-byte r||s signature, not DER.
  const signature = sign("sha256", Buffer.from(signingInput, "utf8"), { key, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${signature.toString("base64url")}`;
}

/** ES256 needs a P-256 key; a misconfigured key fails here with a safe error instead of an opaque Apple rejection. */
function loadAppleSigningKey(ctx: AppContext, pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch (error) {
    ctx.logger.error("oauth_apple_key_unusable", errorFields(error));
    throw appleUnavailable();
  }
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    ctx.logger.error("oauth_apple_key_unusable", { error_name: "WrongKeyType" });
    throw appleUnavailable();
  }
  return key;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Logs why a sign-in was refused (a fixed reason code, never a value) and returns the one safe error. */
function rejection(ctx: AppContext, provider: OAuthProvider, reason: string, extra: LogFields = {}): AppError {
  ctx.logger.warn("oauth_rejected", { provider, reason, ...extra });
  return new AppError("unauthorized", SIGN_IN_FAILED_MESSAGE);
}

function notOffered(): AppError {
  return new AppError("not_found", "This sign-in option isn't available.");
}

function appleUnavailable(): AppError {
  return new AppError("unavailable", "Sign in with Apple isn't working right now. Please use another way to sign in.");
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
