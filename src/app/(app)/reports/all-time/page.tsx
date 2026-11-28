import { LinkButton, Notice, PageShell } from "@/components/ui";
import { reportContextLine } from "@/lib/copy";
import { getAppContext } from "@/server/context";
import { getStats } from "@/server/dates/stats";
import { today as requesterToday } from "@/server/dates/today";
import { getAllTimeView } from "@/server/reports/read";
import { requirePageRequester } from "../../../_lib/session";
import { countOf, dayOfInstant, formatMonthDay } from "../../dates/_lib/format";
import { ReportBody } from "../_components/ReportBody";
import { yesRatePercent } from "../_lib/yes-rate";

/**
 * The all-time view: the report rules over every response released so far. It changes only when a
 * monthly report is released. A static segment, so it is never read as a report id.
 */
export default async function AllTimePage() {
  const user = await requirePageRequester();
  const ctx = await getAppContext();
  const { allTime } = await getAllTimeView(ctx, user.id);

  if (!allTime) {
    return (
      <PageShell title="All-time view" back={{ href: "/reports", label: "Reports" }}>
        <div className="flex flex-col gap-4">
          <Notice>Your all-time view starts with your first report.</Notice>
          <LinkButton href="/reports" variant="secondary" className="self-start">
            Your reports
          </LinkButton>
        </div>
      </PageShell>
    );
  }

  const stats = await getStats(ctx, user);
  const today = requesterToday(ctx, user);
  return (
    <PageShell
      title={`All-time view: ${countOf(allTime.content.nResponses, "response")}`}
      subtitle={reportContextLine(yesRatePercent(stats))}
      back={{ href: "/reports", label: "Reports" }}
    >
      <div className="flex flex-col gap-8">
        <ReportBody content={allTime.content} />
        <p className="text-sm text-muted">
          Every report so far, pooled. It changes only when a monthly report comes out; last updated{" "}
          {formatMonthDay(dayOfInstant(allTime.updatedAt, user.timeZone), today)}.
        </p>
      </div>
    </PageShell>
  );
}
