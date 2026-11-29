import Link from "next/link";
import type { TestRunBrief } from "@/lib/contracts";
import type { TestRunScope, TestRunStatus } from "@/lib/domain";
import { Badge } from "../../../_components/Badge";
import { formatDateTime } from "../../../_components/format";
import { EFFORT_LABELS } from "../../_components/ai/plain-words";
import { plural } from "../../_components/ai/format";

/** What a run's status says on its own. */
export const RUN_STATUS_TEXT: Record<TestRunStatus, string> = {
  queued: "Waiting to start",
  running: "Running",
  done: "Done",
  cancelled: "Cancelled",
};

export const RUN_SCOPE_TEXT: Record<TestRunScope, string> = { all: "Every case", one: "One case" };

/** "12 of 30 done · 18 waiting for the next hour" (or with another separator, ", " in a sentence). */
export function runProgressText(run: Pick<TestRunBrief, "cases" | "done" | "waiting" | "summary">, separator = " · "): string {
  const left = run.cases - run.done - run.summary.cancelled;
  const progress = `${run.done} of ${run.cases} done`;
  return run.waiting === "over_budget" && left > 0 ? `${progress}${separator}${left} waiting for the next hour` : progress;
}

/**
 * "Passed 24 of 30 cases". Cases that couldn't run or were cancelled aren't scored, so with any of
 * those it is over the scored ones, with the rest named: "Passed 3 of the 4 scored; 2 couldn't run",
 * or "No case was scored: 2 couldn't run" for a model that never read a chat.
 */
export function passedText(run: Pick<TestRunBrief, "cases" | "summary">): string {
  const { done, passed } = run.summary;
  const unscored = unscoredText(run.summary);
  if (unscored === null) return `Passed ${passed} of ${plural(run.cases, "case")}`;
  return done === 0 ? `No case was scored: ${unscored}` : `Passed ${passed} of the ${done} scored; ${unscored}`;
}

/** "2 couldn't run, 1 cancelled", or null when every case was scored. */
export function unscoredText(summary: Pick<TestRunBrief["summary"], "errors" | "cancelled">): string | null {
  const parts = [summary.errors > 0 ? `${summary.errors} couldn't run` : null, summary.cancelled > 0 ? `${summary.cancelled} cancelled` : null];
  const named = parts.filter((part): part is string => part !== null);
  return named.length === 0 ? null : named.join(", ");
}

/** The recent runs, newest first: model, effort, when, how far it got and how it went. */
export function RunList({ runs }: { runs: readonly TestRunBrief[] }) {
  if (runs.length === 0) return <p className="text-sm text-muted">No runs yet.</p>;
  return (
    <ul className="flex flex-col gap-2">
      {runs.map((run) => (
        <li key={run.id} className="flex flex-col gap-1 rounded-xl border border-line bg-surface p-3">
          <div className="flex flex-wrap items-center gap-2">
            <Link href={`/staff/test/runs/${run.id}`} prefetch={false} className="inline-flex min-h-11 items-center font-medium text-accent underline-offset-4 hover:underline">
              {`${run.modelLabel} · ${EFFORT_LABELS[run.effort]}`}
            </Link>
            <Badge tone={run.status === "cancelled" ? "warning" : "neutral"}>{RUN_STATUS_TEXT[run.status]}</Badge>
            {run.promptIsCurrent ? null : <Badge>An earlier prompt</Badge>}
          </div>
          <p className="text-sm text-muted">
            {`${formatDateTime(run.createdAt)} · ${RUN_SCOPE_TEXT[run.scope]} · `}
            {run.status === "done" || run.status === "cancelled" ? passedText(run) : runProgressText(run)}
          </p>
        </li>
      ))}
    </ul>
  );
}
