import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Card } from "@/components/ui";
import type { TestRunView } from "@/lib/contracts";
import type { StaffRow } from "@/server/auth";
import { isStagingEnv } from "@/server/config";
import type { AppContext } from "@/server/context";
import { isAppError } from "@/server/errors";
import { testModelOptions } from "@/server/staging/ai/models";
import { getTestRun } from "@/server/staging/ai/test-case-runs";
import { formatDateTime } from "../../../_components/format";
import { idOrNotFound } from "../../../_components/staff-page";
import { StaffShell } from "../../../_components/StaffShell";
import { COST_HINT, formatDollars } from "../../_components/ai/format";
import { EFFORT_LABELS } from "../../_components/ai/plain-words";
import { requireTestStaffPage } from "../../_components/ai/test-page";
import { TestNav } from "../../_components/ai/TestNav";
import { retentionOf } from "../../cases/[caseId]/_components/CaseResults";
import { RUN_SCOPE_TEXT } from "../../cases/_components/RunList";
import { ResultRow } from "./_components/ResultRow";
import { RunProgress } from "./_components/RunProgress";

/** No title outside the test environment, where this page is a plain 404. */
export function generateMetadata(): Metadata {
  return isStagingEnv() ? { title: "Test-case run" } : {};
}

/**
 * One run of the test cases (test environment only, staff only): how far it has got (polled while
 * it goes), the summary, and each case with what the AI sent back. Opening it reads what the AI
 * made of the saved chats, so it writes the staff access log first.
 */
export default async function TestRunPage({ params }: { params: Promise<{ runId: string }> }) {
  const { runId } = await params;
  const { ctx, staff } = await requireTestStaffPage(`/staff/test/runs/${runId}`);
  const id = idOrNotFound(runId);
  const run = await loadRun(ctx, staff, id);
  const { results, limits, extractionVersion, promptFingerprint, estimate, ...brief } = run;
  const needsRetention = retentionOf(testModelOptions(ctx.config));

  return (
    <StaffShell
      current="test"
      title={`${run.modelLabel} · ${EFFORT_LABELS[run.effort]}`}
      subtitle={`Test-case run · ${RUN_SCOPE_TEXT[run.scope]} · started ${formatDateTime(run.createdAt)}`}
      back={{ href: "/staff/test/cases", label: "Test cases" }}
    >
      <div className="flex flex-col gap-8">
        <TestNav current="cases" />
        <Card>
          <RunProgress run={brief} />
        </Card>
        <div className="flex flex-col gap-1 text-sm text-muted">
          <p>
            {`Prompt ${extractionVersion} · ${promptFingerprint.slice(0, 6)}`}
            {run.promptIsCurrent ? " · the current prompt" : " · an earlier prompt than the current one"}
          </p>
          <p title={COST_HINT}>{startEstimateText(estimate)}</p>
        </div>
        <section aria-labelledby="run-results" className="flex flex-col gap-3">
          <h2 id="run-results" className="text-lg font-semibold">
            Each case
          </h2>
          {results.length === 0 ? <p className="text-sm text-muted">This run has no cases left: they were deleted.</p> : null}
          <ul className="flex flex-col gap-3">
            {results.map((result) => (
              <ResultRow key={result.id} result={result} limits={limits} needsDataRetention={needsRetention(result.model)} />
            ))}
          </ul>
        </section>
      </div>
    </StaffShell>
  );
}

/** "Estimated before it started: about $0.42, at most $3.10." */
function startEstimateText(estimate: TestRunView["estimate"]): string {
  if (estimate.aboutUsd === null || estimate.atMostUsd === null) return "No estimate was recorded for this run.";
  return `Estimated before it started: about ${formatDollars(estimate.aboutUsd)}, at most ${formatDollars(estimate.atMostUsd)}.`;
}

async function loadRun(ctx: AppContext, staff: StaffRow, runId: string): Promise<TestRunView> {
  try {
    return await getTestRun(ctx, staff, runId);
  } catch (error) {
    if (isAppError(error) && error.code === "not_found") notFound();
    throw error;
  }
}
