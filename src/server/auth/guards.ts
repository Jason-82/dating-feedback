import type { AppContext } from "../context";
import { AppError } from "../errors";
import {
  clearSessionCookie,
  getStaffForSession,
  peekRequesterSession,
  readRequestCookie,
  revokeSession,
  SESSION_COOKIE,
  sessionCookie,
  STAFF_SESSION_COOKIE,
  validateRequesterSession,
  type RequesterSession,
  type SessionCookieName,
  type StaffRow,
  type UserRow,
} from "./sessions";

/**
 * Request guards for route handlers. Requester and staff sessions use different cookies, so a
 * requester session can never open the moderation console and a staff session never acts as a requester.
 *
 * Only requireRequesterSession slides a requester session, because it hands back the renewed
 * cookie for the route to send. The other requester guards just read the session: a session
 * slid without its cookie outlives the browser's copy, which then signs an active requester out
 * at the old 30-day mark (and a later keep-alive sees nothing left to renew).
 */

export interface RequireRequesterOptions {
  /** Require finished onboarding (18+, first name, pronoun). Defaults to true; only onboarding and account routes pass false. */
  onboarded?: boolean;
}

/** The signed-in requester, or null. Banned accounts read as signed out. Never renews the session. */
export async function getRequester(ctx: AppContext, request: Request): Promise<UserRow | null> {
  return peekRequesterSession(ctx, readRequestCookie(request, SESSION_COOKIE));
}

/**
 * The signed-in requester, or an error: unauthorized without a session, forbidden (reason
 * onboarding_required) before onboarding unless `onboarded: false`. Suspended requesters pass:
 * they keep access to their own data, and link creation checks the status itself. Never renews
 * the session (these routes send no cookie); the app's keep-alive call does that.
 */
export async function requireRequester(
  ctx: AppContext,
  request: Request,
  options: RequireRequesterOptions = { onboarded: true },
): Promise<UserRow> {
  return (await signedInRequester(ctx, request, options, { renew: false })).session.user;
}

/**
 * `requireRequester` that also renews the sliding session, with the Set-Cookie value to send. The
 * cookie is always returned, with the server-side expiry, so a browser cookie that fell out of step
 * (any read that slid the session without sending a cookie) is put right on the app's next load.
 * Call it only from GET /api/account, which the app calls on every load (SessionKeepAlive) and which
 * always sends the cookie.
 */
export async function requireRequesterSession(
  ctx: AppContext,
  request: Request,
  options: RequireRequesterOptions = { onboarded: true },
): Promise<{ user: UserRow; cookie: string }> {
  const { token, session } = await signedInRequester(ctx, request, options, { renew: true });
  return { user: session.user, cookie: sessionCookie(ctx, SESSION_COOKIE, token, session.expiresAt) };
}

/** The signed-in staff member, or null. Disabled staff read as signed out. */
export async function getStaff(ctx: AppContext, request: Request): Promise<StaffRow | null> {
  return getStaffForSession(ctx, readRequestCookie(request, STAFF_SESSION_COOKIE));
}

/** The signed-in staff member, or an unauthorized error. */
export async function requireStaff(ctx: AppContext, request: Request): Promise<StaffRow> {
  const staff = await getStaff(ctx, request);
  if (!staff) throw signInRequired();
  return staff;
}

/**
 * Ends the session in the request's cookie (if any) and returns the Set-Cookie value that clears it.
 * Safe to call when already signed out.
 */
export async function signOut(ctx: AppContext, request: Request, cookieName: SessionCookieName): Promise<string> {
  await revokeSession(ctx, readRequestCookie(request, cookieName));
  return clearSessionCookie(ctx, cookieName);
}

async function signedInRequester(
  ctx: AppContext,
  request: Request,
  options: RequireRequesterOptions,
  lookup: { renew: boolean },
): Promise<{ token: string; session: RequesterSession }> {
  const token = readRequestCookie(request, SESSION_COOKIE);
  const session = await validateRequesterSession(ctx, token, lookup);
  if (!session || !token) throw signInRequired();
  if ((options.onboarded ?? true) && session.user.onboardedAt === null) {
    throw new AppError("forbidden", "Finish setting up your account first.", { reason: "onboarding_required" });
  }
  return { token, session };
}

function signInRequired(): AppError {
  return new AppError("unauthorized", "Please sign in.");
}
