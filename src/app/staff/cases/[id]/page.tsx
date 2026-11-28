import type { Metadata } from "next";
import Link from "next/link";
import { Card, Notice } from "@/components/ui";
import { getSafetyQueue, SAFETY_REVIEW_TARGET_HOURS, type SafetyQueue } from "@/server/moderation";
import { Badge } from "../../_components/Badge";
import { CaseReview } from "../../_components/CaseReview";
import { formatDateTime, formatWaited } from "../../_components/format";
import { categoryLabel, sourceLabel } from "../../_components/labels";
import { idOrNotFound, requireStaffPage } from "../../_components/staff-page";
import { StaffShell } from "../../_components/StaffShell";

export const metadata: Metadata = { title: "Safety case" };

/**
 * One safety case. The summary comes from the open queue (ids, category, source, times), so loading
 * this page reads no case content; that takes a reason and a logged view.
 */
export default async function StaffCasePage({ params }: { params: Promise<{ id: string }> }) {
  const { ctx } = await requireStaffPage();
  const caseId = idOrNotFound((await params).id);
  const openCase = (await getSafetyQueue(ctx)).reports.find((report) => report.id === caseId) ?? null;

  return (
    <StaffShell current="queue" title="Safety case" back={{ href: "/staff", label: "Queue" }}>
      <div className="flex flex-col gap-6">
        {openCase ? (
          <CaseSummary report={openCase} />
        ) : (
          <Notice title="Not in the open queue">
            This case is closed, or the link is wrong. You can still look it up below; the lookup is logged.
          </Notice>
        )}
        <CaseReview caseId={caseId} isOpen={openCase !== null} />
      </div>
    </StaffShell>
  );
}

function CaseSummary({ report }: { report: SafetyQueue["reports"][number] }) {
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-lg font-semibold">{categoryLabel(report.category)}</p>
        {report.overdue ? <Badge tone="negative">Overdue: past {SAFETY_REVIEW_TARGET_HOURS} hours</Badge> : <Badge>Open</Badge>}
      </div>
      <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-[max-content_1fr]">
        <dt className="text-muted">Source</dt>
        <dd>{sourceLabel(report.source)}</dd>
        <dt className="text-muted">Filed</dt>
        <dd>
          {formatDateTime(report.createdAt)} · {formatWaited(report.hoursOpen)}
        </dd>
        <dt className="text-muted">Account</dt>
        <dd>
          {report.userId ? (
            <Link href={`/staff/users/${report.userId}`} prefetch={false} className="font-medium text-accent underline-offset-4 hover:underline">
              Open the requester&apos;s account
            </Link>
          ) : (
            "The account has been deleted. The case stays open until it's closed."
          )}
        </dd>
      </dl>
    </Card>
  );
}
