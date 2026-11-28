import { and, eq } from "drizzle-orm";
import type { AppContext } from "../context";
import { DAY_MS, MINUTE_MS } from "../clock";
import { hashToken, isWellFormedToken, LINK_TOKEN_BYTES } from "../crypto/tokens";
import { dates, requests, users } from "../db/schema";
import { AppError } from "../errors";
import { getUserForSession } from "../auth/sessions";
import { PRONOUNS, type Pronoun, type ResponderContext } from "@/lib/domain";

/**
 * Feedback-link resolution for the public responder side (/r/{token}), plus the guards every
 * responder entry point shares: the per-link rate limit, the live check and the owner preview.
 *
 * The requester holds the link and can open it on any device, so nothing resolved here may depend
 * on what any responder device has done. A link's status comes only from the link record, its date
 * and its requester, and unknown or malformed tokens resolve exactly like closed links.
 */

/**
 * Responder limits (spec: Limits). Kept here until src/lib/domain.ts has a home for them.
 * The safety limit is separate so a flood of page loads can't block a safety report.
 */
export const RESPONDER_LIMITS = {
  callsPerLinkPerMinute: 30,
  safetyReportsPerLinkPerDay: 5,
} as const;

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
 * link's rate limit.
 */
export async function resolveLink(ctx: AppContext, token: string): Promise<ResolvedLink> {
  countResponderCall(ctx, hashToken(token));
  return lookupLink(ctx, token);
}

// ---------------------------------------------------------------------------
// Shared by the responder module's entry points. These don't count a call themselves: each
// exported service counts exactly one, so one API call costs one unit of the limit.
// ---------------------------------------------------------------------------

/**
 * Counts one responder call against the link's limit (30 a minute). The key is the token's hash,
 * never the raw token. Malformed and unknown tokens are limited the same way, so probing for
 * tokens costs the same as using a real one.
 */
export function countResponderCall(ctx: Pick<AppContext, "rateLimiter">, tokenHash: string): void {
  hitLimit(ctx, `responder:${tokenHash}`, RESPONDER_LIMITS.callsPerLinkPerMinute, MINUTE_MS);
}

/** Counts one safety report against the link's daily limit (5 per 24 hours). */
export function countSafetyReport(ctx: Pick<AppContext, "rateLimiter">, tokenHash: string): void {
  hitLimit(ctx, `responder-safety:${tokenHash}`, RESPONDER_LIMITS.safetyReportsPerLinkPerDay, DAY_MS);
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
 * whatever has happened on the link.
 */
export async function isLinkOwner(ctx: AppContext, link: LinkRecord, ownerSessionToken: string | undefined): Promise<boolean> {
  if (!ownerSessionToken) return false;
  const user = await getUserForSession(ctx, ownerSessionToken);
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
