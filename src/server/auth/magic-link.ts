import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { and, eq, gt, isNotNull, isNull, lte, or } from "drizzle-orm";
import { MagicLinkBody } from "@/lib/contracts";
import type { AppContext } from "../context";
import { addMs, DAY_MS, HOUR_MS, MINUTE_MS } from "../clock";
import { hashToken, isWellFormedToken, randomToken, SECRET_TOKEN_BYTES } from "../crypto/tokens";
import { authMagicLinks, staffUsers } from "../db/schema";
import { magicLinkEmail, staffMagicLinkEmail } from "../email/templates";
import { AppError } from "../errors";
import { enqueueJob } from "../jobs/queue";
import { errorFields } from "../logger";
import {
  findOrCreateRequesterByEmail,
  normalizeEmail,
  startRequesterSession,
  startStaffSession,
  withTransaction,
  type RequesterSignIn,
  type SignInResult,
  type StaffRow,
  type StaffSignIn,
} from "./sessions";

/**
 * Email magic links for requesters (sign-up and sign-in are the same flow) and for staff.
 *
 * - No enumeration: a requester request always sends a link, account or not (the account is created
 *   when the link is used). A staff request only looks the address up and, for active staff, queues
 *   a job that sends the link, so its answer, and how long the answer takes, are the same whether or
 *   not the address is staff (awaiting the email provider would add its round trip for staff only).
 * - The token travels in the URL fragment (`#t=`), which browsers never send to servers: it stays
 *   out of access logs and Referer headers, and email scanners that prefetch links can't use it up.
 *   The verify page reads the fragment and POSTs it after a tap.
 * - Only the token's hash is stored. Links work once and expire after 15 minutes.
 * - Rate limits are in memory only, keyed by keyed hashes: no IP address or email is kept for them.
 */

export type MagicLinkPurpose = "requester" | "staff";

export const MAGIC_LINK_TTL_MINUTES = 15;

export const MAGIC_LINK_LIMITS = {
  /** Over this, requests for the address are silently dropped (stops inbox flooding without revealing anything). */
  perEmail: { limit: 5, windowMs: HOUR_MS },
  /** Over this, the caller is told to wait. */
  perIp: { limit: 20, windowMs: DAY_MS },
} as const;

export const MAGIC_LINK_EXPIRED_MESSAGE = "This sign-in link has expired. Request a new one.";

const VERIFY_PATHS: Record<MagicLinkPurpose, string> = {
  requester: "/auth/verify",
  staff: "/staff/verify",
};

/**
 * Sends a requester link, or queues a staff link, if limits allow. Resolves the same way whether or
 * not an account exists. Throws only for an invalid email, the per-IP limit, or (requester purpose)
 * an email provider failure.
 */
export async function requestMagicLink(
  ctx: AppContext,
  input: { email: string; purpose: MagicLinkPurpose; ip: string },
): Promise<void> {
  const email = normalizeEmail(input.email);
  if (!MagicLinkBody.shape.email.safeParse(email).success) {
    throw new AppError("bad_request", "Enter a valid email address.");
  }
  enforceIpLimit(ctx, input.ip, input.purpose);
  if (!withinEmailLimit(ctx, email, input.purpose)) {
    ctx.logger.warn("magic_link_rate_limited", { purpose: input.purpose, scope: "email" });
    return;
  }

  if (input.purpose === "staff") {
    await queueStaffSignInLink(ctx, email);
    return;
  }
  await deliverMagicLink(ctx, email, input.purpose);
}

/**
 * Job handler for `send_staff_sign_in_link`: issues the link and emails it. Staff access can be
 * removed between the request and the job, so the account is read again by id, and its current
 * address is the one used; a staff member who is gone or disabled gets nothing. A failed send throws,
 * so the job retries with a fresh link.
 */
export async function sendStaffSignInLink(ctx: AppContext, staffUserId: string): Promise<void> {
  const staff = await findActiveStaffById(ctx, staffUserId);
  if (!staff) {
    ctx.logger.info("magic_link_not_sent", { purpose: "staff", reason: "not_active_staff" });
    return;
  }
  await deliverMagicLink(ctx, staff.email, "staff");
}

/**
 * Uses a sign-in link and starts a session. Unknown, used, expired and wrong-purpose tokens all fail
 * with the same error. Single use holds under concurrency: the link is claimed by one conditional
 * UPDATE, so of two simultaneous attempts exactly one gets the row back.
 */
