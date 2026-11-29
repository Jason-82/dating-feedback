import Link from "next/link";
import type { TestAnswerDetail, TestAnswerRow, TestCanSaveCase } from "@/lib/contracts";
import { POOLING, RETENTION, type ResponderContext } from "@/lib/domain";
import { DAY_MS, MINUTE_MS } from "@/server/clock";
import { Badge } from "../../../../_components/Badge";
import { formatDate, formatDateTime } from "../../../../_components/format";
import { plural } from "../../../_components/ai/format";

/**
 * The top of an answer's page: whose link, which date, when it was answered, whether it counts
 * toward a report and why not, how long its chat is kept, and what to do next. Codes and times only:
 * no date label ever appears in the testing tools.
 */

export const CONTEXT_TEXT: Record<ResponderContext, string> = {
  single_date: "One date, no second date",
  ended_after_dates: "A few dates, then it ended",
};

/** "Alex's link". */
export function linkName(row: Pick<TestAnswerRow, "requester">): string {
  return row.requester.firstName ? `${row.requester.firstName}'s link` : "A pretend requester's link";
}

/** "Alex's link · date on Nov 21, 2026". */
export function linkTitle(row: Pick<TestAnswerRow, "requester" | "link">): string {
  return `${linkName(row)} · ${row.link.dateOfDate ? `date on ${formatDate(row.link.dateOfDate)}` : "its date was deleted"}`;
}

/** The page's title: "Answer to Alex's link · date on Nov 21, 2026". */
export function answerTitle(row: Pick<TestAnswerRow, "requester" | "link">): string {
  return `Answer to ${linkTitle(row)}`;
}

export function AnswerHeader({ detail, now }: { detail: TestAnswerDetail; now: string }) {
  const { row } = detail;
  const retention = retentionText(detail, new Date(now));
  return (
    <section aria-label="About this answer" className="flex flex-col gap-3">
      <p className="text-sm text-muted">
        {`${CONTEXT_TEXT[row.link.context]} · Answered ${formatDateTime(row.createdAt)} (test time) · requester ${row.requester.shortId}`}
      </p>
      <div className="flex flex-wrap gap-2">
        {row.secondDevice ? <Badge tone="warning">Second device: never counted</Badge> : null}
        {row.excludedReason ? <Badge tone="warning">Kept out of reports</Badge> : null}
        {row.flagged ? <Badge tone="negative">Safety flagged</Badge> : null}
        {detail.savedCaseIds.length > 0 ? <Badge tone="positive">Saved as test case</Badge> : null}
      </div>
      <p>{statusText(detail)}</p>
      {retention ? <p className="text-sm text-muted">{retention}</p> : null}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        {detail.canSaveCase.ok ? (
          <Link
            href={`/staff/test/answers/${row.responseId}/save`}
            prefetch={false}
            className="inline-flex min-h-11 items-center font-medium text-accent underline-offset-4 hover:underline"
          >
            Save as a test case →
          </Link>
        ) : (
          <p className="text-sm text-muted">{cannotSaveText(detail.canSaveCase)}</p>
        )}
        {detail.savedCaseIds.map((caseId) => (
          <Link
            key={caseId}
            href={`/staff/test/cases/${caseId}`}
            prefetch={false}
            className="inline-flex min-h-11 items-center text-sm text-accent underline-offset-4 hover:underline"
          >
            Open the test case saved from it
          </Link>
        ))}
        {detail.canRerun ? (
          <a href="#try-another-model" className="inline-flex min-h-11 items-center font-medium text-accent underline-offset-4 hover:underline">
            Try another model ↓
          </a>
        ) : null}
      </div>
    </section>
  );
}

/** Whether the answer counts toward the requester's next report, and if not, why. */
export function statusText(detail: TestAnswerDetail): string {
  const { row } = detail;
  if (detail.inReport) return "In a released report. Nothing about it can change now.";
  if (row.secondDevice) return "Not counted: answered from a second device; its chat is deleted when it ends.";
  switch (row.excludedReason) {
    case "minor":
      return "Under 18: everything it held was deleted.";
    case "safety":
      // A safety report through the link, or another device's flagged chat, excludes it too.
      return detail.chat?.flags.safety
        ? "Kept out of reports: the chat raised a safety concern; it's with moderation."
        : "Kept out of reports: a safety concern was raised on this link; it's with moderation.";
    case "self_harm":
      return "Kept out of reports: the responder mentioned harming themselves.";
    case null:
      break;
  }
  const owner = row.requester.firstName ? `${row.requester.firstName}'s` : "the requester's";
  if (detail.completedAt) return `Counted: it goes into ${owner} next report once it's ${POOLING.minAgeDays} days old.`;
  if (row.chat === "open" || row.extraction === "waiting") return "Not counted yet: it counts once the chat has ended and its themes are in.";
  return "Not counted: nothing in it could be used as a theme.";
}

/** How long the chat is kept, or when it went. */
export function retentionText(detail: TestAnswerDetail, now: Date): string | null {
  const { row, chat } = detail;
  if (!chat) return null;
  if (row.transcript === "present") {
    if (chat.endedAt === null) return `The chat is still going. It's deleted ${RETENTION.transcriptDays} days of real time after it ends.`;
    if (!row.transcriptDeletesAt) return null;
    const days = Math.max(1, Math.ceil((new Date(row.transcriptDeletesAt).getTime() - now.getTime()) / DAY_MS));
    return (
      `This chat is deleted in about ${plural(days, "day")} (${RETENTION.transcriptDays} days of real time after it ended). ` +
      "Save it as a test case to keep it."
    );
  }
  const deletedAt = chat.transcriptDeletedAt;
  const atTheEnd = deletedAt !== null && chat.endedAt !== null && new Date(deletedAt).getTime() - new Date(chat.endedAt).getTime() < MINUTE_MS;
  if (atTheEnd && row.secondDevice) return "The chat was deleted when it ended, as a second device's chat always is.";
  if (atTheEnd && chat.flags.minor) return "The chat was deleted when it ended: everything an under-18 responder's chat held goes at once.";
  const when = deletedAt ? ` on ${formatDate(deletedAt)}` : "";
  const why = atTheEnd ? "" : ` (${RETENTION.transcriptDays} days of real time after it ended)`;
  const after =
    detail.extraction?.status === "done"
      ? "Its themes stay; the AI's raw replies and dropped themes went with it."
      : "What the testing tools recorded about it went with it.";
  return `The chat was deleted${when}${why}. ${after}`;
}

function cannotSaveText(canSave: TestCanSaveCase): string {
  switch (canSave.reason) {
    case "no_chat":
      return "No chat to save as a test case: they used the quick option only.";
    case "chat_open":
      return "The chat hasn't ended yet, so it can't be saved as a test case.";
    case "transcript_gone":
      return "The chat was deleted, so it can't be saved as a test case.";
    case null:
      return "";
  }
}
