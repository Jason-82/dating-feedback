import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { z } from "zod";
import type { AppContext } from "../context";
import { DAY_MS } from "../clock";
import { hashToken, isWellFormedToken, randomToken, SECRET_TOKEN_BYTES } from "../crypto/tokens";
import { interviews, responderSessions, responses } from "../db/schema";
import { AppError } from "../errors";
import { raiseMinorSignal } from "../moderation/rules";
import { clearCookie, clientIp, cookiesAreSecure, getCookie, serializeCookie, type CookieOptions } from "../http";
import { SESSION_COOKIE } from "../auth/sessions";
import type { InterviewParticipants } from "../interview/service";
import type { ConsentBody } from "@/lib/contracts";
import { CONSENT_VERSION } from "@/lib/copy";
import {
  BROWSER_COOKIE_BYTES,
  countResponderCall,
  isBrowserCookieValue,
  requireLiveLink,
  type LinkRecord,
  type LiveLink,
} from "./link";

// The rb cookie's format check sits in link.ts, which this module builds on, so the rate limits can
// use it too; it is still part of this module's cookie API.
export { isBrowserCookieValue };

/**
 * Responder devices on a link (spec: Edge cases > Link opened on another device).
 *
 * A device becomes a responder session by confirming 18+ on one link; several devices can do so,
 * because the requester holds the link too. The browser keeps a per-link resume cookie holding a
 * random token; the database keeps only its hash, the consent version and the time. Nothing here
 * identifies the device or the person.
 *
 * The "rb" browser cookie is a separate random value that only two checks read: the self-answering
 * check (grouping.ts), and the rate limits when a request has no usable IP address (link.ts). The
 * server keeps it only as a keyed hash inside their short-lived rows, never the value itself.
 */

export type ResponderSessionRow = typeof responderSessions.$inferSelect;
export type InterviewRow = typeof interviews.$inferSelect;
export type ConsentInput = z.infer<typeof ConsentBody>;
export type ConsentResult = { ok: true } | { ended: "under_18" };

/** Cookies the route reads for a responder call. A fresh device sends none of them. */
export interface DeviceCookies {
  /** This link's resume cookie (rs_…), if the device confirmed 18+ on it. */
  resumeToken?: string;
  /** The requester session cookie, read only to detect the link's owner (preview mode). */
  ownerSessionToken?: string;
}

/**
 * What tells clients apart, for the rate limits' key (link.ts) and the self-answering check
 * (grouping.ts). Used in memory only, to make keyed hashes: never stored or logged as they are.
 */
export interface DeviceSignals {
  rbCookie?: string;
  ip?: string;
}

export type ResponderDevice = DeviceCookies & DeviceSignals;

export interface ConsentOutcome {
  /** The response body for POST /api/r/{token}/consent. */
  result: ConsentResult;
  /** Set when a new device session was made: the raw resume token for the cookie (never stored or logged) and its expiry. */
  resume: { token: string; expiresAt: Date } | null;
  /** True when this device's existing session was ended (it said it is under 18): clear its resume cookie. */
  sessionEnded: boolean;
}

export interface ResponderSessionContext {
  link: LiveLink;
  session: ResponderSessionRow;
  participants: InterviewParticipants;
}

export const RESUME_COOKIE_PREFIX = "rs_";
export const BROWSER_COOKIE = "rb";
export const BROWSER_COOKIE_MAX_AGE_DAYS = 30;

export const CONSENT_REQUIRED_MESSAGE = "Please confirm you're 18 or older first.";

// ---------------------------------------------------------------------------
// Consent and the device session
// ---------------------------------------------------------------------------

/**
 * Records this device's 18+ confirmation (POST /api/r/{token}/consent). Live links only.
 *
 * - Under 18: nothing is stored and the link and the requester see no change. A device that had
 *   already confirmed loses its session and everything it sent (spec: Under 18, "its answers are
 *   deleted").
 * - A device that already has a session on this link: ok, nothing changes (idempotent).
 * - Otherwise a new session; any number of devices may have one, so a fresh device always gets
 *   the same answer whatever other devices did.
 */
