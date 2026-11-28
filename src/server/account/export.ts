import { asc, desc, eq } from "drizzle-orm";
import { ReportContent } from "@/lib/contracts";
import {
  MET_VIA,
  PRONOUNS,
  TEMPLATE_IDS,
  USER_STATUSES,
  type DateOutcome,
  type DisplayOutcome,
  type LinkStatus,
  type MetVia,
  type Pronoun,
  type TemplateId,
  type UserStatus,
} from "@/lib/domain";
import type { AppContext } from "../context";
import { displayOutcome } from "../dates/offer";
import { labelAad, outcomeStateOf, shownLinkStatus } from "../dates/summary";
import { dayIn, type CalendarDay } from "../dates/today";
import { allTimeViews, dates, reports, requests, users } from "../db/schema";
import { notFound } from "../errors";

/**
 * GET /api/account/export (spec: Endpoints > export; Legal checklist: access and export). Exactly
 * the requester's own data, as JSON: the account, the date log with each link's dashboard status,
 * released reports and the all-time view.
 *
 * Privacy (CLAUDE.md invariants 1 and 2): each query selects only the columns exported below, plus a
 * date's id (to decrypt its label) and a link's expiry (to show a live link past it as expired).
 * Nothing is read from responses, theme items, interviews, transcripts, responder sessions, safety
 * reports, moderation data or requester_events (whose fast_answer events would show a link was
 * answered), and no token, hash or internal id is included. A link carries only its status, the
 * day it was made and its template: no time after it was made (closed or expired) and nothing
 * about whether it was opened or answered. Statuses and outcomes use the dashboard's own rules
 * (src/server/dates), so the export can never show more than the dashboard does.
 */

export interface AccountExport {
  exportedAt: string;
  account: ExportedAccount;
  /** Newest date of the date first, as on the dashboard. */
  dates: ExportedDate[];
  reports: ExportedReport[];
  allTime: ExportedAllTime | null;
}

export interface ExportedAccount {
  email: string;
  firstName: string | null;
  pronoun: Pronoun | null;
  timeZone: string;
  plan: string;
  status: UserStatus;
  createdAt: string;
  onboardedAt: string | null;
}

export interface ExportedDate {
  label: string;
  dateOfDate: string;
  metVia: MetVia;
  outcome: DateOutcome | null;
  displayOutcome: DisplayOutcome | null;
  askedOn: string | null;
  createdAt: string;
  link: ExportedLink | null;
}

export interface ExportedLink {
  status: LinkStatus;
  createdAt: string;
  templateId: TemplateId;
}

export interface ExportedReport {
  period: string;
  nResponses: number;
  releasedAt: string;
  /** As released. Null only if the stored content no longer matches the report contract. */
  content: ReportContent | null;
  rating: number | null;
  newInfo: boolean | null;
}

export interface ExportedAllTime {
  nResponses: number;
  updatedAt: string;
  content: ReportContent | null;
}

export async function exportAccount(ctx: AppContext, userId: string): Promise<AccountExport> {
  const now = ctx.clock.now();
  const account = await readAccount(ctx, userId);
  return {
    exportedAt: now.toISOString(),
    account,
    dates: await readDateLog(ctx, userId, now, dayIn(now, account.timeZone)),
    reports: await readReleasedReports(ctx, userId),
    allTime: await readAllTimeView(ctx, userId),
  };
}

