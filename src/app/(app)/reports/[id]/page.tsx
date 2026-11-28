import { PageShell } from "@/components/ui";
import { reportContextLine } from "@/lib/copy";
import { getAppContext } from "@/server/context";
import { getStats } from "@/server/dates/stats";
import { today as requesterToday } from "@/server/dates/today";
import { getReport } from "@/server/reports/read";
import { requirePageRequester } from "../../../_lib/session";
import { countOf, dayOfInstant, formatMonthDay, formatPeriod } from "../../dates/_lib/format";
import { orNotFound } from "../../dates/_lib/or-not-found";
import { ReportBody } from "../_components/ReportBody";
import { yesRatePercent } from "../_lib/yes-rate";
import { RatingForm } from "./_components/RatingForm";

/** One released report, frozen at release. Another requester's report is the 404 page. */
export default async function ReportPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageRequester();
  const { id } = await params;
  const ctx = await getAppContext();
  const { report } = await orNotFound(getReport(ctx, user.id, id));
  const stats = await getStats(ctx, user);
  const today = requesterToday(ctx, user);

  return (
    <PageShell
      title={`${formatPeriod(report.period, today)} report: ${countOf(report.content.nResponses, "response")}`}
      subtitle={reportContextLine(yesRatePercent(stats))}
      back={{ href: "/reports", label: "Reports" }}
    >
      <div className="flex flex-col gap-8">
        <ReportBody content={report.content} />
        <p className="text-sm text-muted">
          Released {formatMonthDay(dayOfInstant(report.releasedAt, user.timeZone), today)}. Reports never change once
          they&apos;re out.
        </p>
        <RatingForm reportId={report.id} feedback={report.feedback} />
      </div>
    </PageShell>
  );
}
