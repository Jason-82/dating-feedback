import { createHmac, randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { AppContext } from "../context";
import { DAY_MS, MINUTE_MS } from "../clock";
import { hashToken, isWellFormedToken, LINK_TOKEN_BYTES } from "../crypto/tokens";
import { dates, requests, users } from "../db/schema";
import { AppError } from "../errors";
import { peekRequesterSession } from "../auth/sessions";
import { networkOf } from "../ip";
import { PRONOUNS, type Pronoun, type ResponderContext } from "@/lib/domain";
import type { DeviceSignals } from "./session";

/**
 * Feedback-link resolution for the public responder side (/r/{token}), plus the guards every
 * responder entry point shares: the rate limits, the live check and the owner preview.
 *
 * The requester holds the link and can open it on any device, so nothing resolved here may depend
 * on what any responder device has done. A link's status comes only from the link record, its date
 * and its requester, and unknown or malformed tokens resolve exactly like closed links.
 */

/**
 * Responder limits (spec: Limits). Kept here until src/lib/domain.ts has a home for them.
 *
 * Every budget belongs to one link AND one client network, never to the link alone: a budget all
 * devices shared would show whoever holds the link (usually the requester), through how many calls
 * they get and the Retry-After they're told, whether and when anyone else used it or filed a safety
 * report, and would let them lock real responders out. Devices on one network still share a budget
 * (a household's Wi-Fi, a carrier's shared IPv4 address): a documented residual (spec: Limits).
 * The safety limit is separate so a flood of page loads can't block a safety report.
 */
export const RESPONDER_LIMITS = {
  callsPerLinkAndNetworkPerMinute: 30,
  safetyReportsPerLinkAndNetworkPerDay: 5,
} as const;

/** The rb browser cookie's size (session.ts sets it). Checked here because a budget falls back to the cookie. */
export const BROWSER_COOKIE_BYTES = 16;

/** Shown when the link's owner tries to send anything from their signed-in browser. */
export const OWNER_PREVIEW_MESSAGE = "This is your own link: answers aren't saved in preview.";
export const LINK_NOT_ACTIVE_MESSAGE = "This link is no longer active.";

/** A link that exists, whatever its status. */
export interface LinkRecord {
  requestId: string;
  /** The requester who made the link. */
  requesterId: string;
  tokenHash: string;
  context: ResponderContext;
  createdAt: Date;
  expiresAt: Date;
}

/** A live link: everything the responder pages and the interview need. */
export interface LiveLink extends LinkRecord {
  firstName: string;
  pronoun: Pronoun;
  /** The date of the (first) date, YYYY-MM-DD. */
  dateOfDate: string;
}

/** `link` is null only for unknown or malformed tokens, which otherwise look exactly like closed links. */
export type ResolvedLink =
  | { status: "live"; link: LiveLink }
  | { status: "expired" | "closed"; link: LinkRecord | null };

/** Stored statuses that close a link for good, whatever its expiry says. */
const CLOSED_STATUSES = new Set(["stopped", "wrong_person", "withdrawn"]);

/**
 * Resolves a link token to its status (spec: GET /api/r/{token}). Counts one call against the
 * caller's budget on the link.
 */
export async function resolveLink(ctx: AppContext, token: string, caller: DeviceSignals = {}): Promise<ResolvedLink> {
  countResponderCall(ctx, hashToken(token), caller);
  return lookupLink(ctx, token);
}

// ---------------------------------------------------------------------------
// Shared by the responder module's entry points. These don't count a call themselves: each
// exported service counts exactly one, so one API call costs one unit of the limit.
// ---------------------------------------------------------------------------

/**
 * Counts one responder call against the caller's budget on the link (30 a minute per link and
 * network), so it never uses up, or shows, another client's budget. Malformed and unknown tokens
 * are limited the same way, so probing for tokens costs the same as using a real one.
 */
export function countResponderCall(ctx: Pick<AppContext, "rateLimiter">, tokenHash: string, caller: DeviceSignals): void {
  hitLimit(ctx, budgetKey("responder", tokenHash, caller), RESPONDER_LIMITS.callsPerLinkAndNetworkPerMinute, MINUTE_MS);
}

/** Counts one safety report against the caller's daily budget on the link (5 per 24 hours per link and network). */
export function countSafetyReport(ctx: Pick<AppContext, "rateLimiter">, tokenHash: string, caller: DeviceSignals): void {
  hitLimit(ctx, budgetKey("responder-safety", tokenHash, caller), RESPONDER_LIMITS.safetyReportsPerLinkAndNetworkPerDay, DAY_MS);
}

/** True for a value this app could have issued as the rb cookie; anything else is ignored. */
export function isBrowserCookieValue(value: string | undefined): value is string {
  return typeof value === "string" && isWellFormedToken(value, BROWSER_COOKIE_BYTES);
}

/** Looks a token up without counting a call (callers already did). */
export async function lookupLink(ctx: Pick<AppContext, "db" | "clock">, token: string): Promise<ResolvedLink> {
  if (typeof token !== "string" || !isWellFormedToken(token, LINK_TOKEN_BYTES)) return unknownLink();
  const [row] = await ctx.db
    .select({
      requestId: requests.id,
      requesterId: requests.userId,
      tokenHash: requests.tokenHash,
      context: requests.context,
      storedStatus: requests.status,
      createdAt: requests.createdAt,
      expiresAt: requests.expiresAt,
      dateOfDate: dates.dateOfDate,
      firstName: users.firstName,
      pronoun: users.pronoun,
      requesterStatus: users.status,
      onboardedAt: users.onboardedAt,
    })
    .from(requests)
    .innerJoin(users, eq(users.id, requests.userId))
    // The date must belong to the same requester; a mismatch would be a bug, and reads as no date.
    .leftJoin(dates, and(eq(dates.id, requests.dateId), eq(dates.userId, requests.userId)))
    .where(eq(requests.tokenHash, hashToken(token)))
    .limit(1);
  if (!row) return unknownLink();

  const record: LinkRecord = {
    requestId: row.requestId,
    requesterId: row.requesterId,
    tokenHash: row.tokenHash,
    context: row.context as ResponderContext,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };

  if (CLOSED_STATUSES.has(row.storedStatus)) return { status: "closed", link: record };
  // Only an active, onboarded requester can be shown to a responder; anything else reads as closed.
  if (row.requesterStatus !== "active" || row.onboardedAt === null) return { status: "closed", link: record };
  if (!row.firstName || !isPronoun(row.pronoun) || !row.dateOfDate) return { status: "closed", link: record };
  // Expired once its 7 days have passed, whatever the daily job has recorded yet.
  if (row.storedStatus === "expired" || ctx.clock.now().getTime() >= row.expiresAt.getTime()) {
    return { status: "expired", link: record };
  }
  if (row.storedStatus !== "live") return { status: "closed", link: record };
  return { status: "live", link: { ...record, firstName: row.firstName, pronoun: row.pronoun, dateOfDate: row.dateOfDate } };
}

/**
 * True when the request carries the link owner's own requester session. Only the session cookie
 * is consulted, never anything about the link's activity, so the owner sees the same preview
 * whatever has happened on the link. The lookup doesn't renew the session: no responder page or
 * route sends a refreshed cookie, and a session slid without one outlives the browser's cookie.
 */
export async function isLinkOwner(ctx: AppContext, link: LinkRecord, ownerSessionToken: string | undefined): Promise<boolean> {
  if (!ownerSessionToken) return false;
  const user = await peekRequesterSession(ctx, ownerSessionToken);
  return user !== null && user.id === link.requesterId;
}

/** The live link for a write, refusing the owner (preview: nothing is saved). */
export async function requireLiveLink(ctx: AppContext, token: string, ownerSessionToken: string | undefined): Promise<LiveLink> {
  const resolved = await lookupLink(ctx, token);
  if (resolved.status !== "live") throw linkNotActive();
  if (await isLinkOwner(ctx, resolved.link, ownerSessionToken)) throw ownerPreviewRefusal();
  return resolved.link;
}

export function linkNotActive(): AppError {
  return new AppError("gone", LINK_NOT_ACTIVE_MESSAGE);
}

export function ownerPreviewRefusal(): AppError {
  return new AppError("forbidden", OWNER_PREVIEW_MESSAGE);
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/**
 * The bucket for one link and one caller: the caller's network, else (no usable IP: a deployment
 * missing its proxy header, or tests) its rb cookie, else one bucket the link's other such callers
 * share. The key holds the token's hash, never the raw token, and only a keyed hash of the network
 * or cookie. That hash also covers the token's hash, so the same network's keys on two links can't
 * be linked to each other.
 */
function budgetKey(namespace: string, tokenHash: string, caller: DeviceSignals): string {
  return `${namespace}:${tokenHash}:${callerKey(tokenHash, caller)}`;
}

function callerKey(tokenHash: string, caller: DeviceSignals): string {
  const network = networkOf(caller.ip);
  if (network !== null) return keyedHash(`${tokenHash}:net:${network}`);
  if (isBrowserCookieValue(caller.rbCookie)) return keyedHash(`${tokenHash}:browser:${caller.rbCookie}`);
  return "no-network";
}

const BUDGET_KEY_SECRET = Symbol.for("dating-feedback.responder-budget-key-secret");
type GlobalWithBudgetKeySecret = typeof globalThis & { [BUDGET_KEY_SECRET]?: Buffer };

/**
 * HMAC-SHA-256 under a random, process-only secret, so the limiter's memory never holds an IP
 * address or cookie and its keys can't be reversed by hashing guesses (a bare hash of an IPv4
 * address falls to a 2^32 search). The secret lives on globalThis so dev reloads and duplicated
 * module copies share one keying.
 */
function keyedHash(value: string): string {
  const g = globalThis as GlobalWithBudgetKeySecret;
  g[BUDGET_KEY_SECRET] ??= randomBytes(32);
  return createHmac("sha256", g[BUDGET_KEY_SECRET]).update(value, "utf8").digest("base64url");
}

function hitLimit(ctx: Pick<AppContext, "rateLimiter">, key: string, limit: number, windowMs: number): void {
  const result = ctx.rateLimiter.hit(key, limit, windowMs);
  if (result.allowed) return;
  throw new AppError("rate_limited", "Too many requests. Please wait a moment and try again.", {
    retryAfterSeconds: Math.max(1, Math.ceil(result.retryAfterMs / 1000)),
  });
}

/** A fresh object each time, so no caller can mutate a shared constant. */
function unknownLink(): ResolvedLink {
  return { status: "closed", link: null };
}

function isPronoun(value: string | null): value is Pronoun {
  return value !== null && (PRONOUNS as readonly string[]).includes(value);
}
