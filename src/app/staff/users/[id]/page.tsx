import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { Card } from "@/components/ui";
import type { UserStatus } from "@/lib/domain";
import type { StaffRow } from "@/server/auth";
import type { AppContext } from "@/server/context";
import { isAppError } from "@/server/errors";
import { MINUTE_MS } from "@/server/clock";
import { FAST_ANSWER_MS, getSafetyQueue, getUserDetail, type UserDetail } from "@/server/moderation";
import { Badge } from "../../_components/Badge";
import { formatDate, formatDateTime, formatWaited, shortId } from "../../_components/format";
import { ACTION_TEXT, categoryLabel, FLAG_REASON_TEXT, STATUS_TEXT } from "../../_components/labels";
import { ResolveFlagButton } from "../../_components/ResolveFlagButton";
import { idOrNotFound, requireStaffPage } from "../../_components/staff-page";
import { StaffShell } from "../../_components/StaffShell";
import { UserActionForm } from "../../_components/UserActionForm";

export const metadata: Metadata = { title: "Account" };

const STATUS_TONE: Record<UserStatus, "positive" | "warning" | "negative"> = {
  active: "positive",
  suspended: "warning",
  banned: "negative",
};

/**
 * A requester account for review (spec: Screens > Staff: user detail and actions). Opening it is
 * logged. It shows account facts, counts and moderation history only: never a date label, anything a
 * responder sent, or a report.
 */
export default async function StaffUserPage({ params }: { params: Promise<{ id: string }> }) {
  const { ctx, staff } = await requireStaffPage();
  const userId = idOrNotFound((await params).id);
  const detail = await loadUserDetail(ctx, staff, userId);
  const openCases = (await getSafetyQueue(ctx)).reports.filter((report) => report.userId === userId);

  return (
    <StaffShell current="queue" title="Account" subtitle={detail.email} back={{ href: "/staff", label: "Queue" }}>
      <div className="flex flex-col gap-6">
        <Summary detail={detail} />

        <Section title={`Last ${detail.recent.windowDays} days`}>
          <RecentCounts recent={detail.recent} />
          <p className="text-sm text-muted">Counts only. Which dates or links, and what anyone sent, are never shown here.</p>
        </Section>

        <Section title={`In review (${detail.openFlags.length})`}>
          {detail.openFlags.length === 0 ? (
            <p className="text-muted">No open flags.</p>
          ) : (
            <ul className="flex flex-col gap-4">
              {detail.openFlags.map((flag) => (
                <li key={flag.id} className="flex flex-col gap-2">
                  <div>
                    <p>{FLAG_REASON_TEXT[flag.reason]}</p>
                    <p className="text-sm text-muted">Since {formatDate(flag.createdAt)}</p>
                  </div>
                  <ResolveFlagButton flagId={flag.id} />
                </li>
              ))}
            </ul>
          )}
        </Section>

        <Section title={`Open safety cases (${openCases.length})`}>
          {openCases.length === 0 ? (
            <p className="text-muted">No open cases about this account.</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {openCases.map((report) => (
                <li key={report.id}>
                  <Link href={`/staff/cases/${report.id}`} prefetch={false} className="inline-flex min-h-11 flex-wrap items-center gap-2">
                    <span className="font-medium text-accent underline-offset-4 hover:underline">{categoryLabel(report.category)}</span>
                    <span className="text-sm text-muted">{formatWaited(report.hoursOpen)}</span>
                    {report.overdue ? <Badge tone="negative">Overdue</Badge> : null}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Section>

        <Section title="Take an action">
          <UserActionForm userId={detail.id} status={detail.status} />
        </Section>

        <Section title="Past actions">
          <PastActions actions={detail.actions} currentStaffId={staff.id} />
        </Section>
      </div>
    </StaffShell>
  );
}

async function loadUserDetail(ctx: AppContext, staff: StaffRow, userId: string): Promise<UserDetail> {
  try {
    return await getUserDetail(ctx, staff, userId);
  } catch (error) {
    if (isAppError(error) && error.code === "not_found") notFound();
    throw error;
  }
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card className="flex flex-col gap-3">
      <h2 className="text-lg font-semibold">{title}</h2>
      {children}
    </Card>
  );
}

function Summary({ detail }: { detail: UserDetail }) {
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={STATUS_TONE[detail.status]}>{STATUS_TEXT[detail.status]}</Badge>
        <span className="text-sm text-muted">Account {shortId(detail.id)}</span>
      </div>
      <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-[max-content_1fr]">
        <dt className="text-muted">Email</dt>
        <dd className="break-all">{detail.email}</dd>
        <dt className="text-muted">Created</dt>
        <dd>{formatDate(detail.createdAt)}</dd>
        <dt className="text-muted">Onboarding</dt>
        <dd>{detail.onboarded ? "Finished" : "Not finished"}</dd>
      </dl>
    </Card>
  );
}

function RecentCounts({ recent }: { recent: UserDetail["recent"] }) {
  const rows: [string, number][] = [
    ["Links made", recent.linksCreated],
    ["Stops (“Don't contact me about this”)", recent.stops],
    ["“This wasn't me” marks", recent.wrongPerson],
    [`Links answered within ${FAST_ANSWER_MS / MINUTE_MS} minutes of being made`, recent.fastAnswers],
    ["Safety reports", recent.safetyReports],
  ];
  return (
    <dl className="grid grid-cols-[1fr_max-content] gap-x-6 gap-y-2 text-sm">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted">{label}</dt>
          <dd className="text-right font-medium tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function PastActions({ actions, currentStaffId }: { actions: UserDetail["actions"]; currentStaffId: string }) {
  if (actions.length === 0) return <p className="text-muted">No actions yet.</p>;
  return (
    <ol className="flex flex-col gap-3">
      {actions.map((entry) => (
        <li key={entry.id} className="text-sm">
          <p>
            <span className="font-medium">{ACTION_TEXT[entry.action].done}</span>{" "}
            <span className="text-muted">
              {formatDateTime(entry.createdAt)}, by {entry.staffId === currentStaffId ? "you" : `staff ${shortId(entry.staffId)}`}
            </span>
          </p>
          <p className="mt-0.5 whitespace-pre-wrap break-words text-muted">{entry.reason}</p>
        </li>
      ))}
    </ol>
  );
}
