import { and, asc, eq, inArray, isNotNull, isNull, lte, sql, type SQL } from "drizzle-orm";
import type { ReportContent, ReportLine } from "@/lib/contracts";
import { KINDS, POLARITIES, POOLING, STAGES, STAGE_LABELS, type Kind, type Polarity, type Stage } from "@/lib/domain";
import { displayLine, isTaxonomyCode, kindForCode } from "@/lib/taxonomy";
import type { AppContext } from "../context";
import type { Db } from "../db/client";
import { interviews, responses, safetyReports, themeItems } from "../db/schema";
import { ALL_TIME_PERIOD, eligibilityCutoff, isPeriod } from "./periods";

/**
 * Pooling: turns eligible responses into report content (spec: Themes, pooling and reports; core
 * rules 4 and 5). `buildReportContent` is pure, so a report depends only on the coded themes it is
 * given, and the same rules serve the monthly reports and the all-time view. The loaders at the
 * bottom are the only place that decides which responses a report may see.
 *
 * Privacy: the content it builds holds only taxonomy codes, fixed display lines, stage labels and
 * counts: no ids, paraphrases, other.* labels, timestamps or anything about a single response. The
 * ids in PoolResponse exist only for counting and for marking which responses a report used.
 */

export type ItemSource = "quick" | "interview";

/** One coded theme item, as pooling sees it (never the paraphrase). */
export interface PoolItem {
  code: string;
  polarity: Polarity;
  kind: Kind;
  stage: Stage;
  source: ItemSource;
}

/** One eligible response: everything one responder sent through one link. */
export interface PoolResponse {
  responseId: string;
  requestId: string;
  /**
   * Who answered, for counting: the responder group id when the same browser or network answered
   * several of this requester's links (they count as one responder), else the response id.
   */
  identity: string;
  turningPointStage: Stage | null;
  items: PoolItem[];
}

type Sections = ReportContent["sections"];
type SectionKey = keyof Sections;
type NotShown = ReportContent["notShown"];
type InterestChange = ReportContent["interestChanged"][number];

/** All of one code-and-polarity's items, kept per responder identity so each identity counts once. */
interface ThemeGroup {
  code: string;
  polarity: Polarity;
  itemsByIdentity: Map<string, PoolItem[]>;
}

// ---------------------------------------------------------------------------
// The pure report builder
// ---------------------------------------------------------------------------

/**
 * Builds a report from eligible responses, or returns null when the pool is too small to release:
 * fewer than 3 responders or fewer than 3 different links (the responses then roll into the next
 * month). Responses with no theme items don't count at all.
 *
 * `responses` should be in completion order (the loaders sort them): a responder who answered
 * several links contributes the turning point of their first one that names a stage. Everything
 * else is independent of order.
 *
 * The "everyone answered" guard needs the requester's link counts, so the release applies it.
 */
export function buildReportContent(input: { period: string; responses: readonly PoolResponse[] }): ReportContent | null {
  if (!isPeriod(input.period) && input.period !== ALL_TIME_PERIOD) throw new Error("Invalid report period");

  const counted = countedResponses(input.responses);
  const byIdentity = groupByIdentity(counted);
  if (!meetsReportThresholds(counted, byIdentity.size)) return null;

  const n = byIdentity.size;
  const shown: ReportLine[] = [];
  const notShown: NotShown = { total: 0, fixable: 0, fit: 0 };
  for (const group of themeGroups(byIdentity)) {
    const line = shownLine(group, n);
    if (line) shown.push(line);
    else countHidden(notShown, group);
  }

  return {
    version: 1,
    period: input.period,
    nResponses: n,
    sections: intoSections(shown),
    interestChanged: interestChanged(byIdentity),
    notShown,
  };
}

/** The responses that count toward a report: a response with no theme items never does. */
export function countedResponses(pool: readonly PoolResponse[]): PoolResponse[] {
  return pool.filter((response) => response.items.length > 0);
}

/** Grouped responses are one responder everywhere (N, thresholds, every 2-responder rule). */
function groupByIdentity(pool: readonly PoolResponse[]): Map<string, PoolResponse[]> {
  const byIdentity = new Map<string, PoolResponse[]>();
  for (const response of pool) {
    const list = byIdentity.get(response.identity);
    if (list) list.push(response);
    else byIdentity.set(response.identity, [response]);
  }
  return byIdentity;
}

