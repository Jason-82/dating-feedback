import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray, or } from "drizzle-orm";
import type { AppContext } from "../context";
import { DAY_MS, MINUTE_MS } from "../clock";
import { responses } from "../db/schema";
import { isBrowserCookieValue } from "./session";

/**
 * Self-answering defense (spec: Privacy > requester answers their own links): when the same browser
 * or network answers two of one requester's links within 24 hours, both responses get one random
 * `responder_group_id`, and pooling counts the group as one responder. A requester (or one friend)
 * answering several of their own links then can't manufacture the 2 responders a theme needs.
 *
 * What it remembers lives only in this process's memory, for 24 hours: HMAC-SHA256 keys (with a
 * secret made at process start) over the requester id plus the rb cookie or the IP, each pointing
 * at a response id. The cookie value, the IP and the keys are never written to the database or
 * logs; only the random group id is stored. Per-process, like the rate limiter: acceptable for
 * the MVP, and a restart only forgets, never mis-groups.
 */

export const GROUPING_WINDOW_MS = DAY_MS;
/** Hard cap so a flood of answers can't grow memory without bound; the oldest entries go first. */
const MAX_ENTRIES = 100_000;
const SWEEP_EVERY_MS = MINUTE_MS;

interface Entry {
  responseId: string;
  expiresAt: number;
}

let secret: Buffer = randomBytes(32);
/** Insertion order is expiry order (every entry gets the same window), which the cap relies on. */
const entries = new Map<string, Entry>();
let lastSweepAt = 0;

export interface GroupingInput {
  requesterId: string;
  /** The link's newly pooled response. */
  responseId: string;
  rbCookie?: string;
  ip?: string;
}

/**
 * Runs when a link's pooled response is first created. On a hit for another response of the same
 * requester, groups the two (reusing a group id either already has, else a new random one); on a
 * miss, remembers this response under the signal for 24 hours.
 */
export async function groupResponse(ctx: Pick<AppContext, "db" | "clock">, input: GroupingInput): Promise<void> {
  const now = ctx.clock.now().getTime();
  sweepExpired(now);
  const keys = signalKeys(input);
  if (keys.length === 0) return;

  const matches = new Map<string, string>();
  for (const key of keys) {
    const entry = entries.get(key);
    if (entry && entry.expiresAt > now && entry.responseId !== input.responseId) matches.set(key, entry.responseId);
  }
  const grouped = matches.size > 0 ? await groupWith(ctx, input, [...new Set(matches.values())]) : new Set<string>();

  // A key that matched a response which still exists stays pointed at it (that response is now in
  // this group); a miss, or a match on a response since deleted, remembers this response instead.
  for (const key of keys) {
    const matched = matches.get(key);
    if (matched === undefined || !grouped.has(matched)) remember(key, input.responseId, now);
  }
}

/** For tests: forgets everything and makes a new secret, as a process restart would. */
export function resetGrouping(): void {
  entries.clear();
  secret = randomBytes(32);
  lastSweepAt = 0;
}

/**
 * Puts this response and the matched ones (those that still exist and are pooled) in one group,
 * merging any groups they were already in. Returns the matched ids that were grouped.
 */
async function groupWith(ctx: Pick<AppContext, "db">, input: GroupingInput, matchedIds: string[]): Promise<Set<string>> {
  const rows = await ctx.db
    .select({ id: responses.id, groupId: responses.responderGroupId })
    .from(responses)
    .where(
      and(
        eq(responses.userId, input.requesterId),
        eq(responses.isShadow, false),
        inArray(responses.id, [input.responseId, ...matchedIds]),
      ),
    );
  const found = new Set(rows.map((row) => row.id));
  const matched = matchedIds.filter((id) => found.has(id));
  if (matched.length === 0 || !found.has(input.responseId)) return new Set();

  const existingGroups = [...new Set(rows.map((row) => row.groupId).filter((id): id is string => id !== null))];
  const groupId = existingGroups[0] ?? randomUUID();
  const members = inArray(responses.id, [input.responseId, ...matched]);
  const mergedGroups = existingGroups.slice(1);
  await ctx.db
    .update(responses)
    .set({ responderGroupId: groupId })
    .where(
      and(
        eq(responses.userId, input.requesterId),
        mergedGroups.length > 0 ? or(members, inArray(responses.responderGroupId, mergedGroups)) : members,
      ),
    );
  return new Set(matched);
}

/** One key per usable signal. A missing or malformed cookie and an unknown IP give no key. */
function signalKeys(input: GroupingInput): string[] {
  const keys: string[] = [];
  if (isBrowserCookieValue(input.rbCookie)) keys.push(keyFor(input.requesterId, "browser", input.rbCookie));
  const ip = usableIp(input.ip);
  if (ip) keys.push(keyFor(input.requesterId, "net", ip));
  return keys;
}

/** Scoped to the requester, so different requesters' responses can never share a key. */
function keyFor(requesterId: string, kind: "browser" | "net", value: string): string {
  return createHmac("sha256", secret).update(`${requesterId}:${kind}:${value}`).digest("hex");
}

function usableIp(ip: string | undefined): string | null {
  const value = ip?.trim().toLowerCase();
  if (!value || value === "unknown" || value.length > 64) return null;
  return value;
}

function remember(key: string, responseId: string, now: number): void {
  entries.delete(key);
  if (entries.size >= MAX_ENTRIES) {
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
