import { and, eq, gt } from "drizzle-orm";
import type { StatsResponse } from "@/lib/contracts";
import { LINKS_PER_30_DAYS, MET_VIA, POOLING, type MetVia } from "@/lib/domain";
import type { AppContext } from "../context";
import { dates } from "../db/schema";
import { addDaysToDay, nextReleaseInstant } from "../reports/periods";
import { isNoReply, type OutcomeState } from "./offer";
import { countLinksInWindow, LINK_WINDOW_DAYS } from "./service";
import { outcomeStateOf, type DateOwner } from "./summary";
import { dayIn, type CalendarDay } from "./today";

/**
 * The dashboard's numbers (spec: Requester: results > Stats; GET /api/stats). The yes rate comes only
 * from the requester's own log, never from anything a responder did. The report block gives only the
 * next release day: deliberately no running count of responses, since with links going out one at a
 * time any count that moves between reports would show whether one particular person answered.
 *
 * The release day is the requester's calendar day of the release instant, like every day they see:
 * 15:00 UTC on the 1st is already the 2nd from UTC+9 eastward (spec: Requester: results).
 */

/** Dates count toward the yes rate while the date of the date is less than this many days ago. */
export const STATS_WINDOW_DAYS = 90;

type RateCell = StatsResponse["yesRate"]["overall"];
type YesRateBucket = "yes" | "not_yes";

export async function getStats(ctx: AppContext, user: DateOwner): Promise<StatsResponse> {
  const now = ctx.clock.now();
  const today = dayIn(now, user.timeZone);
  const rows = await ctx.db
    .select({ metVia: dates.metVia, outcome: dates.outcome, askedOn: dates.askedOn })
    .from(dates)
    .where(and(eq(dates.userId, user.id), gt(dates.dateOfDate, statsWindowStart(today))));
  const yesRate = computeYesRate(
    rows.map((row) => ({ metVia: row.metVia, state: outcomeStateOf(row) })),
    today,
  );
  return {
    yesRate: { windowDays: STATS_WINDOW_DAYS, ...yesRate },
    reports: { nextReleaseOn: dayIn(nextReleaseInstant(now), user.timeZone), minResponses: POOLING.minResponsesPerReport },
    links: { used: await countLinksInWindow(ctx, user.id), limit: LINKS_PER_30_DAYS, windowDays: LINK_WINDOW_DAYS },
  };
}

/**
 * (yes + ended) / (yes + ended + no + no reply), overall and by how they met. A yes that later ended
 * still counts as a yes; a date still waiting under 7 days, "I didn't ask" and a date with no outcome
 * are left out. Each date's current outcome is used.
 */
export function computeYesRate(
  entries: { metVia: string; state: OutcomeState }[],
  today: CalendarDay,
): Pick<StatsResponse["yesRate"], "overall" | "byMetVia"> {
  const overall = emptyTally();
  const byMetVia = Object.fromEntries(MET_VIA.map((metVia) => [metVia, emptyTally()])) as Record<MetVia, Tally>;
  for (const { metVia, state } of entries) {
    const bucket = yesRateBucket(state, today);
    if (bucket === null) continue;
    tallyInto(overall, bucket);
    const cell = byMetVia[metVia as MetVia];
    if (cell) tallyInto(cell, bucket);
  }
  return {
    overall: toRateCell(overall),
    byMetVia: Object.fromEntries(MET_VIA.map((metVia) => [metVia, toRateCell(byMetVia[metVia])])) as Record<MetVia, RateCell>,
  };
}

/** The first day outside the window: a date counts while its date of the date is after it. */
function statsWindowStart(today: CalendarDay): CalendarDay {
  return addDaysToDay(today, -STATS_WINDOW_DAYS);
}

/** Where a date lands in the yes rate, with "no reply" derived by the same rule as the link offer. */
function yesRateBucket(state: OutcomeState, today: CalendarDay): YesRateBucket | null {
  switch (state.outcome) {
    case "yes":
    case "ended":
    case "i_ended":
      return "yes";
    case "no":
      return "not_yes";
    case "waiting":
      return isNoReply(state, today) ? "not_yes" : null;
    default:
      return null;
  }
}

interface Tally {
  yes: number;
  asked: number;
}

function emptyTally(): Tally {
  return { yes: 0, asked: 0 };
}

function tallyInto(tally: Tally, bucket: YesRateBucket): void {
  tally.asked += 1;
  if (bucket === "yes") tally.yes += 1;
}

function toRateCell(tally: Tally): RateCell {
  return { yes: tally.yes, asked: tally.asked, rate: tally.asked > 0 ? tally.yes / tally.asked : null };
}
