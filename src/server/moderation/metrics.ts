import { and, eq, gte, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { AppContext } from "../context";
import { rowsOf } from "../db/client";
import { dates, interviews, reports, requesterEvents, requests, responses, safetyReports, themeItems } from "../db/schema";
import { AppError } from "../errors";
import { TEMPLATE_IDS, type TemplateId } from "@/lib/domain";

/**
 * Staff: metrics (spec: Metrics, pilot and milestones; GET /api/admin/metrics). The gate metrics
 * answer "do people answer, and are the reports useful?"; the tracked ones watch abuse and use.
 *
 * Everything here is an aggregate count over the whole service: no row, label, theme text or
 * per-requester figure is read or returned. Each ratio comes with its numerator and denominator.
 *
 * `since` limits every metric to activity from that instant on, each measured by its own start:
 * links (and their responses and interviews) by when the link was made, reports by release, safety
 * reports by when they were filed, dates by when they were logged. Response-based metrics follow
 * the links made in the period, so a response always sits over its own link.
 *
 * Definitions shared by several metrics:
 * - A response is a link's pooled response (a second device's shadow response never counts).
 *   "With content" is responses.has_content (src/server/responses/lifecycle.ts).
 * - An interview "extracted with content" is the lifecycle's own test: extraction done, at least one
 *   responder turn, no safety or minor flag.
 */

/** A share: numerator / denominator, or null when there is nothing to divide by. */
export interface Ratio {
  value: number | null;
  numerator: number;
  denominator: number;
}

export interface TemplateMetrics {
  templateId: TemplateId;
  links: number;
  stopped: number;
  wrongPerson: number;
  responsesWithContent: number;
  /** stopped / links. */
  stopRate: number | null;
  /** responsesWithContent / links: the reason templates carry ids. */
  responseRate: number | null;
}

export interface MetricsReport {
  since: string | null;
  generatedAt: string;
  /** Spec: Metrics and gate targets (gate 1, the beta). */
  gate: {
    /** Responses with content / links made. */
    responseRate: Ratio;
    /** Responses whose interview was extracted with content / responses with content. */
    interviewShare: Ratio;
    /** Extracted interviews with at least one specificity-2 item / extracted interviews. */
    specificInterviews: Ratio;
    /** Average requester rating (1 to 5) over the reports that have one. */
    reportRating: { average: number | null; ratedReports: number; releasedReports: number };
    /** Reports the requester said told them something new / reports with that answer. */
    newInformation: Ratio;
  };
  /** Spec: "Also tracked, without a gate". */
  tracked: {
    /** requester_events link_created: survives date deletion, so deleting dates can't hide links. */
    linksMade: number;
    responsesWithContent: number;
    /** Logged dates that have a link / logged dates. */
    datesWithLink: Ratio;
    /** Per message template, so stop and response rates can be compared. */
    byTemplate: TemplateMetrics[];
    /** Links answered within 10 minutes of being made / links made (spec: Privacy, self-answering). */
    fastAnswers: Ratio;
    safetyReportsPer100Links: { value: number | null; safetyReports: number; links: number };
    /** Median hours from filing to close, over the safety reports closed so far. */
    hoursToResolve: { median: number | null; resolved: number };
    /** Requesters who logged 3+ dates within some 60-day span / requesters who logged any. */
    requesterRetention: Ratio;
  };
}

/**
 * Spec (tracked metrics): "requester retention (3 or more logged dates in 60 days)". Measured over
 * any 60-day span, so the figure doesn't depend on the day it is read. Kept here until
 * src/lib/domain.ts has a home for metric definitions.
 */
export const REQUESTER_RETENTION = { minDates: 3, windowDays: 60 } as const;

/** theme_items.specificity: 0 vague, 1 general, 2 a concrete behavior or moment (spec: Extraction). */
const CONCRETE_SPECIFICITY = 2;

export async function getMetrics(ctx: Pick<AppContext, "db" | "clock">, options: { since?: Date | null } = {}): Promise<MetricsReport> {
  const since = options.since ?? null;
  if (since !== null && Number.isNaN(since.getTime())) throw new AppError("bad_request", "Invalid request: since.");

  const linksMade = await countEvents(ctx, "link_created", since);
  const fastAnswers = await countEvents(ctx, "fast_answer", since);
  const answered = await countResponses(ctx, since);
  const extracted = await countExtractedInterviews(ctx, since);
  const feedback = await countReportFeedback(ctx, since);
  const safety = await countSafetyReports(ctx, since);

  return {
    since: since?.toISOString() ?? null,
    generatedAt: ctx.clock.now().toISOString(),
    gate: {
      responseRate: ratio(answered.withContent, linksMade),
      interviewShare: ratio(answered.withInterview, answered.withContent),
      specificInterviews: ratio(extracted.specific, extracted.total),
      reportRating: { average: feedback.averageRating, ratedReports: feedback.rated, releasedReports: feedback.released },
      newInformation: ratio(feedback.newInfoYes, feedback.newInfoAnswered),
    },
    tracked: {
      linksMade,
      responsesWithContent: answered.withContent,
      datesWithLink: await countDatesWithLink(ctx, since),
      byTemplate: await countByTemplate(ctx, since),
      fastAnswers: ratio(fastAnswers, linksMade),
      safetyReportsPer100Links: {
        value: linksMade === 0 ? null : (safety.filed * 100) / linksMade,
        safetyReports: safety.filed,
        links: linksMade,
      },
      hoursToResolve: { median: safety.medianHoursToResolve, resolved: safety.resolved },
      requesterRetention: await countRetention(ctx, since),
    },
  };
}

// ---------------------------------------------------------------------------
// Counts
// ---------------------------------------------------------------------------

type Ctx = Pick<AppContext, "db">;

/** `column >= since`, or no condition for all time (drizzle's `and` drops undefined). */
function inPeriod(column: PgColumn, since: Date | null): SQL | undefined {
  return since ? gte(column, since) : undefined;
}

function ratio(numerator: number, denominator: number): Ratio {
  return { value: denominator === 0 ? null : numerator / denominator, numerator, denominator };
}

async function countEvents(ctx: Ctx, kind: "link_created" | "fast_answer", since: Date | null): Promise<number> {
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(requesterEvents)
    .where(and(eq(requesterEvents.kind, kind), inPeriod(requesterEvents.createdAt, since)));
  return row?.n ?? 0;
}

/**
 * The lifecycle's test for an interview that adds content to its response (responses/lifecycle.ts).
 * Use it only in a select that joins interviews to another table: drizzle qualifies column names
 * there, and responses has its own safety_flag and minor_flag.
 */
const interviewHasContent = sql`(${interviews.extractionStatus} = 'done' and ${interviews.turns} > 0 and not ${interviews.safetyFlag} and not ${interviews.minorFlag})`;

async function countResponses(ctx: Ctx, since: Date | null): Promise<{ withContent: number; withInterview: number }> {
  const [row] = await ctx.db
    .select({
      withContent: sql<number>`count(*)::int`,
      withInterview: sql<number>`(count(*) filter (where ${interviewHasContent}))::int`,
    })
    .from(responses)
    .innerJoin(requests, eq(requests.id, responses.requestId))
    .leftJoin(interviews, eq(interviews.responseId, responses.id))
    .where(and(eq(responses.isShadow, false), eq(responses.hasContent, true), inPeriod(requests.createdAt, since)));
  return { withContent: row?.withContent ?? 0, withInterview: row?.withInterview ?? 0 };
}

/**
 * Joins (not correlated subqueries) throughout: drizzle leaves column names unqualified in a
 * single-table select, which would silently rebind a subquery's outer reference to its own table.
 * An interview joins one row per concrete item, so both counts are distinct.
 */
async function countExtractedInterviews(ctx: Ctx, since: Date | null): Promise<{ total: number; specific: number }> {
  const [row] = await ctx.db
    .select({
      total: sql<number>`count(distinct ${interviews.id})::int`,
      specific: sql<number>`count(distinct ${themeItems.interviewId})::int`,
    })
    .from(interviews)
    .innerJoin(responses, eq(responses.id, interviews.responseId))
    .innerJoin(requests, eq(requests.id, interviews.requestId))
    .leftJoin(themeItems, and(eq(themeItems.interviewId, interviews.id), eq(themeItems.specificity, CONCRETE_SPECIFICITY)))
    .where(and(eq(responses.isShadow, false), interviewHasContent, inPeriod(requests.createdAt, since)));
  return { total: row?.total ?? 0, specific: row?.specific ?? 0 };
}

async function countReportFeedback(ctx: Ctx, since: Date | null) {
  const [row] = await ctx.db
    .select({
      released: sql<number>`count(*)::int`,
      rated: sql<number>`count(${reports.rating})::int`,
      averageRating: sql<number | null>`avg(${reports.rating})::float8`,
      newInfoAnswered: sql<number>`count(${reports.newInfo})::int`,
      newInfoYes: sql<number>`(count(*) filter (where ${reports.newInfo}))::int`,
    })
    .from(reports)
    .where(inPeriod(reports.releasedAt, since));
  return {
    released: row?.released ?? 0,
    rated: row?.rated ?? 0,
    averageRating: row?.averageRating ?? null,
    newInfoAnswered: row?.newInfoAnswered ?? 0,
    newInfoYes: row?.newInfoYes ?? 0,
  };
}

/** Filed in the period; time to resolve is the median over those closed so far (open ones have no time yet). */
async function countSafetyReports(ctx: Ctx, since: Date | null) {
  const [row] = await ctx.db
    .select({
      filed: sql<number>`count(*)::int`,
      resolved: sql<number>`count(${safetyReports.resolvedAt})::int`,
      medianHoursToResolve: sql<number | null>`(percentile_cont(0.5) within group (
        order by (extract(epoch from (${safetyReports.resolvedAt} - ${safetyReports.createdAt})) / 3600.0)::float8
      ))::float8`,
    })
    .from(safetyReports)
    .where(inPeriod(safetyReports.createdAt, since));
  return { filed: row?.filed ?? 0, resolved: row?.resolved ?? 0, medianHoursToResolve: row?.medianHoursToResolve ?? null };
}

/** A date has at most one link (requests_date_unique), so the join adds no rows. */
async function countDatesWithLink(ctx: Ctx, since: Date | null): Promise<Ratio> {
  const [row] = await ctx.db
    .select({ logged: sql<number>`count(*)::int`, withLink: sql<number>`count(${requests.id})::int` })
    .from(dates)
    .leftJoin(requests, eq(requests.dateId, dates.id))
    .where(inPeriod(dates.createdAt, since));
  return ratio(row?.withLink ?? 0, row?.logged ?? 0);
}

/** One row per template id, in the fixed order of TEMPLATE_IDS, with zeros for unused templates. */
async function countByTemplate(ctx: Ctx, since: Date | null): Promise<TemplateMetrics[]> {
  const rows = await ctx.db
    .select({
      templateId: requests.templateId,
      links: sql<number>`count(*)::int`,
      stopped: sql<number>`(count(*) filter (where ${requests.status} = 'stopped'))::int`,
      wrongPerson: sql<number>`(count(*) filter (where ${requests.status} = 'wrong_person'))::int`,
      responsesWithContent: sql<number>`count(${responses.id})::int`,
    })
    .from(requests)
    .leftJoin(responses, and(eq(responses.requestId, requests.id), eq(responses.isShadow, false), eq(responses.hasContent, true)))
    .where(inPeriod(requests.createdAt, since))
    .groupBy(requests.templateId);
  const byId = new Map(rows.map((row) => [row.templateId, row]));
  return TEMPLATE_IDS.map((templateId) => {
    const row = byId.get(templateId);
    const links = row?.links ?? 0;
    const stopped = row?.stopped ?? 0;
    const answered = row?.responsesWithContent ?? 0;
    return {
      templateId,
      links,
      stopped,
      wrongPerson: row?.wrongPerson ?? 0,
      responsesWithContent: answered,
      stopRate: ratio(stopped, links).value,
      responseRate: ratio(answered, links).value,
    };
  });
}

/**
 * For each logged date, how many dates the same requester logged in the 60 days from it (a window
 * frame); a requester is retained if any of those spans holds 3 or more.
 */
async function countRetention(ctx: Ctx, since: Date | null): Promise<Ratio> {
  const sinceCondition = since ? sql`where ${dates.createdAt} >= ${since.toISOString()}::timestamptz` : sql``;
  const result = await ctx.db.execute(sql`
    select
      (count(*) filter (where spans.most >= ${REQUESTER_RETENTION.minDates}))::int as retained,
      count(*)::int as logged_any
    from (
      select per_date.user_id, max(per_date.n) as most
      from (
        select ${dates.userId} as user_id,
          count(*) over (
            partition by ${dates.userId}
            order by ${dates.createdAt}
            range between current row and make_interval(days => ${REQUESTER_RETENTION.windowDays}) following
          ) as n
        from ${dates}
        ${sinceCondition}
      ) per_date
      group by per_date.user_id
    ) spans
  `);
  const [row] = rowsOf<{ retained: number; logged_any: number }>(result);
  return ratio(Number(row?.retained ?? 0), Number(row?.logged_any ?? 0));
}
