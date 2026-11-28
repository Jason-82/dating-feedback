import { randomUUID } from "node:crypto";
import { eq, lte } from "drizzle-orm";
import type { AppContext } from "../context";
import { addMs, DAY_MS, HOUR_MS } from "../clock";
import { hashToken, isWellFormedToken, randomToken, SECRET_TOKEN_BYTES } from "../crypto/tokens";
import { authSessions, staffUsers, users } from "../db/schema";
import { AppError } from "../errors";
import { clearCookie, getCookie, serializeCookie } from "../http";

/**
 * Signed-in sessions for requesters and staff, plus the sign-in plumbing that magic links and
 * OAuth share (find-or-create the requester, refuse closed accounts, start a session).
 *
 * Session tokens are 256-bit random values. The browser holds the token in an HttpOnly cookie;
 * the database holds only its SHA-256 hash, so a database leak can't be replayed as a sign-in.
 */

export type UserRow = typeof users.$inferSelect;
export type StaffRow = typeof staffUsers.$inferSelect;

/** Requester session cookie. */
export const SESSION_COOKIE = "sid";
/** Staff (moderation console) session cookie. Separate so a requester session never opens the console. */
export const STAFF_SESSION_COOKIE = "ssid";
export type SessionCookieName = typeof SESSION_COOKIE | typeof STAFF_SESSION_COOKIE;

/**
 * Session timing. Requester sessions slide (an active requester stays signed in); staff sessions
 * are short and fixed, because the console can open safety reports and transcripts.
 */
export const SESSION_TIMING = {
  requesterLifetimeMs: 30 * DAY_MS,
  /** A requester session used with less than this left is renewed to the full lifetime. */
  requesterRenewWithinMs: 15 * DAY_MS,
  staffLifetimeMs: 12 * HOUR_MS,
  /** last_used_at is written at most this often, so reading a session isn't a write per request. */
  touchIntervalMs: HOUR_MS,
} as const;

export type SessionSubject = { userId: string } | { staffId: string };

export interface CreatedSession {
  /** The raw token for the cookie. Never stored, logged or returned anywhere else. */
  token: string;
  expiresAt: Date;
}

export interface RequesterSignIn {
  kind: "requester";
  userId: string;
  sessionToken: string;
  sessionExpiresAt: Date;
  next: "/onboarding" | "/dashboard";
}

export interface StaffSignIn {
  kind: "staff";
  staffId: string;
  sessionToken: string;
  sessionExpiresAt: Date;
  next: "/staff";
}

export type SignInResult = RequesterSignIn | StaffSignIn;

export interface RequesterSession {
  user: UserRow;
  expiresAt: Date;
  /** True when this read renewed the session; send a fresh cookie so the browser keeps it as long. */
  renewed: boolean;
}

export const ACCOUNT_CLOSED_MESSAGE = "This account is closed.";

// ---------------------------------------------------------------------------
// Creating and reading sessions
// ---------------------------------------------------------------------------

export async function createSession(ctx: AppContext, subject: SessionSubject): Promise<CreatedSession> {
  const now = ctx.clock.now();
  const token = randomToken(SECRET_TOKEN_BYTES);
  const isStaff = "staffId" in subject;
  const expiresAt = addMs(now, isStaff ? SESSION_TIMING.staffLifetimeMs : SESSION_TIMING.requesterLifetimeMs);
  await ctx.db.insert(authSessions).values({
    id: randomUUID(),
    tokenHash: hashToken(token),
    userId: isStaff ? null : subject.userId,
    staffId: isStaff ? subject.staffId : null,
    createdAt: now,
    expiresAt,
    lastUsedAt: now,
  });
  return { token, expiresAt };
}

/**
 * Resolves a requester session token, renewing it when it is past the halfway mark (unless
 * `renew: false`). Returns null for a missing, malformed, unknown, expired or staff token, and for
 * a banned user. Expired and banned sessions are deleted on the spot so dead tokens don't linger
 * until the daily cleanup.
 */
