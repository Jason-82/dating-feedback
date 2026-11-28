import { and, count, countDistinct, eq, isNull, like, max } from "drizzle-orm";
import type { AppContext } from "../context";
import { responses, themeItems } from "../db/schema";
import { isTaxonomyCode, OTHER_LABEL_PATTERN } from "@/lib/taxonomy";
import { LIST_ACCESS_OBJECT_ID, recordStaffAccess, type StaffActor } from "./access-log";

/**
 * Staff: taxonomy review (spec: Taxonomy v1, "'Other' labels are reviewed monthly; any that recur
 * become new codes"; GET /api/admin/taxonomy/other).
 *
 * Lists the `other.<label>` codes extraction produced when no taxonomy code fit, with how often and
 * how widely each recurs. Labels and counts only: paraphrases are never read here, and labels never
 * leave the console (they are never shown in reports). The view is logged as a staff read.
 *
 * Items from shadow responses (a second device) and from responses kept out of reports (safety,
 * self-harm, minor) are left out: a label from a safety case belongs to that case, not to taxonomy
 * review, and a second device's answers may be the requester's own.
 */

/** The access log reason for opening the review list (the list itself takes no reason). */
export const TAXONOMY_REVIEW_ACCESS_REASON = "taxonomy other-label review";

export interface OtherLabelSummary {
  /** The full code, e.g. "other.talked_about_an_ex". */
  code: string;
  /** The label's words, e.g. "talked about an ex". */
  label: string;
  /** Theme items carrying the code. */
  count: number;
  /** Distinct responses that raised it: a label that recurs across responses is a candidate code. */
  responses: number;
  lastSeenAt: string;
}

const OTHER_PREFIX = "other.";

export async function listOtherLabels(
  ctx: Pick<AppContext, "db" | "clock">,
  staff: StaffActor,
): Promise<{ labels: OtherLabelSummary[] }> {
  await recordStaffAccess(ctx, staff, {
    objectType: "taxonomy_other",
    objectId: LIST_ACCESS_OBJECT_ID,
    reason: TAXONOMY_REVIEW_ACCESS_REASON,
  });
  const rows = await ctx.db
    .select({
      code: themeItems.code,
      count: count(),
      responses: countDistinct(themeItems.responseId),
      lastSeenAt: max(themeItems.createdAt),
    })
    .from(themeItems)
    .innerJoin(responses, eq(responses.id, themeItems.responseId))
    .where(and(like(themeItems.code, `${OTHER_PREFIX}%`), eq(responses.isShadow, false), isNull(responses.excludedReason)))
    .groupBy(themeItems.code);

  const labels = rows
    .filter((row) => isReviewableLabel(row.code))
    .map((row) => ({
      code: row.code,
      label: labelWords(row.code),
      count: row.count,
      responses: row.responses,
      lastSeenAt: (row.lastSeenAt ?? new Date(0)).toISOString(),
    }));
  return { labels: labels.sort(byRecurrence) };
}

/**
 * other.no_spark and other.external are taxonomy codes, not open labels. Anything that doesn't have
 * the label shape extraction enforces (3 to 6 lowercase words) is left out rather than shown, since
 * it can't be vouched for as a short label.
 */
function isReviewableLabel(code: string): boolean {
  return !isTaxonomyCode(code) && OTHER_LABEL_PATTERN.test(code);
}

function labelWords(code: string): string {
  return code.slice(OTHER_PREFIX.length).replaceAll("_", " ");
}

/** Most widely recurring first (the candidates for a new code), then most recent, then by code for a stable order. */
function byRecurrence(a: OtherLabelSummary, b: OtherLabelSummary): number {
  return b.responses - a.responses || b.count - a.count || b.lastSeenAt.localeCompare(a.lastSeenAt) || a.code.localeCompare(b.code);
}