export async function giveConsent(
  ctx: AppContext,
  token: string,
  body: ConsentInput,
  device: ResponderDevice = {},
): Promise<ConsentOutcome> {
  await countResponderCall(ctx, hashToken(token), device);
  const link = await requireLiveLink(ctx, token, device.ownerSessionToken);
  if (body.consentVersion !== CONSENT_VERSION) {
    throw new AppError("bad_request", "This page is out of date. Please reload it and try again.");
  }
  const existing = await findDeviceSession(ctx, link, device.resumeToken);
  if (body.ageConfirmed !== true) {
    if (existing) {
      const sessionId = existing.id;
      await ctx.db.transaction((tx) => deleteDeviceData({ db: tx }, sessionId));
    }
    // Spec: Edge cases > Under 18. Nothing about the responder is kept, but every link goes to someone
    // the requester went out with, so the requester goes to the moderation queue. The link and the
    // requester's view don't change.
    await raiseMinorSignal(ctx, link.requesterId);
    return { result: { ended: "under_18" }, resume: null, sessionEnded: existing !== null };
  }
  if (existing) return { result: { ok: true }, resume: null, sessionEnded: false };
  return { result: { ok: true }, resume: await createDeviceSession(ctx, link), sessionEnded: false };
}

/**
 * The live link, this device's session on it and the interview participants, or an error:
 * gone (link not live), forbidden (the owner's preview), unauthorized (no 18+ on this device).
 */
export async function requireResponderSession(
  ctx: AppContext,
  token: string,
  device: ResponderDevice = {},
): Promise<ResponderSessionContext> {
  await countResponderCall(ctx, hashToken(token), device);
  return loadResponderSession(ctx, token, device);
}

/** `requireResponderSession` without counting a call (for entry points that already counted one). */
export async function loadResponderSession(ctx: AppContext, token: string, device: DeviceCookies): Promise<ResponderSessionContext> {
  const link = await requireLiveLink(ctx, token, device.ownerSessionToken);
  const session = await findDeviceSession(ctx, link, device.resumeToken);
  if (!session) throw new AppError("unauthorized", CONSENT_REQUIRED_MESSAGE);
  return { link, session, participants: participantsFor(link) };
}

/** This device's session on this link, if its resume token matches one. Tokens for other links never match. */
export async function findDeviceSession(
  ctx: Pick<AppContext, "db">,
  link: LinkRecord,
  resumeToken: string | undefined,
): Promise<ResponderSessionRow | null> {
  if (!resumeToken || !isWellFormedToken(resumeToken, SECRET_TOKEN_BYTES)) return null;
  const [row] = await ctx.db
    .select()
    .from(responderSessions)
    .where(and(eq(responderSessions.resumeTokenHash, hashToken(resumeToken)), eq(responderSessions.requestId, link.requestId)))
    .limit(1);
  return row ?? null;
}

/** The interview a response has, if any (at most one per response). */
export async function findResponseInterview(ctx: Pick<AppContext, "db">, responseId: string): Promise<InterviewRow | undefined> {
  const [row] = await ctx.db.select().from(interviews).where(eq(interviews.responseId, responseId)).limit(1);
  return row;
}

/**
 * Deletes everything one device sent on a link and the device's session: its response (pooled or
 * shadow), whose theme items and interview (with the transcript) go with it by cascade. Nothing
 * from any other device is touched. Run it inside the caller's transaction.
 */
export async function deleteDeviceData(ctx: Pick<AppContext, "db">, sessionId: string): Promise<void> {
  await ctx.db.delete(responses).where(eq(responses.responderSessionId, sessionId));
  await ctx.db.delete(responderSessions).where(eq(responderSessions.id, sessionId));
}

/** What the interview needs about the link. The requester is the link's owner. */
export function participantsFor(link: LiveLink): InterviewParticipants {
  return {
    requestId: link.requestId,
    userId: link.requesterId,
    firstName: link.firstName,
    pronoun: link.pronoun,
    dateOfDate: link.dateOfDate,
    context: link.context,
  };
}

async function createDeviceSession(ctx: AppContext, link: LiveLink): Promise<{ token: string; expiresAt: Date }> {
  const resumeToken = randomToken(SECRET_TOKEN_BYTES);
  const now = ctx.clock.now();
  await ctx.db.insert(responderSessions).values({
    id: randomUUID(),
    requestId: link.requestId,
    consentVersion: CONSENT_VERSION,
    ageConfirmedAt: now,
    resumeTokenHash: hashToken(resumeToken),
    createdAt: now,
  });
  return { token: resumeToken, expiresAt: link.expiresAt };
}

