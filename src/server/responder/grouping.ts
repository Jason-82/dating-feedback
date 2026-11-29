import { randomUUID } from "node:crypto";
import { and, eq, gt, inArray, isNotNull, isNull, lte, ne, or } from "drizzle-orm";
import type { AppContext } from "../context";
import { addMs, DAY_MS } from "../clock";
import { groupingSignals, responses } from "../db/schema";
import { networkOf } from "../ip";
import { isBrowserCookieValue } from "./session";

/**
 * Self-answering defense (spec: Privacy > requester answers their own links): a browser or network
 * that answered one of a requester's links in the last 24 hours counts as the same responder when
 * it answers another. The responses get one random `responder_group_id`, and pooling counts the
 * group as one responder. A requester (or one friend) answering several of their own links then
 * can't manufacture the 2 responders a theme needs.
 *
 * What it remembers is in Postgres (grouping_signals), so every app instance sees the same thing:
 * for each pooled answer, one row per signal (the rb cookie, and the network: the IP, or for IPv6
 * its /64, see networkOf) holding a keyed hash of the requester and that signal
 * (ctx.crypto.keyedHash), the response it came from, and an expiry 24 hours after the answer. Every
 * answer keeps its own rows, so the window runs from each answer: answers spaced under a day apart
 * stay one responder however long the chain gets, and deleting one answer ("This wasn't me", or
 * under 18) never breaks the link back to an earlier answer that still exists. The cookie value and
 * the IP are never stored or logged; only keyed hashes and the random group id are. Rows go with
 * their response or account, and on the first job tick after they expire.
 *
 * Outside production the check can go by the browser cookie alone, or be off (config.selfAnswerCheck).
 * Off, nothing is remembered and every answer counts as a different person: the test environment's
 * default, where one person plays every pretend responder.
 */

export const GROUPING_WINDOW_MS = DAY_MS;

/** Keyed-hash namespace of the signal keys. */
const SIGNAL_KEY_NAMESPACE = "grouping";

type GroupingCtx = Pick<AppContext, "db" | "clock" | "crypto" | "config">;

export interface GroupingInput {
  requesterId: string;
  /** The link's newly pooled response. */
  responseId: string;
  rbCookie?: string;
  /** The client IP; only its network is used. */
  ip?: string;
}

/**
 * Runs when a link's pooled response is first created. Remembers every signal of this answer for
 * 24 hours, then groups it with the requester's other responses that share a signal and whose
 * window is still open (reusing a group id one of them has, else a new random one). Remembering
 * first means two answers arriving at once still find each other. With the check off it does
 * nothing at all: no signal is kept.
 */
export async function groupResponse(ctx: GroupingCtx, input: GroupingInput): Promise<void> {
  if (ctx.config.selfAnswerCheck === "off") return;
  const keys = signalKeys(ctx, input);
  if (keys.length === 0) return;
  const now = ctx.clock.now();
  await remember(ctx, input, keys, now);
  const matchedIds = await recentAnswersSharing(ctx, input, keys, now);
  if (matchedIds.length > 0) await groupWith(ctx, input, matchedIds);
}

/** For the job ticks: deletes signals whose 24 hours are up. Returns how many. */
export async function purgeExpiredGroupingSignals(ctx: Pick<AppContext, "db" | "clock">): Promise<number> {
  const deleted = await ctx.db
    .delete(groupingSignals)
    .where(lte(groupingSignals.expiresAt, ctx.clock.now()))
    .returning({ id: groupingSignals.id });
  return deleted.length;
}

/** One row per signal of this answer, open for the next 24 hours. */
async function remember(ctx: GroupingCtx, input: GroupingInput, keys: string[], now: Date): Promise<void> {
  const expiresAt = addMs(now, GROUPING_WINDOW_MS);
  await ctx.db
    .insert(groupingSignals)
    .values(keys.map((key) => ({ id: randomUUID(), userId: input.requesterId, responseId: input.responseId, key, expiresAt })));
}

/**
 * The requester's other responses with one of these signals in the last 24 hours. Rows of deleted
 * responses went with them; groupWith checks the rest (still pooled, never a shadow).
 */
async function recentAnswersSharing(ctx: GroupingCtx, input: GroupingInput, keys: string[], now: Date): Promise<string[]> {
  const rows = await ctx.db
    .selectDistinct({ responseId: groupingSignals.responseId })
    .from(groupingSignals)
    .where(
      and(
        inArray(groupingSignals.key, keys),
        gt(groupingSignals.expiresAt, now),
        eq(groupingSignals.userId, input.requesterId),
        ne(groupingSignals.responseId, input.responseId),
      ),
    );
  return rows.map((row) => row.responseId);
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

/** One key per usable signal. A missing or malformed cookie, an unusable IP, or a check by browser alone give no key for it. */
function signalKeys(ctx: GroupingCtx, input: GroupingInput): string[] {
  const keys: string[] = [];
  if (isBrowserCookieValue(input.rbCookie)) keys.push(keyFor(ctx, input.requesterId, "browser", input.rbCookie));
  const network = ctx.config.selfAnswerCheck === "full" ? networkOf(input.ip) : null;
  if (network !== null) keys.push(keyFor(ctx, input.requesterId, "net", network));
  return keys;
}

/** Scoped to the requester, so different requesters' responses can never share a key. */
function keyFor(ctx: GroupingCtx, requesterId: string, kind: "browser" | "net", value: string): string {
  return ctx.crypto.keyedHash(SIGNAL_KEY_NAMESPACE, `${requesterId}:${kind}:${value}`);
}
