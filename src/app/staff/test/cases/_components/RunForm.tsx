"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button, Notice } from "@/components/ui";
import type { TestEstimate, TestModelOption, TestRunResponse } from "@/lib/contracts";
import { TEST_TOOLS, type LlmEffort } from "@/lib/domain";
import { consoleApi } from "../../../_components/console-api";
import { errorMessage } from "../../../_components/format";
import { ModelEffortPicker, type ModelEffortChoice } from "../../_components/ai/ModelEffortPicker";
import { confirmRunText, estimateForCasesText, estimateMinutesText, needsRunConfirmation } from "../../_components/ai/plain-words";

/** Why a run of every case can't start: the server refuses it in the same words (test-case-runs.ts). */
export function tooManyCasesText(): string {
  return `A run takes at most ${TEST_TOOLS.casesPerRun} test cases. Delete some, or run them one at a time.`;
}

/**
 * Starts a run of every test case (caseId null) or one: a model and effort with the estimate the page
 * came with, a confirmation step when the at-most figure reaches TEST_TOOLS.confirmRunsAboveUsd, and
 * the at-most figure shown sent along, so the server refuses if the estimate has grown since. The
 * run goes on in the background; this goes to its page.
 */
export function RunForm({
  models,
  estimates,
  caseId,
  caseCount,
  activeRunId,
  initial,
}: {
  models: readonly TestModelOption[];
  estimates: readonly TestEstimate[];
  caseId: string | null;
  caseCount: number;
  activeRunId: string | null;
  initial: { model: string; effort: LlmEffort };
}) {
  const router = useRouter();
  const [choice, setChoice] = useState<ModelEffortChoice>(() =>
    models.some((model) => model.id === initial.model) ? initial : { model: models[0]?.id ?? "", effort: initial.effort },
  );
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const estimate = estimates.find((candidate) => candidate.model === choice.model && candidate.effort === choice.effort) ?? null;
  const atMostUsd = estimate?.atMostUsd ?? null;
  const tooMany = caseCount > TEST_TOOLS.casesPerRun;
  const blocked = activeRunId !== null || caseCount === 0 || tooMany || atMostUsd === null;
  const label = caseId !== null ? "Run this case" : caseCount === 1 ? "Run the one case" : `Run all ${caseCount} cases`;

  function pick(next: ModelEffortChoice) {
    setChoice(next);
    setConfirming(false);
    setError(null);
  }

  async function run() {
    if (atMostUsd === null) return;
    setPending(true);
    setError(null);
    try {
      const { run: started } = await consoleApi<TestRunResponse>("/api/staff/test/runs", {
        body: { model: choice.model, effort: choice.effort, caseId, confirmedAtMostUsd: atMostUsd },
      });
      router.push(`/staff/test/runs/${started.id}`);
    } catch (caught) {
      setError(errorMessage(caught));
      setConfirming(false);
      setPending(false);
      // A changed estimate comes back fresh with the page.
      router.refresh();
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <ModelEffortPicker
        models={models}
        estimates={estimates}
        value={choice}
        onChange={pick}
        disabled={pending}
        describe={(shown, model) => (
          <>
            {estimateForCasesText(shown, model.label)} {estimateMinutesText(shown)}
          </>
        )}
      />
      {activeRunId !== null ? (
        <Notice>
          A run is still going. Wait for it or cancel it.{" "}
          <Link href={`/staff/test/runs/${activeRunId}`} prefetch={false} className="font-medium underline underline-offset-4">
            Open it
          </Link>
        </Notice>
      ) : null}
      {tooMany ? <Notice>{tooManyCasesText()}</Notice> : null}
      {confirming && atMostUsd !== null ? (
        <div className="flex flex-col gap-3 rounded-xl border border-line p-3">
          <p className="text-sm font-medium">{confirmRunText(atMostUsd)}</p>
          <div className="flex flex-wrap gap-2">
            <Button loading={pending} onClick={() => void run()}>
              Run it
            </Button>
            <Button variant="ghost" disabled={pending} onClick={() => setConfirming(false)}>
              Not now
            </Button>
          </div>
        </div>
      ) : (
        <Button
          className="self-start"
          loading={pending}
          disabled={blocked}
          onClick={() => (needsRunConfirmation(atMostUsd) ? setConfirming(true) : void run())}
        >
          {label}
        </Button>
      )}
      <div aria-live="polite">{error ? <Notice tone="error">{error}</Notice> : null}</div>
    </div>
  );
}
