import { randomUUID } from "node:crypto";
import { and, eq, gt, isNotNull, isNull, lte, or } from "drizzle-orm";
import { MagicLinkBody, type TestSignIn } from "@/lib/contracts";
import { requesterReturnPath } from "@/lib/return-path";
import type { AppContext } from "../context";
import { addMs, DAY_MS, HOUR_MS, MINUTE_MS } from "../clock";
import { hashToken, isWellFormedToken, randomToken, SECRET_TOKEN_BYTES } from "../crypto/tokens";
import { authMagicLinks, staffUsers } from "../db/schema";
import { magicLinkEmail, staffMagicLinkEmail } from "../email/templates";
import { AppError } from "../errors";
import { networkOf } from "../ip";
import { enqueueJob } from "../jobs/queue";
import { errorFields } from "../logger";
import { signInPasscodeMatches } from "../staging/environment";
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
 *   a job that sends the link: its answer is the same either way, and it never waits on the email
 *   provider, whose round trip, taken for staff addresses only, would show which ones are staff.
 * - The token travels in the URL fragment (`#t=`), which browsers never send to servers: it stays
 *   out of access logs and Referer headers, and email scanners that prefetch links can't use it up.
 *   The verify page reads the fragment and POSTs it after a tap.
 * - A requester's link may also name the page to land on once signed in (`?next=`, decision 9):
 *   only an allowed requester page (src/lib/return-path.ts), so it holds a path or an id, never a
 *   label. Anything else is dropped without a word, and staff links never carry one.
 * - Only the token's hash is stored. Links work once and expire after 15 minutes.
 * - Rate limits are kept in Postgres, shared by every app instance, under keyed hashes
 *   (ctx.crypto.keyedHash): no IP address or email is stored for them.
 * - Test environment only (APP_ENV=staging): a request carrying STAGING_PASSCODE also gets the link
 *   itself back, so the founder can sign in as many pretend people without their inboxes. Its limits
 *   are the same, and a request without the right passcode takes exactly the normal path. Wrong
 *   passcodes are counted, and past their limits even the right one takes the normal path
 *   (signInPasscodeMatches in staging/environment.ts).
 */

export type MagicLinkPurpose = "requester" | "staff";

export const MAGIC_LINK_TTL_MINUTES = 15;

export const MAGIC_LINK_LIMITS = {
  /** Over this, requests for the address are silently dropped (stops inbox flooding without revealing anything). */
  perEmail: { limit: 5, windowMs: HOUR_MS },
  /**
   * Over this, the caller is told to wait. Per network (networkOf: an IPv6 /64 counts once, since a
   * subscriber holds a whole one), so rotating addresses inside one doesn't buy more requests.
   */
  perNetwork: { limit: 20, windowMs: DAY_MS },
} as const;

export const MAGIC_LINK_EXPIRED_MESSAGE = "This sign-in link has expired. Request a new one.";

const VERIFY_PATHS: Record<MagicLinkPurpose, string> = {
  requester: "/auth/verify",
  staff: "/staff/verify",
};

/**
 * Sends a requester link, or queues a staff link, if limits allow. Resolves the same way whether or
 * not an account exists, and whatever `next` is. Throws only for an invalid email, the per-network
 * limit, or (requester purpose) an email provider failure.
 *
 * Resolves to nothing, unless this is the test environment and `passcode` is its passcode (and
 * guessing hasn't locked it): then to the link itself (a requester's is emailed to the outbox as
 * well; a staff link is issued here instead of by the job), or why none was made. The route adds
 * that to its answer.
 */