// ---------------------------------------------------------------------------
// Cookies
// ---------------------------------------------------------------------------

/**
 * The resume cookie's name for a link: rs_ plus the first 16 hex characters of the token's hash,
 * so each link has its own cookie and the name never contains the token.
 */
export function resumeCookieName(token: string): string {
  return `${RESUME_COOKIE_PREFIX}${hashToken(token).slice(0, 16)}`;
}

/** Set-Cookie for a link's resume cookie. It lives until the link expires; after that it's useless. */
export function resumeCookie(ctx: Pick<AppContext, "config" | "clock">, token: string, value: string, expiresAt: Date): string {
  const maxAgeSeconds = Math.max(0, (expiresAt.getTime() - ctx.clock.now().getTime()) / 1000);
  return serializeCookie(resumeCookieName(token), value, { ...cookieAttributes(ctx), maxAgeSeconds });
}

/** Set-Cookie that removes a link's resume cookie (after under-18 or "This wasn't me"). */
export function clearResumeCookie(ctx: Pick<AppContext, "config">, token: string): string {
  return clearCookie(resumeCookieName(token), cookieAttributes(ctx));
}

/**
 * Set-Cookie for the "rb" browser cookie: a random value, 30 days. Read only to make keyed hashes:
 * for the self-answering check (grouping.ts), and for the rate-limit budget when a request has no
 * usable IP (link.ts). The value itself is never stored.
 */
export function browserCookie(ctx: Pick<AppContext, "config">, value: string = randomToken(BROWSER_COOKIE_BYTES)): string {
  return serializeCookie(BROWSER_COOKIE, value, {
    ...cookieAttributes(ctx),
    maxAgeSeconds: (BROWSER_COOKIE_MAX_AGE_DAYS * DAY_MS) / 1000,
  });
}

/**
 * Every Set-Cookie the consent route sends: the new resume cookie, the removal of an ended one,
 * and the rb cookie when the browser doesn't have a valid one yet. Nothing is set for under 18.
 */
export function consentCookies(
  ctx: Pick<AppContext, "config" | "clock">,
  token: string,
  outcome: ConsentOutcome,
  currentBrowserCookie: string | undefined,
): string[] {
  const cookies: string[] = [];
  if (outcome.resume) cookies.push(resumeCookie(ctx, token, outcome.resume.token, outcome.resume.expiresAt));
  if (outcome.sessionEnded) cookies.push(clearResumeCookie(ctx, token));
  if ("ok" in outcome.result && !isBrowserCookieValue(currentBrowserCookie)) cookies.push(browserCookie(ctx));
  return cookies;
}

/**
 * Reads what a responder route passes to these services: the link's resume cookie, the requester
 * session cookie (owner preview only), the rb cookie and the client IP. The IP itself stays in
 * memory: the rate limits and the self-answering check store only keyed hashes of its network.
 * `trustedIpHeader` is ctx.config.clientIpHeader (see clientIp in http.ts).
 */
export function readResponderDevice(request: Request, token: string, trustedIpHeader: string | null = null): ResponderDevice {
  return {
    resumeToken: readCookie(request, resumeCookieName(token)),
    ownerSessionToken: readCookie(request, SESSION_COOKIE),
    rbCookie: readCookie(request, BROWSER_COOKIE),
    ip: clientIp(request, trustedIpHeader),
  };
}

/**
 * readResponderDevice for the /r/{token} page, which gets the request's headers from next/headers
 * rather than a Request, so the page and the routes read a device the same way. Only the headers
 * are read; the URL is a placeholder.
 */
export function readResponderDeviceFromHeaders(headers: Headers, token: string, trustedIpHeader: string | null = null): ResponderDevice {
  return readResponderDevice(new Request("http://localhost/", { headers }), token, trustedIpHeader);
}

/** HttpOnly (set by serializeCookie), SameSite=Lax, Path=/, Secure as the session cookies are (cookiesAreSecure). */
function cookieAttributes(ctx: Pick<AppContext, "config">): Omit<CookieOptions, "maxAgeSeconds"> {
  return { path: "/", sameSite: "Lax", secure: cookiesAreSecure(ctx) };
}

/** A garbled cookie (bad percent-encoding) reads as absent rather than failing the request. */
function readCookie(request: Request, name: string): string | undefined {
  try {
    return getCookie(request, name) || undefined;
  } catch {
    return undefined;
  }
}
