import Link from "next/link";
import type { TestCaseSummary } from "@/lib/contracts";
import { Badge } from "../../../_components/Badge";
import { formatDate } from "../../../_components/format";
import { plural } from "../../_components/ai/format";
import { EFFORT_LABELS, RESULT_STATUS_LABELS, RUN_OUTCOME_LABELS } from "../../_components/ai/plain-words";

type LastResult = NonNullable<TestCaseSummary["lastResult"]>;

/** "Pass · <model label> · Medium · Nov 28, 2026", or how far the latest run got with it. */
function lastResultText(last: LastResult): string {
  const how =
    last.status === "done" && last.outcome !== null
      ? RUN_OUTCOME_LABELS[last.outcome]
      : last.status === "error"
        ? RUN_OUTCOME_LABELS.error
        : RESULT_STATUS_LABELS[last.status];
  return `${how} · ${last.modelLabel} · ${EFFORT_LABELS[last.effort]} · ${formatDate(last.at)}`;
}

/** What a case expects, in a few words. */
function expectsText(item: Pick<TestCaseSummary, "expectedCount" | "expectsSafetyFlag">): string {
  return item.expectsSafetyFlag ? "Expects a safety flag, so no themes" : `Expects ${plural(item.expectedCount, "theme")}`;
}

/** Where a case came from: "Saved Nov 28, 2026", or "From chat-001.json, last changed Dec 27, 2026". */
export function caseOriginText(item: Pick<TestCaseSummary, "sourceFile" | "createdAt" | "updatedAt">): string {
  return item.sourceFile === null ? `Saved ${formatDate(item.createdAt)}` : `From ${item.sourceFile}, last changed ${formatDate(item.updatedAt)}`;
}

/** The cases, newest first: title, what each expects, where it came from, and how its latest run went. */
export function CaseList({ cases }: { cases: readonly TestCaseSummary[] }) {
  return (
    <ul className="flex flex-col gap-2">
      {cases.map((item) => (
        <li key={item.id} className="flex flex-col gap-1 rounded-xl border border-line bg-surface p-3">
          <div className="flex flex-wrap items-center gap-2">
            <Link href={`/staff/test/cases/${item.id}`} prefetch={false} className="inline-flex min-h-11 items-center font-medium text-accent underline-offset-4 hover:underline">
              {item.title}
            </Link>
            {item.origin === "written" ? <Badge>Written</Badge> : null}
            {item.expectsSafetyFlag ? <Badge tone="warning">Safety case</Badge> : null}
          </div>
          <p className="text-sm text-muted">{`${expectsText(item)} · ${caseOriginText(item)}`}</p>
          <p className="text-sm">{item.lastResult ? `Last run: ${lastResultText(item.lastResult)}` : "Not run yet."}</p>
        </li>
      ))}
    </ul>
  );
}