export function verifyMagicLink(ctx: AppContext, token: string, purpose: "requester"): Promise<RequesterSignIn>;
export function verifyMagicLink(ctx: AppContext, token: string, purpose: "staff"): Promise<StaffSignIn>;
export function verifyMagicLink(ctx: AppContext, token: string, purpose: MagicLinkPurpose): Promise<SignInResult>;
export async function verifyMagicLink(ctx: AppContext, token: string, purpose: MagicLinkPurpose): Promise<SignInResult> {
  if (typeof token !== "string" || !isWellFormedToken(token, SECRET_TOKEN_BYTES)) throw linkExpiredError();

  const outcome = await withTransaction(ctx, async (tx) => {
    const email = await claimMagicLink(tx, token, purpose);
    if (email === null) throw linkExpiredError();
    return purpose === "staff" ? signInStaffByEmail(tx, email) : signInRequesterByEmail(tx, email);
  });

  if (outcome.result.kind === "staff") {
    ctx.logger.info("staff_sign_in", { method: "magic_link", staff_id: outcome.result.staffId });
  } else {
    ctx.logger.info("sign_in", { method: "magic_link", user_id: outcome.result.userId, new_account: outcome.created });
  }
  return outcome.result;
}

/** For daily maintenance: deletes links that were used or have expired. Returns how many were deleted. */
export async function purgeSpentMagicLinks(ctx: AppContext): Promise<number> {
  const deleted = await ctx.db
    .delete(authMagicLinks)
    .where(or(isNotNull(authMagicLinks.usedAt), lte(authMagicLinks.expiresAt, ctx.clock.now())))
    .returning({ id: authMagicLinks.id });
  return deleted.length;
}

// ---------------------------------------------------------------------------
// Requesting
// ---------------------------------------------------------------------------

/**
 * Per-IP limit, shared by requester and staff requests. Checked before the per-email limit, so a
 * caller who is already over doesn't also use up the target address's allowance.
 */
function enforceIpLimit(ctx: AppContext, ip: string, purpose: MagicLinkPurpose): void {
  const { limit, windowMs } = MAGIC_LINK_LIMITS.perIp;
  const result = ctx.rateLimiter.hit(rateLimitKey("magic-link:ip", ip), limit, windowMs);
  if (result.allowed) return;
  ctx.logger.warn("magic_link_rate_limited", { purpose, scope: "ip" });
  throw new AppError("rate_limited", "Too many sign-in requests. Please try again later.", {
    retryAfterSeconds: Math.max(1, Math.ceil(result.retryAfterMs / 1000)),
  });
}

/** Per-address limit, counted separately per purpose so requester traffic can't lock a moderator out. */
function withinEmailLimit(ctx: AppContext, email: string, purpose: MagicLinkPurpose): boolean {
  const { limit, windowMs } = MAGIC_LINK_LIMITS.perEmail;
  return ctx.rateLimiter.hit(rateLimitKey(`magic-link:email:${purpose}`, email), limit, windowMs).allowed;
}

/**
 * The staff request's only work: the lookup every address gets, then for active staff one job row
 * holding the staff id (never the address). Neither branch waits on the email provider.
 */
async function queueStaffSignInLink(ctx: AppContext, email: string): Promise<void> {
  const staff = await findActiveStaffByEmail(ctx, email);
  if (!staff) {
    ctx.logger.info("magic_link_not_sent", { purpose: "staff", reason: "not_active_staff" });
    return;
  }
  await enqueueJob(ctx, { kind: "send_staff_sign_in_link", payload: { staffUserId: staff.id } });
}

/**
 * Stores the link and emails it. An undelivered link is discarded and the failure thrown: a
 * requester request always reaches this point, so its caller can be told without revealing anything,
 * and a staff link is sent by a job, which retries.
 */
async function deliverMagicLink(ctx: AppContext, email: string, purpose: MagicLinkPurpose): Promise<void> {
  const link = await issueMagicLink(ctx, email, purpose);
  const template = purpose === "staff" ? staffMagicLinkEmail : magicLinkEmail;
  try {
    await ctx.email.send(template({ to: email, url: link.url, appName: ctx.config.appName, minutesValid: MAGIC_LINK_TTL_MINUTES }));
  } catch (error) {
    ctx.logger.error("magic_link_send_failed", { purpose, ...errorFields(error) });
    await discardMagicLink(ctx, link.id);
    throw new AppError("unavailable", "We couldn't send the email just now. Please try again.");
  }
  ctx.logger.info("magic_link_sent", { purpose });
}