/** Core rule 4: at least 3 responders, from at least 3 different links. */
function meetsReportThresholds(counted: readonly PoolResponse[], responders: number): boolean {
  const links = new Set(counted.map((response) => response.requestId)).size;
  return responders >= POOLING.minResponsesPerReport && links >= POOLING.minRequestsPerReport;
}

/**
 * Groups items by code and polarity, per identity. A code a responder raised in both the quick
 * option and the interview lands under one identity, so it counts once; the same code with the
 * opposite polarity is a different group, so it counts once on each side.
 */
function themeGroups(byIdentity: Map<string, PoolResponse[]>): ThemeGroup[] {
  const groups = new Map<string, ThemeGroup>();
  for (const [identity, identityResponses] of byIdentity) {
    for (const item of identityResponses.flatMap((response) => response.items)) {
      const key = JSON.stringify([item.code, item.polarity]);
      let group = groups.get(key);
      if (!group) {
        group = { code: item.code, polarity: item.polarity, itemsByIdentity: new Map() };
        groups.set(key, group);
      }
      const items = group.itemsByIdentity.get(identity);
      if (items) items.push(item);
      else group.itemsByIdentity.set(identity, [item]);
    }
  }
  return [...groups.values()];
}

/**
 * The fixed line a group may be shown with: only taxonomy codes, and only on a side that has a
 * display line. other.<label> codes and unused sides are never shown, however many raised them.
 */
function showableText(code: string, polarity: Polarity): string | null {
  return isTaxonomyCode(code) ? displayLine(code, polarity) : null;
}

/** The report line for a group, or null when it stays hidden (not showable, or fewer than 2 responders). */
function shownLine(group: ThemeGroup, n: number): ReportLine | null {
  const text = showableText(group.code, group.polarity);
  const count = group.itemsByIdentity.size;
  if (text === null || count < POOLING.minRespondersPerTheme) return null;

  const perIdentity = [...group.itemsByIdentity.values()];
  const stage = uniqueTopChoice(perIdentity.map(identityStage), POOLING.minRespondersPerStage);
  const kind = uniqueTopChoice(perIdentity.map(identityKind), POOLING.minRespondersPerTheme) ?? kindForCode(group.code);
  return {
    code: group.code,
    polarity: group.polarity,
    kind,
    line: text,
    stage,
    stageLabel: stage === null ? null : STAGE_LABELS[stage],
    count,
    of: n,
  };
}

/**
 * The items an identity's stage and kind are read from: its interview items when it has any (the
 * interview is the more considered answer), else its quick taps.
 */
function preferredItems(items: readonly PoolItem[]): readonly PoolItem[] {
  const fromInterview = items.filter((item) => item.source === "interview");
  return fromInterview.length > 0 ? fromInterview : items;
}

/**
 * The stage an identity gives a group. Unspecified gives nothing; so do preferred items that
 * disagree (one person's mixed answer is no evidence for either stage).
 */
function identityStage(items: readonly PoolItem[]): Stage | null {
  return onlyValue(preferredItems(items).map((item) => item.stage).filter((stage) => stage !== "unspecified"));
}

/** The kind an identity gives a group, or null when its preferred items disagree. */
function identityKind(items: readonly PoolItem[]): Kind | null {
  return onlyValue(preferredItems(items).map((item) => item.kind));
}

/** The single distinct value in `values`, or null if there are none or several. */
function onlyValue<T>(values: readonly T[]): T | null {
  const distinct = new Set(values);
  return distinct.size === 1 ? (values[0] ?? null) : null;
}

/**
 * The choice made by the most identities, if at least `min` made it and no other choice ties it.
 * A tie shows nothing rather than picking one, so the result never depends on input order.
 */
function uniqueTopChoice<T>(choices: readonly (T | null)[], min: number): T | null {
  const tally = new Map<T, number>();
  for (const choice of choices) if (choice !== null) tally.set(choice, (tally.get(choice) ?? 0) + 1);

  let best: T | null = null;
  let bestCount = 0;
  let tied = false;
  for (const [choice, count] of tally) {
    if (count > bestCount) {
      best = choice;
      bestCount = count;
      tied = false;
    } else if (count === bestCount) {
      tied = true;
    }
  }
  return !tied && bestCount >= min ? best : null;
}

