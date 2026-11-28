import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import type { AppContext } from "../context";
import { DAY_MS, MINUTE_MS } from "../clock";
import { responses } from "../db/schema";
import { networkOf } from "../ip";
import { isBrowserCookieValue } from "./session";

/**
 * Self-answering defense (spec: Privacy > requester answers their own links): a browser or network
 * that answered one of a requester's links in the last 24 hours counts as the same responder when
 * it answers another. The responses get one random `responder_group_id`, and pooling counts the
 * group as one responder. A requester (or one friend) answering several of their own links then
 * can't manufacture the 2 responders a theme needs. The 24 hours run from that browser's or
 * network's latest answer, not its first, so answers spaced under a day apart stay one responder
 * however long the chain gets.
 *
 * What it remembers lives only in this process's memory, for 24 hours: HMAC-SHA256 keys (with a
 * secret made at process start) over the requester id plus the rb cookie or the network (the IP;
 * for IPv6 its /64, see networkOf), each pointing at the latest response from that signal. The
 * cookie value, the IP and the keys are never written to the database or logs; only the random
 * group id is stored. Per-process, like the rate limiter: acceptable for the MVP, and a restart
 * only forgets, never mis-groups.
 */

export const GROUPING_WINDOW_MS = DAY_MS;
/** Hard cap so a flood of answers can't grow memory without bound; the oldest entries go first. */
export const GROUPING_MAX_ENTRIES = 100_000;
const SWEEP_EVERY_MS = MINUTE_MS;

interface Entry {
  responseId: string;
  expiresAt: number;
}

let secret: Buffer = randomBytes(32);
/**
 * Insertion order is expiry order, which the cap relies on: every entry gets the same window, and
 * remember() deletes a key before setting it again, so a refreshed key moves to the newest end.
 */
const entries = new Map<string, Entry>();
let lastSweepAt = 0;

export interface GroupingInput {
  requesterId: string;
  /** The link's newly pooled response. */
  responseId: string;
  rbCookie?: string;
  /** The client IP; only its network is used. */
  ip?: string;
}

/**
 * Runs when a link's pooled response is first created. On a hit for another response of the same
 * requester, groups them (reusing a group id one already has, else a new random one). Hit or miss,
 * every signal of this answer is then remembered for 24 hours from now, pointing at this response.
 */
export async function groupResponse(ctx: Pick<AppContext, "db" | "clock">, input: GroupingInput): Promise<void> {
  const now = ctx.clock.now().getTime();
  sweepExpired(now);
  const keys = signalKeys(input);
  if (keys.length === 0) return;

  const matchedIds = new Set<string>();
  for (const key of keys) {
    const entry = entries.get(key);
    if (entry && entry.expiresAt > now && entry.responseId !== input.responseId) matchedIds.add(entry.responseId);
  }
  if (matchedIds.size > 0) await groupWith(ctx, input, [...matchedIds]);

  for (const key of keys) remember(key, input.responseId, now);
}

/** For tests: forgets everything and makes a new secret, as a process restart would. */
export function resetGrouping(): void {
  entries.clear();
  secret = randomBytes(32);
  lastSweepAt = 0;
}

/**
 * Puts this response and the matched ones (those that still exist and are pooled) in one group,
 * merging any groups they were already in. A released response is frozen (its report is out), so
 * it is never given a group id or moved to another: one with a group lends that group to this
 * answer, and one without counts as a miss.
 */
async function groupWith(ctx: Pick<AppContext, "db">, input: GroupingInput, matchedIds: string[]): Promise<void> {
  const rows = await ctx.db
    .select({ id: responses.id, groupId: responses.responderGroupId, reportId: responses.reportId })
    .from(responses)
    .where(
      and(
        eq(responses.userId, input.requesterId),
        eq(responses.isShadow, false),
        inArray(responses.id, [input.responseId, ...matchedIds]),
      ),
    );
  if (!rows.some((row) => row.id === input.responseId)) return;
  const matched = rows.filter((row) => row.id !== input.responseId && (row.reportId === null || row.groupId !== null));
  if (matched.length === 0) return;

  const existingGroups = [...new Set(rows.map((row) => row.groupId).filter((id): id is string => id !== null))];
  const groupId = (await groupHoldingReleased(ctx, input.requesterId, existingGroups)) ?? existingGroups[0] ?? randomUUID();
  const members = inArray(responses.id, [input.responseId, ...matched.map((row) => row.id)]);
  const mergedGroups = existingGroups.filter((id) => id !== groupId);
  await ctx.db
    .update(responses)
    .set({ responderGroupId: groupId })
    .where(
      and(
        eq(responses.userId, input.requesterId),
        isNull(responses.reportId),
        mergedGroups.length > 0 ? or(members, inArray(responses.responderGroupId, mergedGroups)) : members,
      ),
    );
}

/**
 * When groups merge, one that holds a released response keeps its id, since that response can't
 * move: the merge then splits no group. Only two such groups meeting leaves the other's released
 * responses behind.
 */
async function groupHoldingReleased(ctx: Pick<AppContext, "db">, requesterId: string, groupIds: string[]): Promise<string | null> {
  if (groupIds.length < 2) return null;
  const [row] = await ctx.db
    .select({ groupId: responses.responderGroupId })
    .from(responses)
    .where(and(eq(responses.userId, requesterId), inArray(responses.responderGroupId, groupIds), isNotNull(responses.reportId)))
    .limit(1);
  return row?.groupId ?? null;
}

/** One key per usable signal. A missing or malformed cookie and an unusable IP give no key. */
function signalKeys(input: GroupingInput): string[] {
  const keys: string[] = [];
  if (isBrowserCookieValue(input.rbCookie)) keys.push(keyFor(input.requesterId, "browser", input.rbCookie));
  const network = networkOf(input.ip);
  if (network !== null) keys.push(keyFor(input.requesterId, "net", network));
  return keys;
}

/** Scoped to the requester, so different requesters' responses can never share a key. */
function keyFor(requesterId: string, kind: "browser" | "net", value: string): string {
  return createHmac("sha256", secret).update(`${requesterId}:${kind}:${value}`).digest("hex");
}

function remember(key: string, responseId: string, now: number): void {
  entries.delete(key);
  if (entries.size >= GROUPING_MAX_ENTRIES) {
    const oldest = entries.keys().next();
    if (!oldest.done) entries.delete(oldest.value);
  }
  entries.set(key, { responseId, expiresAt: now + GROUPING_WINDOW_MS });
}

function sweepExpired(now: number): void {
  // A clock that stepped backwards sweeps at once rather than pausing until it catches up.
  if (now >= lastSweepAt && now - lastSweepAt < SWEEP_EVERY_MS) return;
  lastSweepAt = now;
  for (const [key, entry] of entries) {
    if (entry.expiresAt <= now) entries.delete(key);
  }
}
