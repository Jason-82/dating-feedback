import { eq } from "drizzle-orm";
import { ReportContent } from "@/lib/contracts";
import type { AppContext } from "../context";
import { allTimeViews } from "../db/schema";
import { ALL_TIME_PERIOD } from "./periods";
import { buildReportContent, loadReleasedPoolResponses } from "./pooling";

/**
 * The all-time view (spec: Pooling and release): the monthly report rules applied to every
 * response already released in a monthly report, each as it stood at its release, so a code raised
 * once in each of two months can show here. The "everyone answered" guard doesn't apply: every
 * response in it already passed it in its own month.
 *
 * It is rebuilt only inside a monthly release (and in the same transaction), so it changes only
 * when a report comes out and a change can't be traced to fewer than 3 responses. Released
 * responses are frozen, so a safety report filed after a release never removes one; and it reads
 * only responses, never dates or link statuses, so deleting a date never changes it.
 */
export async function rebuildAllTimeView(ctx: Pick<AppContext, "db" | "clock">, userId: string): Promise<ReportContent | null> {
  const pool = await loadReleasedPoolResponses(ctx, userId);
  const built = buildReportContent({ period: ALL_TIME_PERIOD, responses: pool });
  if (!built) {
    // Defensive only: every released report met the thresholds and released responses are frozen
    // (theme items, turning point and group id), so a rebuild always meets them too. If that ever
    // stopped holding, show nothing rather than a view below the thresholds.
    await ctx.db.delete(allTimeViews).where(eq(allTimeViews.userId, userId));
    return null;
  }

  // Parsing strips anything outside the contract before it is stored.
  const content = ReportContent.parse(built);
  const updatedAt = ctx.clock.now();
  await ctx.db
    .insert(allTimeViews)
    .values({ userId, nResponses: content.nResponses, content, updatedAt })
    .onConflictDoUpdate({ target: allTimeViews.userId, set: { nResponses: content.nResponses, content, updatedAt } });
  return content;
}