export async function requestMagicLink(
  ctx: AppContext,
  input: { email: string; purpose: MagicLinkPurpose; ip: string; passcode?: string; next?: string },
): Promise<TestSignIn | undefined> {
  const email = normalizeEmail(input.email);
  if (!MagicLinkBody.shape.email.safeParse(email).success) {
    throw new AppError("bad_request", "Enter a valid email address.");
  }
  await enforceNetworkLimit(ctx, input.ip, input.purpose);
  // After the network limit: a refused request tells nothing about its passcode, so it isn't counted.
  const testSignIn = await signInPasscodeMatches(ctx, { presented: input.passcode, ip: input.ip, purpose: input.purpose });
  if (!(await withinEmailLimit(ctx, email, input.purpose))) {
    ctx.logger.warn("magic_link_rate_limited", { purpose: input.purpose, scope: "email" });
    return testSignIn ? { url: null, reason: "email_limit" } : undefined;
  }

  if (input.purpose === "staff") {
    if (testSignIn) return issueStaffSignInLinkNow(ctx, email);
    await queueStaffSignInLink(ctx, email);
    return undefined;
  }
  const url = await deliverMagicLink(ctx, email, input.purpose, requesterReturnPath(input.next));
  return testSignIn ? { url } : undefined;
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
 * Per-network limit, shared by requester and staff requests; callers without a usable IP share one
 * bucket. Checked before the per-email limit, so a caller who is already over doesn't also use up
 * the target address's allowance.
 */
async function enforceNetworkLimit(ctx: AppContext, ip: string, purpose: MagicLinkPurpose): Promise<void> {
  const { limit, windowMs } = MAGIC_LINK_LIMITS.perNetwork;
  const network = networkOf(ip) ?? "no-network";
  const result = await ctx.rateLimiter.hit(rateLimitKey(ctx, "magic-link:network", network), limit, windowMs);
  if (result.allowed) return;
  ctx.logger.warn("magic_link_rate_limited", { purpose, scope: "network" });
  throw new AppError("rate_limited", "Too many sign-in requests. Please try again later.", {
    retryAfterSeconds: Math.max(1, Math.ceil(result.retryAfterMs / 1000)),
  });
}

/** Per-address limit, counted separately per purpose so requester traffic can't lock a moderator out. */
async function withinEmailLimit(ctx: AppContext, email: string, purpose: MagicLinkPurpose): Promise<boolean> {
  const { limit, windowMs } = MAGIC_LINK_LIMITS.perEmail;
  return (await ctx.rateLimiter.hit(rateLimitKey(ctx, `magic-link:email:${purpose}`, email), limit, windowMs)).allowed;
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
 * The test environment's staff sign-in with the passcode: the link is issued here and handed back
 * instead of emailed by the job. The job keeps the answer and its timing the same for every address,
 * which doesn't matter to whoever holds the passcode. Production never comes here.
 */
async function issueStaffSignInLinkNow(ctx: AppContext, email: string): Promise<TestSignIn> {
  const staff = await findActiveStaffByEmail(ctx, email);
  if (!staff) return { url: null, reason: "not_staff" };
  const link = await issueMagicLink(ctx, staff.email, "staff");
  ctx.logger.info("magic_link_issued", { purpose: "staff", via: "test_passcode" });
  return { url: link.url };
}

/**
 * Stores the link and emails it; returns its URL. An undelivered link is discarded and the failure
 * thrown: a requester request always reaches this point, so its caller can be told without revealing
 * anything, and a staff link is sent by a job, which retries.
 */
async function deliverMagicLink(ctx: AppContext, email: string, purpose: MagicLinkPurpose, returnPath: string | null = null): Promise<string> {
  const link = await issueMagicLink(ctx, email, purpose, returnPath);
  const template = purpose === "staff" ? staffMagicLinkEmail : magicLinkEmail;
  try {
    await ctx.email.send(template({ to: email, url: link.url, appName: ctx.config.appName, minutesValid: MAGIC_LINK_TTL_MINUTES }));
  } catch (error) {
    ctx.logger.error("magic_link_send_failed", { purpose, ...errorFields(error) });
    await discardMagicLink(ctx, link.id);
    throw new AppError("unavailable", "We couldn't send the email just now. Please try again.");
  }
  ctx.logger.info("magic_link_sent", { purpose });
  return link.url;
}

async function issueMagicLink(
  ctx: AppContext,
  email: string,
  purpose: MagicLinkPurpose,
  returnPath: string | null = null,
): Promise<{ id: string; url: string }> {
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
  return { id, url: verifyUrl(ctx, purpose, token, returnPath) };
}

/**
 * The link's address. A requester's return path goes in the query, which the verify page reads; the
 * token stays in the fragment. Staff links never carry one (the console's own return path is added
 * only by the test environment's passcode screen).
 */
function verifyUrl(ctx: AppContext, purpose: MagicLinkPurpose, token: string, returnPath: string | null): string {
  const query = purpose === "requester" && returnPath !== null ? `?next=${encodeURIComponent(returnPath)}` : "";
  return `${ctx.config.appUrl}${VERIFY_PATHS[purpose]}${query}#t=${token}`;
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

/**
 * A rate-limit bucket's key: the purpose, then a keyed hash of the network or email
 * (ctx.crypto.keyedHash), so the shared bucket table never holds either value, every app instance
 * computes the same key, and the keys can't be reversed by hashing guesses (a bare SHA-256 of an
 * IPv4 address falls to a 2^32 search).
 */
function rateLimitKey(ctx: AppContext, namespace: string, value: string): string {
  return `${namespace}:${ctx.crypto.keyedHash(namespace, value)}`;
}
