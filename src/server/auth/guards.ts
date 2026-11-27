import type { AppContext } from "../context";
import { AppError } from "../errors";
import {
  clearSessionCookie,
  getStaffForSession,
  readRequestCookie,
  revokeSession,
  SESSION_COOKIE,
  sessionCookie,
  STAFF_SESSION_COOKIE,
  validateRequesterSession,
  type SessionCookieName,
  type StaffRow,
  type UserRow,
} from "./sessions";

/**
 * Request guards for route handlers. Requester and staff sessions use different cookies, so a
 * requester session can never open the moderation console and a staff session never acts as a requester.
 */

export interface RequireRequesterOptions {
  /** Require finished onboarding (18+, first name, pronoun). Defaults to true; only onboarding and account routes pass false. */
  onboarded?: boolean;
}

/** The signed-in requester, or null. Banned accounts read as signed out. */
export async function getRequester(ctx: AppContext, request: Request): Promise<UserRow | null> {
  return (await validateRequesterSession(ctx, readRequestCookie(request, SESSION_COOKIE)))?.user ?? null;
}

/**
 * The signed-in requester, or an error: unauthorized without a session, forbidden (reason
 * onboarding_required) before onboarding unless `onboarded: false`. Suspended requesters pass:
 * they keep access to their own data, and link creation checks the status itself.
 */
export async function requireRequester(
  ctx: AppContext,
  request: Request,
  options: RequireRequesterOptions = { onboarded: true },
): Promise<UserRow> {
  return (await requireRequesterSession(ctx, request, options)).user;
}

/**
 * `requireRequester`, plus the Set-Cookie value to send when this request renewed the sliding
 * session (null otherwise). Without it the browser drops the cookie 30 days after sign-in however
 * active the requester is, so at least one route the app calls on every load should send it.
 */
export async function requireRequesterSession(
  ctx: AppContext,
  request: Request,
  options: RequireRequesterOptions = { onboarded: true },
): Promise<{ user: UserRow; refreshedCookie: string | null }> {
  const token = readRequestCookie(request, SESSION_COOKIE);
  const session = await validateRequesterSession(ctx, token);
  if (!session || !token) throw signInRequired();
  if ((options.onboarded ?? true) && session.user.onboardedAt === null) {
    throw new AppError("forbidden", "Finish setting up your account first.", { reason: "onboarding_required" });
  }
  return {
    user: session.user,
    refreshedCookie: session.renewed ? sessionCookie(ctx, SESSION_COOKIE, token, session.expiresAt) : null,
  };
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

function signInRequired(): AppError {
  return new AppError("unauthorized", "Please sign in.");
}
