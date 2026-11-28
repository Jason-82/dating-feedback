/**
 * Authentication: email magic links, Google and Apple sign-in, requester and staff sessions, and
 * the request guards route handlers use. Import from "@/server/auth".
 */
export {
  MAGIC_LINK_EXPIRED_MESSAGE,
  MAGIC_LINK_LIMITS,
  MAGIC_LINK_TTL_MINUTES,
  purgeSpentMagicLinks,
  requestMagicLink,
  verifyMagicLink,
  type MagicLinkPurpose,
} from "./magic-link";

export {
  ACCOUNT_CLOSED_MESSAGE,
  clearSessionCookie,
  createSession,
  getStaffForSession,
  getUserForSession,
  normalizeEmail,
  purgeExpiredSessions,
  revokeAllSessionsForStaff,
  revokeAllSessionsForUser,
  revokeSession,
  SESSION_COOKIE,
  SESSION_TIMING,
  sessionCookie,
  STAFF_SESSION_COOKIE,
  validateRequesterSession,
  peekRequesterSession,
  type CreatedSession,
  type RequesterSession,
  type RequesterSignIn,
  type SessionCookieName,
  type SessionSubject,
  type SignInResult,
  type StaffRow,
  type StaffSignIn,
  type UserRow,
} from "./sessions";

export {
  beginOAuth,
  clearOAuthCookies,
  completeOAuth,
  OAUTH_COOKIE_MAX_AGE_SECONDS,
  OAUTH_PROVIDERS,
  oauthAvailability,
  oauthCallbackUrl,
  oauthCookieName,
  readOAuthCookies,
  type OAuthCallbackInput,
  type OAuthCookieValues,
  type OAuthProvider,
} from "./oauth";

export {
  getRequester,
  getStaff,
  requireRequester,
  requireRequesterSession,
  requireStaff,
  signOut,
  type RequireRequesterOptions,
} from "./guards";
