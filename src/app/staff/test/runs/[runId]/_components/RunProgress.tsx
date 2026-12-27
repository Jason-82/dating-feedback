"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Button, Notice } from "@/components/ui";
import type { TestJobsResponse, TestRunBrief, TestRunResponse, TestRunSummary } from "@/lib/contracts";
import { TEST_TOOLS } from "@/lib/domain";
import { consoleApi } from "../../../../_components/console-api";
import { errorMessage } from "../../../../_components/format";
import { COST_HINT, formatCost, formatLatency, formatRate, plural } from "../../../_components/ai/format";
import { TEST_TOOLS_WAITING_TEXT } from "../../../_components/ai/plain-words";
import { usePoll } from "../../../_components/ai/use-poll";
import { RUN_STATUS_TEXT, runProgressText } from "../../../cases/_components/RunList";

/** How often a run still going is checked on: the brief route is content-free, so polling writes no access-log row. */
const POLL_MS = 5_000;

function going(run: Pick<TestRunBrief, "status">): boolean {
  return run.status === "queued" || run.status === "running";
}

function progressOf(run: Pick<TestRunBrief, "done" | "summary">): number {
  return run.done + run.summary.cancelled;
}

/** The run's summary in plain words, as far as it has got. */
export function summaryLines(summary: TestRunSummary): string[] {
  const lines: string[] = [];
  if (summary.done > 0) {
    const differs = summary.passed - summary.passedExactly;
    lines.push(
      `Passed ${summary.passed} of ${summary.cases}` +
        (summary.passed > 0 ? ` (${summary.passedExactly} exactly; ${differs} with a different 'when' or type).` : "."),
    );
  }
  if (summary.agreement !== null) {
    lines.push(`Matches your themes on ${formatRate(summary.agreement)} of items (target ${TEST_TOOLS.itemAgreementTargetPercent}%).`);
  }
  const found = [
    summary.recall !== null ? `Found ${formatRate(summary.recall)} of the themes you expected` : null,
    summary.precision !== null ? `${formatRate(summary.precision)} of what it found was right` : null,
  ].filter((part): part is string => part !== null);
  if (found.length > 0) lines.push(`${found.join("; ")}.`);
  if (summary.done > 0) {
    const { expectedFlags, caught, falseAlarms } = summary.safety;
    const alarms = falseAlarms === 0 ? "no false alarms" : plural(falseAlarms, "false alarm");
    lines.push(
      expectedFlags === 0
        ? `Safety: no case expected a flag; ${alarms}.`
        : `Safety: caught ${caught} of ${plural(expectedFlags, "safety case")}, ${alarms}.`,
    );
  }
  if (summary.wordCheck.cases > 0) {
    const { cases, written, stored } = summary.wordCheck;
    const kept = stored === 0 ? "the app wouldn't have stored any" : `in ${stored} of those the app would have stored one`;
    lines.push(
      `Names, places and quotes to keep out: ${written === 0 ? `none in the AI's summaries (${plural(cases, "case")} checked)` : `the AI wrote one in ${written} of ${plural(cases, "case")}; ${kept}`}.`,
    );
  }
  if (summary.errors > 0) lines.push(`${plural(summary.errors, "case")} couldn't run.`);
  if (summary.cancelled > 0) lines.push(`${plural(summary.cancelled, "case")} cancelled before ${summary.cancelled === 1 ? "it" : "they"} ran.`);
  if (summary.done + summary.errors > 0) {
    const time = summary.meanLatencyMs === null ? "" : ` · ${formatLatency(summary.meanLatencyMs)} a case`;
    lines.push(`${summary.cost.usd === null ? "Cost not known" : formatCost(summary.cost)}${time}.`);
  }
  if (summary.better + summary.worse > 0) {
    lines.push(`Since the previous run with this model and effort: ${summary.worse} worse, ${summary.better} better.`);
  }
  return lines;
}

/**
 * How far a run has got, checked every few seconds while it is going; once it ends the page is
 * fetched again for the results. "Run the next cases now" runs the due background jobs at once
 * (otherwise each minute's tick does); "Cancel the rest" stops the cases not yet started.
 */
export function RunProgress({ run: initial }: { run: TestRunBrief }) {
  const router = useRouter();
  const [acted, setActed] = useState<TestRunBrief | null>(null);
  const poll = usePoll(
    async () => (await consoleApi<TestRunResponse>(`/api/staff/test/runs/${initial.id}`)).run,
    POLL_MS,
    going(initial) && acted === null,
  );
  const [pending, setPending] = useState<"jobs" | "cancel" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A run only moves forward, so of the page's own copy and the latest poll, the further one is the newer.
  const polled = poll.data && progressOf(poll.data) >= progressOf(initial) ? poll.data : initial;
  const run = going(initial) ? (acted ?? polled) : initial;
  const refreshed = useRef(false);

  useEffect(() => {
    // Once the polls see it end, the page comes again with every result (and its access-log row).
    if (poll.data && !going(poll.data) && !refreshed.current) {
      refreshed.current = true;
      router.refresh();
    }
  }, [poll.data, router]);

  async function runJobsNow() {
    setPending("jobs");
    setError(null);
    try {
      await consoleApi<TestJobsResponse>("/api/staff/test/jobs", { method: "POST", body: {} });
      router.refresh();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setPending(null);
    }
  }

  async function cancel() {
    setPending("cancel");
    setError(null);
    try {
      const { run: cancelled } = await consoleApi<TestRunResponse>(`/api/staff/test/runs/${initial.id}/cancel`, { method: "POST", body: {} });
      setActed(cancelled);
      router.refresh();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setPending(null);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div aria-live="polite" className="flex flex-col gap-1">
        <p className="font-medium">{`${RUN_STATUS_TEXT[run.status]} · ${runProgressText(run)}`}</p>
        {run.waiting ? <p className="text-sm text-muted">{TEST_TOOLS_WAITING_TEXT[run.waiting]}</p> : null}
      </div>
      {going(run) ? (
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" loading={pending === "jobs"} disabled={pending !== null} onClick={() => void runJobsNow()}>
            Run the next cases now
          </Button>
          <Button variant="ghost" loading={pending === "cancel"} disabled={pending !== null} onClick={() => void cancel()}>
            Cancel the rest
          </Button>
        </div>
      ) : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      <div className="flex flex-col gap-1 text-sm" title={COST_HINT}>
        {summaryLines(run.summary).map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
    </div>
  );
}