async function readAccount(ctx: AppContext, userId: string): Promise<ExportedAccount> {
  const [row] = await ctx.db
    .select({
      email: users.email,
      firstName: users.firstName,
      pronoun: users.pronoun,
      timeZone: users.timeZone,
      plan: users.plan,
      status: users.status,
      createdAt: users.createdAt,
      onboardedAt: users.onboardedAt,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) throw notFound("Account not found.");
  return {
    email: row.email,
    firstName: row.firstName,
    pronoun: row.pronoun === null ? null : oneOf(row.pronoun, PRONOUNS, "pronoun"),
    timeZone: row.timeZone,
    plan: row.plan,
    status: oneOf(row.status, USER_STATUSES, "status"),
    createdAt: row.createdAt.toISOString(),
    onboardedAt: row.onboardedAt?.toISOString() ?? null,
  };
}

/**
 * The requester's dates, each with its link if one was made. A deleted date's link was detached
 * (date_id cleared) and so never appears: it has no dashboard entry either.
 */
async function readDateLog(ctx: AppContext, userId: string, now: Date, today: CalendarDay): Promise<ExportedDate[]> {
  const rows = await ctx.db
    .select({
      id: dates.id,
      labelEnc: dates.labelEnc,
      dateOfDate: dates.dateOfDate,
      metVia: dates.metVia,
      outcome: dates.outcome,
      askedOn: dates.askedOn,
      createdAt: dates.createdAt,
      link: {
        status: requests.status,
        createdAt: requests.createdAt,
        expiresAt: requests.expiresAt,
        templateId: requests.templateId,
      },
    })
    .from(dates)
    .leftJoin(requests, eq(requests.dateId, dates.id))
    .where(eq(dates.userId, userId))
    .orderBy(desc(dates.dateOfDate), desc(dates.createdAt), desc(dates.id));

  return rows.map((row) => {
    const state = outcomeStateOf(row);
    return {
      label: ctx.crypto.decrypt(row.labelEnc, labelAad(row.id)),
      dateOfDate: row.dateOfDate,
      metVia: oneOf(row.metVia, MET_VIA, "met_via"),
      outcome: state.outcome,
      displayOutcome: displayOutcome(state, today),
      askedOn: row.askedOn,
      createdAt: row.createdAt.toISOString(),
      link:
        row.link === null
          ? null
          : {
              // expires_at is read only to show a live link past its 7 days as expired; it isn't exported.
              status: shownLinkStatus(row.link, now),
              createdAt: row.link.createdAt.toISOString(),
              templateId: oneOf(row.link.templateId, TEMPLATE_IDS, "template_id"),
            },
    };
  });
}

async function readReleasedReports(ctx: AppContext, userId: string): Promise<ExportedReport[]> {
  const rows = await ctx.db
    .select({
      period: reports.period,
      nResponses: reports.nResponses,
      releasedAt: reports.releasedAt,
      content: reports.content,
      rating: reports.rating,
      newInfo: reports.newInfo,
    })
    .from(reports)
    .where(eq(reports.userId, userId))
    .orderBy(asc(reports.period));
  return rows.map((row) => ({
    period: row.period,
    nResponses: row.nResponses,
    releasedAt: row.releasedAt.toISOString(),
    content: releasedContent(ctx, row.content),
    rating: row.rating,
    newInfo: row.newInfo,
  }));
}

async function readAllTimeView(ctx: AppContext, userId: string): Promise<ExportedAllTime | null> {
  const [row] = await ctx.db
    .select({ nResponses: allTimeViews.nResponses, updatedAt: allTimeViews.updatedAt, content: allTimeViews.content })
    .from(allTimeViews)
    .where(eq(allTimeViews.userId, userId))
    .limit(1);
  if (!row) return null;
  return { nResponses: row.nResponses, updatedAt: row.updatedAt.toISOString(), content: releasedContent(ctx, row.content) };
}

/**
 * Report content passes through the report contract before it leaves, which drops any key the
 * contract doesn't define: only codes, fixed display lines and counts can be exported, whatever a
 * stored row might hold. Content that doesn't fit the contract is left out rather than exported raw.
 */
function releasedContent(ctx: Pick<AppContext, "logger">, stored: unknown): ReportContent | null {
  const parsed = ReportContent.safeParse(stored);
  if (parsed.success) return parsed.data;
  ctx.logger.warn("export_report_content_invalid", {});
  return null;
}

/**
 * The columns have CHECK constraints, so a value outside the vocabulary means the schema and the code
 * have drifted apart: fail rather than export something made up. The message names the column only.
 */
function oneOf<T extends string>(value: string, allowed: readonly T[], column: string): T {
  if (!(allowed as readonly string[]).includes(value)) throw new Error(`Unexpected ${column} in database`);
  return value as T;
}
