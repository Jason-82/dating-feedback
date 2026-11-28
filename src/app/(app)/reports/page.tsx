import Link from "next/link";
import { Card, Notice, PageShell } from "@/components/ui";
import { nextReportLine } from "@/lib/copy";
import { POOLING } from "@/lib/domain";
import { getAppContext } from "@/server/context";
import { getStats } from "@/server/dates/stats";
import { today as requesterToday } from "@/server/dates/today";
import { getAllTimeView, listReports } from "@/server/reports/read";
import { requirePageRequester } from "../../_lib/session";
import { Badge } from "../dates/_components/badges";
import { countOf, dayOfInstant, formatMonthDay, formatPeriod } from "../dates/_lib/format";

/**
 * Released reports, newest first, and the all-time view once it exists. Before the first report,
 * only when one could come and what it needs: never a count of responses so far.
 */
export default async function ReportsPage() {
  const user = await requirePageRequester();
  const ctx = await getAppContext();
  const { reports } = await listReports(ctx, user.id);
  const { allTime } = await getAllTimeView(ctx, user.id);
  const stats = await getStats(ctx, user);
  const today = requesterToday(ctx, user);
  const nextOn = formatMonthDay(stats.reports.nextReleaseOn, today);

  return (
    <PageShell title="Reports">
      {reports.length === 0 ? (
        <Card className="flex flex-col gap-3">
          <h2 className="text-lg font-semibold">Your first report could come on {nextOn}</h2>
          <p>
            Reports come out at the start of each month once at least {POOLING.minResponsesPerReport} people have answered,
            through {POOLING.minRequestsPerReport} different links. They show only themes that {POOLING.minRespondersPerTheme}{" "}
            or more people raised, never anyone&apos;s words.
          </p>
          <p className="text-sm text-muted">If there aren&apos;t enough answers yet, they carry over to the next month.</p>
        </Card>
      ) : (
        <div className="flex flex-col gap-6">
          <Notice>{nextReportLine(nextOn)}</Notice>
          <ul className="flex flex-col gap-3">
            {reports.map((report) => (
              <li key={report.id}>
                <Card className="relative flex items-start justify-between gap-3">
                  <div>
                    <h2 className="font-medium">
                      <Link href={`/reports/${report.id}`} className="after:absolute after:inset-0 after:rounded-2xl after:content-['']">
                        {formatPeriod(report.period, today)} report
                      </Link>
                    </h2>
                    <p className="mt-0.5 text-sm text-muted">
                      {countOf(report.nResponses, "response")} · Released{" "}
                      {formatMonthDay(dayOfInstant(report.releasedAt, user.timeZone), today)}
                    </p>
                  </div>
                  <Badge tone={report.feedbackGiven ? "neutral" : "info"}>{report.feedbackGiven ? "Rated" : "Not rated yet"}</Badge>
                </Card>
              </li>
            ))}
          </ul>
          {allTime ? (
            <Card className="relative flex flex-col gap-1">
              <h2 className="font-medium">
                <Link href="/reports/all-time" className="after:absolute after:inset-0 after:rounded-2xl after:content-['']">
                  All-time view
                </Link>
              </h2>
              <p className="text-sm text-muted">
                {countOf(allTime.nResponses, "response")} · Every report so far, pooled. It changes only when a new report comes out.
              </p>
            </Card>
          ) : null}
        </div>
      )}
    </PageShell>
  );
}
