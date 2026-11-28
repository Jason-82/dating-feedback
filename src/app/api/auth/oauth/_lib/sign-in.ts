import {
  clearOAuthCookies,
  completeOAuth,
  OAUTH_PROVIDERS,
  oauthAvailability,
  readOAuthCookies,
  SESSION_COOKIE,
  sessionCookie,
  type OAuthProvider,
} from "@/server/auth";
import type { AppContext } from "@/server/context";
import { AppError, isAppError } from "@/server/errors";
import { errorFields } from "@/server/logger";

/**
 * HTTP glue for Sign in with Google and Apple, shared by the start route and the two callbacks.
 * The flow itself (state, nonce, PKCE, the code exchange, account linking) lives in @/server/auth.
 *
 * Callbacks are browser navigations, so they always answer with a redirect, never JSON: to the
 * next page with a session cookie, or to /login?error=<code>, where <code> is "cancelled" or the
 * AppError code ("unauthorized", "forbidden", "unavailable"...); the login page maps each to fixed
 * copy. Either way the flow cookies are cleared.
 */

export interface CallbackParams {
  code: string | null;
  state: string | null;
  /** Set by the provider when the person didn't finish (Google: query string, Apple: form body). */
  error: string | null;
}

/** Provider error values that mean the person chose not to continue. */
const CANCELLED_ERRORS = new Set(["access_denied", "user_cancelled_authorize"]);

/** Apple's form post is a few KB; anything far larger isn't from Apple. */
const MAX_FORM_BYTES = 16_384;

/** The provider named in the path, if it exists and is configured; otherwise a 404. */
export function offeredProvider(ctx: AppContext, name: string): OAuthProvider {
  const provider = OAUTH_PROVIDERS.find((candidate) => candidate === name);
  if (!provider || !oauthAvailability(ctx)[provider]) throw new AppError("not_found", "This sign-in option isn't available.");
  return provider;
}

/** A 303 redirect carrying each Set-Cookie value as its own header. */
export function seeOther(location: string, setCookies: readonly string[] = []): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const cookie of setCookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}

/** Finishes a provider callback: signs the requester in, or sends them back to /login with a reason. */
export async function finishOAuthSignIn(
  ctx: AppContext,
  request: Request,
  provider: OAuthProvider,
  params: CallbackParams,
): Promise<Response> {
  const cookies = clearOAuthCookies(ctx, provider);

  if (params.error !== null) {
    const cancelled = CANCELLED_ERRORS.has(params.error);
    ctx.logger.info("oauth_not_completed", { provider, reason: cancelled ? "cancelled" : "provider_error" });
    return seeOther(loginUrl(ctx, cancelled ? "cancelled" : "unauthorized"), cookies);
  }

  try {
    const signIn = await completeOAuth(ctx, provider, {
      code: params.code,
      state: params.state,
      cookies: readOAuthCookies(request, provider),
    });
    cookies.push(sessionCookie(ctx, SESSION_COOKIE, signIn.sessionToken, signIn.sessionExpiresAt));
    return seeOther(`${ctx.config.appUrl}${signIn.next}`, cookies);
  } catch (error) {
    // Expected failures were already logged with a reason by the auth module.
    if (!isAppError(error)) ctx.logger.error("unhandled_route_error", { route: `auth.oauth.${provider}.callback`, ...errorFields(error) });
    return seeOther(loginUrl(ctx, isAppError(error) ? error.code : "internal"), cookies);
  }
}

/** Reads Apple's form_post body (application/x-www-form-urlencoded), refusing oversized bodies unread. */
export async function readFormFields(request: Request): Promise<URLSearchParams> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_FORM_BYTES) throw new AppError("payload_too_large", "Request is too large.");
  const raw = await request.text();
  if (Buffer.byteLength(raw, "utf8") > MAX_FORM_BYTES) throw new AppError("payload_too_large", "Request is too large.");
  return new URLSearchParams(raw);
}

function loginUrl(ctx: AppContext, code: string): string {
  return `${ctx.config.appUrl}/login?error=${encodeURIComponent(code)}`;
}
