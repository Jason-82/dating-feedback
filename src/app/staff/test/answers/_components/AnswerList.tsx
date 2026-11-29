import Link from "next/link";
import type { TestAnswerRow } from "@/lib/contracts";
import { DAY_MS } from "@/server/clock";
import { Badge } from "../../../_components/Badge";
import { formatDate, formatDateTime } from "../../../_components/format";
import { plural } from "../../_components/ai/format";
import { VERDICT_LABELS } from "../../_components/ai/plain-words";

/**
 * The answers as cards, newest first, each opening its page: whose link and which date, what came
 * in (taps, the chat), what the AI kept, and badges for what needs knowing at a glance. Codes and
 * counts only: nothing anyone wrote.
 */
export function AnswerList({ answers, now, filtered }: { answers: readonly TestAnswerRow[]; now: string; filtered: boolean }) {
  if (answers.length === 0) {
    return (
      <p className="text-muted">
        {filtered
          ? "No answers match this filter."
          : "No answers yet. As a pretend requester, make a link, then answer it from a private window. Answers show up here as soon as they're sent."}
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-3">
      {answers.map((row) => (
        <li key={row.responseId}>
          <Link
            href={`/staff/test/answers/${row.responseId}`}
            prefetch={false}
            className="flex flex-col gap-2 rounded-2xl border border-line bg-surface p-4 hover:bg-surface-2"
          >
            <p className="font-medium">{cardTitle(row)}</p>
            <p className="text-sm">{whatCameIn(row)}</p>
            <AnswerBadges row={row} now={new Date(now)} />
            <p className="text-xs text-muted">{`Answered ${formatDateTime(row.createdAt)} (test time) · requester ${row.requester.shortId}`}</p>
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** "Alex's link · date on Nov 21, 2026". */
function cardTitle(row: TestAnswerRow): string {
  const whose = row.requester.firstName ? `${row.requester.firstName}'s link` : "A pretend requester's link";
  return `${whose} · ${row.link.dateOfDate ? `date on ${formatDate(row.link.dateOfDate)}` : "its date was deleted"}`;
}

/** "Chat, 6 answers · 4 themes kept", or the quick option's taps. */
function whatCameIn(row: TestAnswerRow): string {
  const taps = row.quickTaps > 0 ? plural(row.quickTaps, "tap") : null;
  switch (row.chat) {
    case "none":
      return taps ? `Quick option only: ${taps}` : "Nothing sent yet";
    case "open":
      return [`Chat in progress, ${plural(row.answers, "answer")}`, taps].filter(Boolean).join(" · ");
    case "ended":
      return [`Chat, ${plural(row.answers, "answer")}`, extractionText(row), taps].filter(Boolean).join(" · ");
  }
}

function extractionText(row: TestAnswerRow): string | null {
  switch (row.extraction) {
    case "done":
      return `${plural(row.themesKept, "theme")} kept`;
    case "waiting":
      return "themes not read yet";
    case "failed":
      return "no usable reply from the AI";
    case "skipped":
      return "not coded";
    case null:
      return null;
  }
}

function AnswerBadges({ row, now }: { row: TestAnswerRow; now: Date }) {
  const days = row.transcriptDeletesAt ? Math.max(1, Math.ceil((new Date(row.transcriptDeletesAt).getTime() - now.getTime()) / DAY_MS)) : null;
  return (
    <div className="flex flex-wrap gap-2">
      {row.chat === "ended" ? (
        row.verdict ? (
          <Badge tone={row.verdict === "good" ? "positive" : row.verdict === "wrong" ? "negative" : "warning"}>{VERDICT_LABELS[row.verdict]}</Badge>
        ) : (
          <Badge>Not graded</Badge>
        )
      ) : null}
      {row.savedAsCase ? <Badge tone="positive">Saved as test case</Badge> : null}
      {row.secondDevice ? <Badge tone="warning">Second device: never counted</Badge> : null}
      {row.excludedReason ? <Badge tone="warning">Kept out of reports</Badge> : null}
      {row.flagged ? <Badge tone="negative">Safety flagged</Badge> : null}
      {row.scriptQuestions ? <Badge tone="warning">{`Script asked ${plural(row.scriptQuestions, "question")}`}</Badge> : null}
      {row.transcript === "deleted" ? <Badge>Chat deleted</Badge> : null}
      {row.transcript === "present" && days !== null ? <Badge>{`Chat deletes in ${plural(days, "day")}`}</Badge> : null}
    </div>
  );
}
