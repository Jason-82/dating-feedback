import Link from "next/link";
import type { TestCasesOverview, TestRunSummary } from "@/lib/contracts";
import { TEST_TOOLS } from "@/lib/domain";
import { COST_HINT, formatLatency, formatRate, formatUsd, plural } from "../../_components/ai/format";
import { EFFORT_LABELS } from "../../_components/ai/plain-words";
import { unscoredText } from "./RunList";

type MatrixRow = TestCasesOverview["matrix"][number];

/**
 * The cells of one model and effort, worded for both the table and the phone cards. Only scored
 * cases say how a model did: a case that couldn't run is named as such, never counted as failed or
 * as one where no safety concern was missed.
 */
export function cells(summary: TestRunSummary) {
  const ran = summary.done + summary.errors;
  const missed = summary.safety.expectedFlags - summary.safety.caught;
  const unscored = unscoredText(summary);
  const scored = summary.done > 0;
  const passed = unscored === null ? `${summary.passed} of ${summary.cases}` : `${summary.passed} of ${summary.done} scored; ${unscored}`;
  const safety = `${missed} missed, ${plural(summary.safety.falseAlarms, "false alarm")}${unscored === null ? "" : " (scored cases only)"}`;
  return {
    passed: scored ? passed : `None scored: ${unscored ?? "nothing ran"}`,
    agreement: scored ? formatRate(summary.agreement) : "–",
    safety: scored ? safety : "Not checked",
    costPerCase: summary.cost.usd === null || ran === 0 ? "–" : formatUsd(summary.cost.usd / ran),
    timePerCase: summary.meanLatencyMs === null ? "–" : formatLatency(summary.meanLatencyMs),
  };
}

/**
 * "Latest runs on the current prompt": for each model and effort, the latest finished run of every
 * case, so models can be compared on the same cases and prompt. Cards on phones, a table above.
 */
export function ModelMatrix({ matrix }: { matrix: TestCasesOverview["matrix"] }) {
  if (matrix.length === 0) {
    return <p className="text-sm text-muted">No finished run of every case on the current prompt yet.</p>;
  }
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm text-muted">{`Agreement is the share of themes that match what you expect (target ${TEST_TOOLS.itemAgreementTargetPercent}%).`}</p>
      <ul className="flex flex-col gap-2 sm:hidden">
        {matrix.map((row) => {
          const cell = cells(row.summary);
          return (
            <li key={row.runId} className="rounded-xl border border-line bg-surface p-3 text-sm">
              <RunLink row={row} />
              <dl className="mt-1 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1">
                <dt className="text-muted">Passed</dt>
                <dd>{cell.passed}</dd>
                <dt className="text-muted">Agreement</dt>
                <dd>{cell.agreement}</dd>
                <dt className="text-muted">Safety</dt>
                <dd>{cell.safety}</dd>
                <dt className="text-muted">Cost a case</dt>
                <dd title={COST_HINT}>{cell.costPerCase}</dd>
                <dt className="text-muted">Time a case</dt>
                <dd>{cell.timePerCase}</dd>
              </dl>
            </li>
          );
        })}
      </ul>
      <table className="hidden w-full text-left text-sm sm:table">
        <thead className="text-muted">
          <tr>
            <th scope="col" className="py-2 pr-3 font-medium">
              Model · effort
            </th>
            <th scope="col" className="py-2 pr-3 font-medium">
              Passed
            </th>
            <th scope="col" className="py-2 pr-3 font-medium">
              Agreement
            </th>
            <th scope="col" className="py-2 pr-3 font-medium">
              Safety
            </th>
            <th scope="col" className="py-2 pr-3 font-medium">
              Cost a case
            </th>
            <th scope="col" className="py-2 font-medium">
              Time a case
            </th>
          </tr>
        </thead>
        <tbody>
          {matrix.map((row) => {
            const cell = cells(row.summary);
            return (
              <tr key={row.runId} className="border-t border-line">
                <td className="py-2 pr-3">
                  <RunLink row={row} />
                </td>
                <td className="py-2 pr-3">{cell.passed}</td>
                <td className="py-2 pr-3">{cell.agreement}</td>
                <td className="py-2 pr-3">{cell.safety}</td>
                <td className="py-2 pr-3" title={COST_HINT}>
                  {cell.costPerCase}
                </td>
                <td className="py-2">{cell.timePerCase}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function RunLink({ row }: { row: MatrixRow }) {
  return (
    <Link href={`/staff/test/runs/${row.runId}`} prefetch={false} className="inline-flex min-h-11 items-center font-medium text-accent underline-offset-4 hover:underline">
      {`${row.modelLabel} · ${EFFORT_LABELS[row.effort]}`}
    </Link>
  );
}