/**
 * Hidden comments are reported only as a total split into fixable and fit. Each hidden
 * (identity, group) pair counts once: the one responder behind a showable code, or every
 * responder behind a code that can't be shown. No-spark and own-situation ones count only in the total.
 */
function countHidden(totals: NotShown, group: ThemeGroup): void {
  for (const items of group.itemsByIdentity.values()) {
    totals.total += 1;
    const kind = identityKind(items) ?? kindForCode(group.code);
    if (kind === "fixable") totals.fixable += 1;
    else if (kind === "fit") totals.fit += 1;
  }
}

/** Positives first; negatives by kind, so fit items read as fit rather than as something to fix. */
function sectionFor(line: ReportLine): SectionKey {
  if (line.polarity === "positive") return "works";
  if (line.kind === "fixable") return "workOn";
  if (line.kind === "fit") return "fit";
  return "other";
}

function intoSections(lines: readonly ReportLine[]): Sections {
  const sections: Sections = { works: [], workOn: [], fit: [], other: [] };
  for (const line of lines) sections[sectionFor(line)].push(line);
  for (const key of Object.keys(sections) as SectionKey[]) sections[key].sort(compareLines);
  return sections;
}

/** Most-raised first, then alphabetical; compared by code unit so the order never depends on locale. */
function compareLines(a: ReportLine, b: ReportLine): number {
  return b.count - a.count || compareText(a.line, b.line) || compareText(a.code, b.code) || compareText(a.polarity, b.polarity);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * "Where interest changed": each responder counts once, with the first stage named among their
 * responses; only stages at least 2 responders chose are shown.
 */
function interestChanged(byIdentity: Map<string, PoolResponse[]>): InterestChange[] {
  const tally = new Map<Stage, number>();
  for (const identityResponses of byIdentity.values()) {
    const stage = identityResponses
      .map((response) => response.turningPointStage)
      .find((value): value is Stage => value !== null && value !== "unspecified");
    if (stage) tally.set(stage, (tally.get(stage) ?? 0) + 1);
  }
  return [...tally]
    .filter(([, count]) => count >= POOLING.minRespondersPerStage)
    .sort(([stageA, countA], [stageB, countB]) => countB - countA || STAGES.indexOf(stageA) - STAGES.indexOf(stageB))
    .map(([stage, count]) => ({ stage, label: STAGE_LABELS[stage], count }));
}

// ---------------------------------------------------------------------------
// Loading pool responses from the database
// ---------------------------------------------------------------------------

type DbCtx = Pick<AppContext, "db">;

/**
 * Responses that may still go into a monthly report: the link's pooled response (never a second
 * device's shadow), not excluded or flagged for safety, self-harm or a minor, and with at least one
 * theme item. The last two checks repeat what the response flags should already say, on purpose: a
 * flagged interview, or any safety report sent through the link, keeps the whole response out even
 * if the response itself was never marked (spec: Pooling and release > What counts). A response
 * that passed them and was released is never checked again (loadReleasedPoolResponses).
 */
function poolableConditions(): SQL[] {
  return [
    eq(responses.isShadow, false),
    isNull(responses.excludedReason),
    eq(responses.safetyFlag, false),
    eq(responses.minorFlag, false),
    sql`exists (select 1 from ${themeItems} where ${themeItems.responseId} = ${responses.id})`,
    sql`not exists (select 1 from ${interviews} where ${interviews.responseId} = ${responses.id} and (${interviews.safetyFlag} or ${interviews.selfHarmFlag} or ${interviews.minorFlag}))`,
    sql`not exists (select 1 from ${safetyReports} where ${safetyReports.requestId} = ${responses.requestId})`,
  ];
}

/** Poolable responses not yet in any report, completed at least 7 x 24 hours before the release instant. */
function eligibleForPeriodConditions(period: string): SQL[] {
  return [
    ...poolableConditions(),
    isNull(responses.reportId),
    isNotNull(responses.completedAt),
    lte(responses.completedAt, eligibilityCutoff(period)),
  ];
}

/** Requesters with at least one response eligible for the period's report, in a stable order. */
export async function listRequestersWithEligibleResponses(ctx: DbCtx, period: string): Promise<string[]> {
  const rows = await ctx.db
    .selectDistinct({ userId: responses.userId })
    .from(responses)
    .where(and(...eligibleForPeriodConditions(period)))
    .orderBy(asc(responses.userId));
  return rows.map((row) => row.userId);
}

/**
 * The requester's responses eligible for the period's report (rule 1), in completion order.
 * `lock` holds the rows until the caller's transaction ends, so nothing changes them mid-release.
 */
export async function loadEligiblePoolResponses(
  ctx: DbCtx,
  userId: string,
  period: string,
  options: { lock?: boolean } = {},
): Promise<PoolResponse[]> {
  return loadPoolResponses(ctx.db, and(eq(responses.userId, userId), ...eligibleForPeriodConditions(period)), options);
}

/**
 * Every response of the requester's already in a released report, for the all-time view, each as it
 * stood at its release. A released response is frozen: it passed the poolable checks to be released
 * (so it was never a shadow), and they are not applied again. Nothing a responder does afterwards
 * may change what the requester sees: a safety report filed after the release stays with
 * moderation, because dropping the response from the next view would show the requester that one of
 * their released responders reported, and which codes that person had raised (CLAUDE.md invariants
 * 4 and 7).
 */
export async function loadReleasedPoolResponses(ctx: DbCtx, userId: string): Promise<PoolResponse[]> {
  return loadPoolResponses(ctx.db, and(eq(responses.userId, userId), isNotNull(responses.reportId)), {});
}

async function loadPoolResponses(db: Db, where: SQL | undefined, options: { lock?: boolean }): Promise<PoolResponse[]> {
  const query = db
    .select({
      id: responses.id,
      requestId: responses.requestId,
      groupId: responses.responderGroupId,
      turningPointStage: responses.turningPointStage,
    })
    .from(responses)
    .where(where)
    .orderBy(asc(responses.completedAt), asc(responses.id));
  // "No key update" blocks other writers of these rows without blocking inserts that reference them.
  const rows = options.lock ? await query.for("no key update") : await query;
  if (rows.length === 0) return [];

  const itemsByResponse = await loadItems(db, rows.map((row) => row.id));
  return rows.map((row) => ({
    responseId: row.id,
    requestId: row.requestId,
    identity: row.groupId ?? row.id,
    turningPointStage: asStage(row.turningPointStage),
    items: itemsByResponse.get(row.id) ?? [],
  }));
}

/** Theme items for the responses: codes and their attributes only, never paraphrases. */
async function loadItems(db: Db, responseIds: string[]): Promise<Map<string, PoolItem[]>> {
  const rows = await db
    .select({
      responseId: themeItems.responseId,
      code: themeItems.code,
      polarity: themeItems.polarity,
      kind: themeItems.kind,
      stage: themeItems.stage,
      source: themeItems.source,
    })
    .from(themeItems)
    .where(inArray(themeItems.responseId, responseIds));

  const byResponse = new Map<string, PoolItem[]>();
  for (const row of rows) {
    const item = toPoolItem(row);
    if (!item) continue; // Unknown vocabulary can't be pooled safely; the database constraints make this unreachable.
    const list = byResponse.get(row.responseId);
    if (list) list.push(item);
    else byResponse.set(row.responseId, [item]);
  }
  return byResponse;
}

function toPoolItem(row: { code: string; polarity: string; kind: string; stage: string; source: string }): PoolItem | null {
  const stage = asStage(row.stage);
  if (!isPolarity(row.polarity) || !isKind(row.kind) || stage === null || !isSource(row.source)) return null;
  return { code: row.code, polarity: row.polarity, kind: row.kind, stage, source: row.source };
}

function asStage(value: string | null): Stage | null {
  return value !== null && (STAGES as readonly string[]).includes(value) ? (value as Stage) : null;
}

function isPolarity(value: string): value is Polarity {
  return (POLARITIES as readonly string[]).includes(value);
}

function isKind(value: string): value is Kind {
  return (KINDS as readonly string[]).includes(value);
}

function isSource(value: string): value is ItemSource {
  return value === "quick" || value === "interview";
}
