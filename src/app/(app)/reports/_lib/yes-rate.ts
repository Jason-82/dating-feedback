import type { StatsResponse } from "@/lib/contracts";

/** The requester's overall yes rate (last 90 days) as a rounded percent, for reportContextLine; null before any date counts. */
export function yesRatePercent(stats: StatsResponse): number | null {
  const { rate } = stats.yesRate.overall;
  return rate === null ? null : Math.round(rate * 100);
}
