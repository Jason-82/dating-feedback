import { and, desc, eq, type SQL } from "drizzle-orm";
import type { DateSummary } from "@/lib/contracts";
import {
  DATE_OUTCOMES,
  MET_VIA,
  TEMPLATE_IDS,
  type DateOutcome,
  type LinkStatus,
  type MetVia,
  type TemplateId,
} from "@/lib/domain";
import type { AppContext } from "../context";
import { dates, requests, users } from "../db/schema";
import { computeLinkOffer, displayOutcome, type OutcomeState } from "./offer";
import { dayIn, type CalendarDay } from "./today";

/**
 * The requester's view of a date (DateSummary in src/lib/contracts.ts): their own label, details and
 * outcome, the link offer, and the link's status if one was made.
 *
 * Privacy (CLAUDE.md invariants 1 and 2): nothing here reads responses, responder sessions or theme
 * items, and a link shows only its status, never whether it was opened or answered. The only link
 * columns ever selected are the four the summary shows.
 */

/** What the date log needs to know about the requester; a full users row (as the auth guards return) fits. */
export type DateOwner = Pick<typeof users.$inferSelect, "id" | "timeZone">;

export type DateRow = typeof dates.$inferSelect;

/** The only link fields a requester may see. */
export interface LinkFields {
  status: string;
  createdAt: Date;
  expiresAt: Date;
  templateId: string;
  context: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Ids arrive from URLs and job payloads; a malformed one is "not found", not a database error. */
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/**
 * Every summary for the requester, newest date of the date first (ties: most recently logged first),
 * or only the one with `dateId`.
 */
export async function readDateSummaries(
  ctx: Pick<AppContext, "db" | "clock" | "crypto">,
  owner: DateOwner,
  filter: { dateId?: string } = {},
): Promise<DateSummary[]> {
  const now = ctx.clock.now();
  const today = dayIn(now, owner.timeZone);
  const conditions: SQL[] = [eq(dates.userId, owner.id)];
  if (filter.dateId !== undefined) conditions.push(eq(dates.id, filter.dateId));
  const rows = await ctx.db
    .select({
      date: dates,
      link: {
        status: requests.status,
        createdAt: requests.createdAt,
        expiresAt: requests.expiresAt,
        templateId: requests.templateId,
        context: requests.context,
      },
    })
    .from(dates)
    .leftJoin(requests, eq(requests.dateId, dates.id))
    .where(and(...conditions))
    .orderBy(desc(dates.dateOfDate), desc(dates.createdAt), desc(dates.id));
  return rows.map((row) => toDateSummary(ctx, row.date, row.link, now, today));
}

/** Builds the summary from a date row and its link (null when none was made). */
export function toDateSummary(
  ctx: Pick<AppContext, "crypto">,
  row: DateRow,
  link: LinkFields | null,
  now: Date,
  today: CalendarDay,
): DateSummary {
  const state = outcomeStateOf(row);
  return {
    id: row.id,
    label: ctx.crypto.decrypt(row.labelEnc, labelAad(row.id)),
    dateOfDate: row.dateOfDate,
    metVia: parseMetVia(row.metVia),
    outcome: state.outcome,
    displayOutcome: displayOutcome(state, today),
    askedOn: row.askedOn,
    outcomeAt: row.outcomeAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    linkOffer: computeLinkOffer(state, today, link !== null),
    link: link === null ? null : toLinkSummary(link, now),
  };
}

/** The field-encryption binding of a date's label (CLAUDE.md: encrypted columns). */
export function labelAad(dateId: string) {
  return { table: "dates", column: "label", id: dateId };
}

export function outcomeStateOf(row: Pick<DateRow, "outcome" | "askedOn">): OutcomeState {
  return { outcome: parseStoredOutcome(row.outcome), askedOn: row.askedOn };
}

/**
 * The link status the requester sees. A live link reads as expired once its 7 days have passed,
 * whatever any job has recorded yet. "withdrawn" belongs to a deleted date and never sits on a date
 * that still exists; if it ever did, it shows as expired, the one status that says nothing about
 * the responder.
 */
export function shownLinkStatus(link: Pick<LinkFields, "status" | "expiresAt">, now: Date): LinkStatus {
  switch (link.status) {
    case "live":
      return link.expiresAt.getTime() <= now.getTime() ? "expired" : "live";
    case "stopped":
    case "wrong_person":
    case "expired":
      return link.status;
    default:
      return "expired";
  }
}

// The columns have CHECK constraints, so a value outside the vocabulary means the schema and the
// code have drifted apart: fail loudly rather than show something made up.

export function parseStoredOutcome(value: string | null): DateOutcome | null {
  if (value === null) return null;
  if (!(DATE_OUTCOMES as readonly string[]).includes(value)) throw new Error("Unexpected date outcome in database");
  return value as DateOutcome;
}

function parseMetVia(value: string): MetVia {
  if (!(MET_VIA as readonly string[]).includes(value)) throw new Error("Unexpected met_via in database");
  return value as MetVia;
}

function parseTemplateId(value: string): TemplateId {
  if (!(TEMPLATE_IDS as readonly string[]).includes(value)) throw new Error("Unexpected template id in database");
  return value as TemplateId;
}

function toLinkSummary(link: LinkFields, now: Date): NonNullable<DateSummary["link"]> {
  return {
    status: shownLinkStatus(link, now),
    createdAt: link.createdAt.toISOString(),
    expiresAt: link.expiresAt.toISOString(),
    templateId: parseTemplateId(link.templateId),
    context: link.context === "ended_after_dates" ? "ended_after_dates" : "single_date",
  };
}