export async function validateRequesterSession(
  ctx: AppContext,
  token: string | undefined,
  options: { renew?: boolean } = {},
): Promise<RequesterSession | null> {
  if (!isPlausibleToken(token)) return null;
  const [row] = await ctx.db
    .select({ session: authSessions, user: users })
    .from(authSessions)
    .innerJoin(users, eq(authSessions.userId, users.id))
    .where(eq(authSessions.tokenHash, hashToken(token)))
    .limit(1);
  if (!row) return null;

  const now = ctx.clock.now();
  if (row.session.expiresAt.getTime() <= now.getTime() || row.user.status === "banned") {
    await deleteSessionById(ctx, row.session.id);
    return null;
  }

  // A read whose caller doesn't send the renewed cookie (a Server Component can't) must not slide
  // the session: the browser's cookie would then expire before the server's session. Renewing is
  // left to requireRequesterSession, whose routes send the cookie it returns.
  if (options.renew === false) return { user: row.user, expiresAt: row.session.expiresAt, renewed: false };

  const renewed = row.session.expiresAt.getTime() - now.getTime() < SESSION_TIMING.requesterRenewWithinMs;
  const expiresAt = renewed ? addMs(now, SESSION_TIMING.requesterLifetimeMs) : row.session.expiresAt;
  if (renewed) {
    await ctx.db.update(authSessions).set({ expiresAt, lastUsedAt: now }).where(eq(authSessions.id, row.session.id));
  } else if (isDueForTouch(row.session.lastUsedAt, now)) {
    await ctx.db.update(authSessions).set({ lastUsedAt: now }).where(eq(authSessions.id, row.session.id));
  }
  return { user: row.user, expiresAt, renewed };
}

/**
 * The requester for a session token without renewing it, for any caller that doesn't send the
 * renewed cookie (Server Components can't). The GET /api/account call the app makes on load does
 * the renewing.
 */
export async function peekRequesterSession(ctx: AppContext, token: string | undefined): Promise<UserRow | null> {
  return (await validateRequesterSession(ctx, token, { renew: false }))?.user ?? null;
}

/**
 * The signed-in requester for a session token, or null (unknown, expired, or banned user). Never
 * renews, like peekRequesterSession: it hands back no cookie for its caller to send.
 */
export async function getUserForSession(ctx: AppContext, token: string | undefined): Promise<UserRow | null> {
  return peekRequesterSession(ctx, token);
}

/**
 * The staff member for a staff session token, or null. Staff sessions never slide: a console
 * session ends 12 hours after sign-in however much it is used. A disabled staff member's sessions
 * are deleted on first use, so re-enabling the account doesn't bring old sessions back.
 */
export async function getStaffForSession(ctx: AppContext, token: string | undefined): Promise<StaffRow | null> {
  if (!isPlausibleToken(token)) return null;
  const [row] = await ctx.db
    .select({ session: authSessions, staff: staffUsers })
    .from(authSessions)
    .innerJoin(staffUsers, eq(authSessions.staffId, staffUsers.id))
    .where(eq(authSessions.tokenHash, hashToken(token)))
    .limit(1);
  if (!row) return null;

  const now = ctx.clock.now();
  if (row.session.expiresAt.getTime() <= now.getTime() || row.staff.disabledAt !== null) {
    await deleteSessionById(ctx, row.session.id);
    return null;
  }
  if (isDueForTouch(row.session.lastUsedAt, now)) {
    await ctx.db.update(authSessions).set({ lastUsedAt: now }).where(eq(authSessions.id, row.session.id));
  }
  return row.staff;
}

// ---------------------------------------------------------------------------
// Ending sessions
// ---------------------------------------------------------------------------

/** Signs one session out (requester or staff). Unknown tokens are a no-op. */
export async function revokeSession(ctx: AppContext, token: string | undefined): Promise<void> {
  if (!isPlausibleToken(token)) return;
  await ctx.db.delete(authSessions).where(eq(authSessions.tokenHash, hashToken(token)));
}

/** Signs a requester out everywhere (e.g. on a ban). Returns how many sessions ended. */
export async function revokeAllSessionsForUser(ctx: AppContext, userId: string): Promise<number> {
  const deleted = await ctx.db.delete(authSessions).where(eq(authSessions.userId, userId)).returning({ id: authSessions.id });
  return deleted.length;
}

/** Signs a staff member out everywhere (e.g. when their access is removed). Returns how many sessions ended. */
export async function revokeAllSessionsForStaff(ctx: AppContext, staffId: string): Promise<number> {
  const deleted = await ctx.db.delete(authSessions).where(eq(authSessions.staffId, staffId)).returning({ id: authSessions.id });
  return deleted.length;
}

/** For daily maintenance: deletes every expired session. Returns how many were deleted. */
export async function purgeExpiredSessions(ctx: AppContext): Promise<number> {
  const deleted = await ctx.db
    .delete(authSessions)
    .where(lte(authSessions.expiresAt, ctx.clock.now()))
    .returning({ id: authSessions.id });
  return deleted.length;
}

// ---------------------------------------------------------------------------
// Cookies
// ---------------------------------------------------------------------------

/** Cookies are Secure whenever the app is served over https (always in production). */
export function cookiesAreSecure(ctx: Pick<AppContext, "config">): boolean {
  return ctx.config.appUrl.startsWith("https://");
}