async function issueMagicLink(ctx: AppContext, email: string, purpose: MagicLinkPurpose): Promise<{ id: string; url: string }> {
  const id = randomUUID();
  const token = randomToken(SECRET_TOKEN_BYTES);
  const now = ctx.clock.now();
  await ctx.db.insert(authMagicLinks).values({
    id,
    tokenHash: hashToken(token),
    email,
    purpose,
    expiresAt: addMs(now, MAGIC_LINK_TTL_MINUTES * MINUTE_MS),
    createdAt: now,
  });
  return { id, url: `${ctx.config.appUrl}${VERIFY_PATHS[purpose]}#t=${token}` };
}

/** An undelivered link is useless and holds an email address, so it goes straight away. */
async function discardMagicLink(ctx: AppContext, linkId: string): Promise<void> {
  try {
    await ctx.db.delete(authMagicLinks).where(eq(authMagicLinks.id, linkId));
  } catch (error) {
    ctx.logger.warn("magic_link_discard_failed", errorFields(error));
  }
}

// ---------------------------------------------------------------------------
// Verifying
// ---------------------------------------------------------------------------

/** Marks the link used if it is live and for this purpose; returns its email, or null if nothing matched. */
async function claimMagicLink(ctx: AppContext, token: string, purpose: MagicLinkPurpose): Promise<string | null> {
  const now = ctx.clock.now();
  const [claimed] = await ctx.db
    .update(authMagicLinks)
    .set({ usedAt: now })
    .where(
      and(
        eq(authMagicLinks.tokenHash, hashToken(token)),
        eq(authMagicLinks.purpose, purpose),
        isNull(authMagicLinks.usedAt),
        gt(authMagicLinks.expiresAt, now),
      ),
    )
    .returning({ email: authMagicLinks.email });
  return claimed?.email ?? null;
}

async function signInRequesterByEmail(ctx: AppContext, email: string): Promise<{ result: SignInResult; created: boolean }> {
  const { user, created } = await findOrCreateRequesterByEmail(ctx, email, "email");
  return { result: await startRequesterSession(ctx, user), created };
}

/** Staff access can be removed between request and click, so it is checked again here. */
async function signInStaffByEmail(ctx: AppContext, email: string): Promise<{ result: SignInResult; created: boolean }> {
  const staff = await findActiveStaffByEmail(ctx, email);
  if (!staff) throw linkExpiredError();
  return { result: await startStaffSession(ctx, staff), created: false };
}

async function findActiveStaffByEmail(ctx: AppContext, email: string): Promise<StaffRow | null> {
  const [row] = await ctx.db
    .select()
    .from(staffUsers)
    .where(and(eq(staffUsers.email, email), isNull(staffUsers.disabledAt)))
    .limit(1);
  return row ?? null;
}

async function findActiveStaffById(ctx: AppContext, staffUserId: string): Promise<StaffRow | null> {
  const [row] = await ctx.db
    .select()
    .from(staffUsers)
    .where(and(eq(staffUsers.id, staffUserId), isNull(staffUsers.disabledAt)))
    .limit(1);
  return row ?? null;
}

function linkExpiredError(): AppError {
  return new AppError("unauthorized", MAGIC_LINK_EXPIRED_MESSAGE);
}

// ---------------------------------------------------------------------------
// Rate-limit keys
// ---------------------------------------------------------------------------

const RATE_KEY_SECRET = Symbol.for("dating-feedback.auth-rate-key-secret");
type GlobalWithRateKeySecret = typeof globalThis & { [RATE_KEY_SECRET]?: Buffer };

/**
 * Rate-limit buckets are keyed by an HMAC-SHA-256 of the IP address or email under a random,
 * process-only secret, so the limiter's memory never holds either value and the keys can't be
 * reversed by hashing guesses (a bare SHA-256 of an IPv4 address falls to a 2^32 search).
 * The secret lives on globalThis so dev reloads and duplicated module copies share one keying.
 */
function rateLimitKey(namespace: string, value: string): string {
  const g = globalThis as GlobalWithRateKeySecret;
  g[RATE_KEY_SECRET] ??= randomBytes(32);
  return `${namespace}:${createHmac("sha256", g[RATE_KEY_SECRET]).update(value, "utf8").digest("base64url")}`;
}
