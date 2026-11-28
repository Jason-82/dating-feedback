import type { Metadata } from "next";
import Link from "next/link";
import { Card } from "@/components/ui";
import { getSafetyQueue, SAFETY_REVIEW_TARGET_HOURS, type SafetyQueue } from "@/server/moderation";
import { Badge } from "./_components/Badge";
import { formatDate, formatDateTime, formatWaited, shortId } from "./_components/format";
import { categoryLabel, FLAG_REASON_TEXT, sourceLabel } from "./_components/labels";
import { requireStaffPage } from "./_components/staff-page";
import { StaffShell } from "./_components/StaffShell";

export const metadata: Metadata = { title: "Safety queue" };

type QueueReport = SafetyQueue["reports"][number];
type QueueFlag = SafetyQueue["flags"][number];

/**
 * The safety queue (spec: Screens > Staff). Ids, categories, sources and times only: what anyone
 * wrote stays behind the case page's logged "View details".
 */
export default async function StaffQueuePage() {
  const { ctx } = await requireStaffPage();
  const queue = await getSafetyQueue(ctx);
  const accounts = groupFlagsByAccount(queue.flags);

  return (
    <StaffShell
      current="queue"
      title="Safety queue"
      subtitle={`Oldest first. Review each case within ${SAFETY_REVIEW_TARGET_HOURS} hours.`}
    >
      <div className="flex flex-col gap-10">
        <section aria-labelledby="open-cases" className="flex flex-col gap-3">
          <h2 id="open-cases" className="text-lg font-semibold">
            Open cases ({queue.reports.length})
          </h2>
          {queue.reports.length === 0 ? (
            <p className="text-muted">No open cases. New safety reports show up here.</p>
          ) : (
            <ul className="flex flex-col gap-3">
              {queue.reports.map((report) => (
                <li key={report.id}>
                  <CaseRow report={report} />
                </li>
              ))}
            </ul>
          )}
        </section>

        <section aria-labelledby="in-review" className="flex flex-col gap-3">
          <h2 id="in-review" className="text-lg font-semibold">
            Accounts in review ({accounts.length})
          </h2>
          {accounts.length === 0 ? (
            <p className="text-muted">No accounts in review.</p>
          ) : (
            <ul className="flex flex-col gap-3">
              {accounts.map((account) => (
                <li key={account.userId}>
                  <AccountRow userId={account.userId} flags={account.flags} />
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </StaffShell>
  );
}

function CaseRow({ report }: { report: QueueReport }) {
  return (
    <Link
      href={`/staff/cases/${report.id}`}
      prefetch={false}
      className="block rounded-2xl border border-line bg-surface p-4 hover:bg-surface-2"
    >
      <span className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{categoryLabel(report.category)}</span>
        {report.overdue ? <Badge tone="negative">Overdue: past {SAFETY_REVIEW_TARGET_HOURS} hours</Badge> : null}
      </span>
      <span className="mt-1 block text-sm text-muted">{sourceLabel(report.source)}</span>
      <span className="mt-1 block text-sm text-muted">
        Filed {formatDateTime(report.createdAt)} · {formatWaited(report.hoursOpen)}
      </span>
    </Link>
  );
}

function AccountRow({ userId, flags }: { userId: string; flags: QueueFlag[] }) {
  return (
    <Card className="flex flex-col gap-3">
      <ul className="flex flex-col gap-2">
        {flags.map((flag) => (
          <li key={flag.id}>
            <p>{FLAG_REASON_TEXT[flag.reason]}</p>
            <p className="text-sm text-muted">In review since {formatDate(flag.createdAt)}</p>
          </li>
        ))}
      </ul>
      <Link
        href={`/staff/users/${userId}`}
        prefetch={false}
        className="inline-flex min-h-11 items-center self-start text-sm font-medium text-accent underline-offset-4 hover:underline"
      >
        Review account {shortId(userId)}
      </Link>
    </Card>
  );
}

/** One entry per account, in the order its oldest open flag came in (the queue lists flags oldest first). */
function groupFlagsByAccount(flags: QueueFlag[]): { userId: string; flags: QueueFlag[] }[] {
  const byUser = new Map<string, QueueFlag[]>();
  for (const flag of flags) byUser.set(flag.userId, [...(byUser.get(flag.userId) ?? []), flag]);
  return [...byUser].map(([userId, userFlags]) => ({ userId, flags: userFlags }));
}
