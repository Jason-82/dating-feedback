import type { Metadata } from "next";
import Link from "next/link";
import { Card, LinkButton, Notice } from "@/components/ui";
import { isStagingEnv } from "@/server/config";
import { casesOverview } from "@/server/staging/ai/test-case-runs";
import { StaffShell } from "../../_components/StaffShell";
import { requireTestStaffPage } from "../_components/ai/test-page";
import { TestNav } from "../_components/ai/TestNav";
import { CaseList } from "./_components/CaseList";
import { ModelMatrix } from "./_components/ModelMatrix";
import { RunForm } from "./_components/RunForm";
import { RunList, runProgressText } from "./_components/RunList";

/** No title outside the test environment, where this page is a plain 404. */
export function generateMetadata(): Metadata {
  return isStagingEnv() ? { title: "Test cases" } : {};
}

/**
 * The test cases (test environment only, staff only): run them all on a model and effort, see how the
 * latest runs compare, load written ones, and open a case or a run. Reads titles and counts only: a case's
 * chat is read, and logged, on its own page.
 */
export default async function TestCasesPage() {
  const { ctx, staff } = await requireTestStaffPage("/staff/test/cases");
  const overview = await casesOverview(ctx, staff);
  const active = overview.runs.find((run) => run.id === overview.activeRunId) ?? null;
  const initial = { model: ctx.config.llm.extractionModel, effort: ctx.config.llm.extractionEffort };

  return (
    <StaffShell
      current="test"
      title="Test cases"
      subtitle="Chats you saved or loaded, with what the AI should find. Run them after a prompt change, or to compare models."
      back={{ href: "/staff/test", label: "Test panel" }}
    >
      <div className="flex flex-col gap-8">
        <TestNav current="cases" />
        <div className="flex flex-col gap-3">
          <p className="text-sm text-muted">{`Current extraction prompt: ${overview.extractionVersion} · ${overview.currentFingerprint.slice(0, 6)}`}</p>
          <LinkButton href="/staff/test/cases/load" prefetch={false} variant="secondary" className="self-start">
            Load written chats
          </LinkButton>
        </div>

        {overview.cases.length === 0 ? (
          <Notice>No test cases yet. Open an answer, grade it, then &apos;Save as a test case&apos;, or load chats written for testing.</Notice>
        ) : (
          <>
            {active ? (
              <Notice title="A run is going">
                {`Running: ${runProgressText(active, ", ")}. `}
                <Link href={`/staff/test/runs/${active.id}`} prefetch={false} className="font-medium underline underline-offset-4">
                  Open
                </Link>
              </Notice>
            ) : null}

            <section aria-labelledby="cases-run" className="flex flex-col gap-3">
              <h2 id="cases-run" className="text-lg font-semibold">
                Run the test cases
              </h2>
              <Card>
                <RunForm
                  models={overview.models}
                  estimates={overview.estimates}
                  caseId={null}
                  caseCount={overview.cases.length}
                  activeRunId={overview.activeRunId}
                  initial={initial}
                />
              </Card>
            </section>

            <section aria-labelledby="cases-matrix" className="flex flex-col gap-3">
              <h2 id="cases-matrix" className="text-lg font-semibold">
                Latest runs on the current prompt
              </h2>
              <ModelMatrix matrix={overview.matrix} />
            </section>

            <section aria-labelledby="cases-list" className="flex flex-col gap-3">
              <h2 id="cases-list" className="text-lg font-semibold">
                {`Cases (${overview.cases.length})`}
              </h2>
              <CaseList cases={overview.cases} />
            </section>

            <section aria-labelledby="cases-runs" className="flex flex-col gap-3">
              <h2 id="cases-runs" className="text-lg font-semibold">
                Recent runs
              </h2>
              <RunList runs={overview.runs} />
            </section>
          </>
        )}
      </div>
    </StaffShell>
  );
}
