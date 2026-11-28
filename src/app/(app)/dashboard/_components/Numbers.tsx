import Link from "next/link";
import { Card, Notice } from "@/components/ui";
import type { StatsResponse } from "@/lib/contracts";
import { nextReportLine } from "@/lib/copy";
import { MET_VIA, MET_VIA_LABELS } from "@/lib/domain";
import { formatMonthDay, formatPercent } from "../../dates/_lib/format";

/**
 * The dashboard's numbers, all from the requester's own log: the next release day (deliberately no
 * running count of responses), the yes rate with its counts, and link usage.
 */
export function Numbers({ stats, today }: { stats: StatsResponse; today: string }) {
  return (
    <div className="flex flex-col gap-3">
      <Notice>
        <p>{nextReportLine(formatMonthDay(stats.reports.nextReleaseOn, today))}</p>
        <p className="mt-1">
          <Link href="/reports" className="inline-flex min-h-11 items-center font-medium underline underline-offset-2">
            Your reports
          </Link>
        </p>
      </Notice>
      <YesRate yesRate={stats.yesRate} />
      <p className="text-sm text-muted">
        {stats.links.used} of {stats.links.limit} links used in the last {stats.links.windowDays} days
      </p>
    </div>
  );
}

function YesRate({ yesRate }: { yesRate: StatsResponse["yesRate"] }) {
  const { overall } = yesRate;
  // Only the ways of meeting with at least one date that counts.
  const byMetVia = MET_VIA.flatMap((metVia) => {
    const cell = yesRate.byMetVia[metVia];
    return cell && cell.asked > 0 ? [{ metVia, cell }] : [];
  });
  return (
    <Card className="flex flex-col gap-3">
      <h2 className="text-sm font-medium text-muted">Your yes rate, last {yesRate.windowDays} days</h2>
      {overall.rate !== null ? (
        <>
          <p className="flex items-baseline gap-2">
            <span className="text-3xl font-semibold tracking-tight">{formatPercent(overall.rate)}</span>
            <span className="text-muted">
              {overall.yes} of {overall.asked}
            </span>
          </p>
          {byMetVia.length > 0 ? (
            <div>
              <h3 className="text-sm font-medium">By how you met</h3>
              <ul className="mt-1 divide-y divide-line">
                {byMetVia.map(({ metVia, cell }) => (
                  <li key={metVia} className="flex items-center justify-between gap-3 py-2 text-sm">
                    <span>{MET_VIA_LABELS[metVia]}</span>
                    <span className="text-muted">
                      {cell.yes} of {cell.asked}
                      {cell.rate !== null ? ` · ${formatPercent(cell.rate)}` : null}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <p className="text-sm text-muted">
            Out of the dates where you asked and know the answer. A yes that later ended still counts as a yes.
          </p>
        </>
      ) : (
        <p className="text-sm text-muted">
          This shows once you log a yes or a no, or once a week passes with no reply.
        </p>
      )}
    </Card>
  );
}
