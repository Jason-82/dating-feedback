import { Card, LinkButton, PageShell } from "@/components/ui";
import { EXPLAINER_POINTS } from "@/lib/copy";
import { getAppContext } from "@/server/context";
import { listDates } from "@/server/dates/service";
import { getStats } from "@/server/dates/stats";
import { today as requesterToday } from "@/server/dates/today";
import { requirePageRequester } from "../../_lib/session";
import { DateLog } from "./_components/DateLog";
import { Numbers } from "./_components/Numbers";

/**
 * The dashboard: the requester's date log and their own numbers. Nothing here comes from a
 * responder except a link's Stopped or Wrong person status.
 */
export default async function DashboardPage() {
  const user = await requirePageRequester();
  const ctx = await getAppContext();
  const dates = await listDates(ctx, user);
  const stats = await getStats(ctx, user);
  const today = requesterToday(ctx, user);

  if (dates.length === 0) {
    return (
      <PageShell title="Dashboard">
        <EmptyLog />
      </PageShell>
    );
  }

  return (
    <PageShell
      title="Dashboard"
      actions={
        <LinkButton href="/dates/new" className="shrink-0">
          Log a date
        </LinkButton>
      }
    >
      <div className="flex flex-col gap-8">
        <Numbers stats={stats} today={today} />
        <DateLog dates={dates} today={today} canSendLinks={user.status === "active"} />
      </div>
    </PageShell>
  );
}

/** First visit: how the ask-first flow works, and the one thing to do next. */
function EmptyLog() {
  return (
    <Card className="flex flex-col gap-4">
      <h2 className="text-lg font-semibold">How it works</h2>
      <ol className="flex list-decimal flex-col gap-2 pl-5">
        {EXPLAINER_POINTS.slice(0, 3).map((point) => (
          <li key={point}>{point}</li>
        ))}
      </ol>
      <LinkButton href="/dates/new" size="lg" full>
        Log your first date
      </LinkButton>
    </Card>
  );
}