/**
 * The Set-Cookie value for a session. HttpOnly so page scripts can't read it; SameSite=Lax so it
 * rides along when a requester taps a link in an email but not on cross-site form posts (CSRF).
 * The cookie lives exactly as long as the session it carries.
 */
export function sessionCookie(
  ctx: Pick<AppContext, "config" | "clock">,
  name: SessionCookieName,
  token: string,
  expiresAt: Date,
): string {
  const maxAgeSeconds = (expiresAt.getTime() - ctx.clock.now().getTime()) / 1000;
  return serializeCookie(name, token, { maxAgeSeconds, path: "/", sameSite: "Lax", secure: cookiesAreSecure(ctx) });
}

/** The Set-Cookie value that removes a session cookie (same attributes, Max-Age=0). */
export function clearSessionCookie(ctx: Pick<AppContext, "config">, name: SessionCookieName): string {
  return clearCookie(name, { path: "/", sameSite: "Lax", secure: cookiesAreSecure(ctx) });
}

/**
 * Reads a cookie, treating a malformed value (bad percent-encoding) as absent: a garbled cookie
 * must read as "signed out", not crash the request.
 */
export function readRequestCookie(request: Request, name: string): string | undefined {
  try {
    return getCookie(request, name);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Sign-in plumbing shared by magic links and OAuth
// ---------------------------------------------------------------------------

/** Emails are stored and compared trimmed and lower-cased, so one address is one account. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Throws for accounts that can't sign in. Suspended requesters can (they keep access to their own data). */
export function assertRequesterMaySignIn(user: UserRow): void {
  if (user.status === "banned") throw new AppError("forbidden", ACCOUNT_CLOSED_MESSAGE);
}

/**
 * Finds the requester with this (normalized) email or creates one. Safe under concurrent first
 * sign-ins for the same address: the insert yields to the unique index and the winner is re-read.
 */
export async function findOrCreateRequesterByEmail(
  ctx: AppContext,
  email: string,
  authProvider: "email" | "google" | "apple",
): Promise<{ user: UserRow; created: boolean }> {
  const existing = await findRequesterByEmail(ctx, email);
  if (existing) return { user: existing, created: false };

  const [inserted] = await ctx.db
    .insert(users)
    .values({ id: randomUUID(), email, authProvider, plan: "beta", status: "active", createdAt: ctx.clock.now() })
    .onConflictDoNothing({ target: users.email })
    .returning();
  if (inserted) return { user: inserted, created: true };

  const winner = await findRequesterByEmail(ctx, email);
  if (!winner) throw new Error("Requester account could not be created or found");
  return { user: winner, created: false };
}

/** Starts a requester session after a successful sign-in; new or unfinished accounts go to onboarding. */
export async function startRequesterSession(ctx: AppContext, user: UserRow): Promise<RequesterSignIn> {
  assertRequesterMaySignIn(user);
  const session = await createSession(ctx, { userId: user.id });
  return {
    kind: "requester",
    userId: user.id,
    sessionToken: session.token,
    sessionExpiresAt: session.expiresAt,
    next: user.onboardedAt === null ? "/onboarding" : "/dashboard",
  };
}

export async function startStaffSession(ctx: AppContext, staff: StaffRow): Promise<StaffSignIn> {
  const session = await createSession(ctx, { staffId: staff.id });
  return { kind: "staff", staffId: staff.id, sessionToken: session.token, sessionExpiresAt: session.expiresAt, next: "/staff" };
}

/**
 * Runs sign-in steps atomically: if creating the account or session fails, the link or identity
 * step is rolled back too. Inside `work`, use only the context it is given (on embedded PGlite the
 * transaction holds the only connection, so a query through the outer context would wait forever).
 */
export async function withTransaction<T>(ctx: AppContext, work: (txCtx: AppContext) => Promise<T>): Promise<T> {
  return ctx.db.transaction((tx) => work({ ...ctx, db: tx }));
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/** Rejects anything that can't be one of our tokens before it reaches the database. */
function isPlausibleToken(token: string | undefined): token is string {
  return typeof token === "string" && isWellFormedToken(token, SECRET_TOKEN_BYTES);
}

function isDueForTouch(lastUsedAt: Date | null, now: Date): boolean {
  return lastUsedAt === null || now.getTime() - lastUsedAt.getTime() >= SESSION_TIMING.touchIntervalMs;
}

async function deleteSessionById(ctx: AppContext, sessionId: string): Promise<void> {
  await ctx.db.delete(authSessions).where(eq(authSessions.id, sessionId));
}

async function findRequesterByEmail(ctx: AppContext, email: string): Promise<UserRow | null> {
  const [row] = await ctx.db.select().from(users).where(eq(users.email, email)).limit(1);
  return row ?? null;
}
