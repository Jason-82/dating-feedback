"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Notice } from "@/components/ui";
import type {
  TestEstimate,
  TestExperimentsResponse,
  TestExperimentStatus,
  TestExperimentView,
  TestExtractionLimits,
  TestJobsResponse,
  TestModelOption,
  TestScore,
} from "@/lib/contracts";
import { consoleApi } from "../../../../_components/console-api";
import { errorMessage } from "../../../../_components/format";
import { AttemptCard } from "../../../_components/ai/AttemptCard";
import { ModelEffortPicker, type ModelEffortChoice } from "../../../_components/ai/ModelEffortPicker";
import { COST_HINT } from "../../../_components/ai/format";
import {
  compareAllEstimateText,
  EFFORT_LABELS,
  EXPERIMENT_STATUS_LABELS,
  experimentFailureText,
  TEST_TOOLS_WAITING_TEXT,
} from "../../../_components/ai/plain-words";
import { usePoll } from "../../../_components/ai/use-poll";
import { ComparisonTable, type OriginalRun } from "./ComparisonTable";

/** How often the page asks how its re-runs stand while any is waiting or running. */
const POLL_MS = 3000;

/**
 * "Try another model": re-runs this chat's extraction on a chosen model and effort, or on every
 * model at one effort, in the background, then shows each beside the original. After queueing them
 * it asks the background jobs to run now once; while any is waiting or running it polls their
 * statuses (content-free), and when the last is done it reloads the page once for the results.
 * A re-run never changes this answer's themes or any report.
 */
export function ExperimentsPanel({
  responseId,
  canRerun,
  blockedReason,
  models,
  estimates,
  experiments,
  original,
  originalVsGrade,
  limits,
}: {
  responseId: string;
  canRerun: boolean;
  /** Why it can't be re-run, when it can't. */
  blockedReason: string | null;
  models: readonly TestModelOption[];
  estimates: readonly TestEstimate[];
  experiments: readonly TestExperimentView[];
  original: (OriginalRun & { model: string | null; effort: ModelEffortChoice["effort"] | null }) | null;
  originalVsGrade: TestScore | null;
  limits: TestExtractionLimits;
}) {
  const router = useRouter();
  const [choice, setChoice] = useState<ModelEffortChoice>(() => defaultChoice(models, original));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statuses, setStatuses] = useState<readonly TestExperimentStatus[]>(() => experiments.map(statusOf));
  const active = statuses.some((status) => status.status === "queued" || status.status === "running");

  const fetchStatuses = useCallback(async () => {
    const latest = await consoleApi<TestExperimentsResponse>(`/api/staff/test/answers/${responseId}/experiments`);
    setStatuses(latest.experiments);
    return latest;
  }, [responseId]);
  const poll = usePoll(fetchStatuses, POLL_MS, active);

  // Once nothing is left to run, the page is fetched again once for the results.
  const wasActive = useRef(active);
  useEffect(() => {
    if (wasActive.current && !active) router.refresh();
    wasActive.current = active;
  }, [active, router]);

  async function start(runs: ModelEffortChoice[]) {
    setPending(true);
    setError(null);
    try {
      const queued = await consoleApi<TestExperimentsResponse>(`/api/staff/test/answers/${responseId}/experiments`, { method: "POST", body: { runs } });
      setStatuses(queued.experiments);
      // Run them now rather than at the next minute's tick; if this fails, the tick runs them.
      void consoleApi<TestJobsResponse>("/api/staff/test/jobs", { method: "POST", body: {} }).catch(() => undefined);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setPending(false);
    }
  }

  const views = new Map(experiments.map((experiment) => [experiment.id, experiment]));
  const needsDataRetention = (model: string) => models.find((option) => option.id === model)?.needsDataRetention ?? false;

  return (
    <div className="flex flex-col gap-5">
      {canRerun ? (
        <div className="flex flex-col gap-3">
          <ModelEffortPicker models={models} estimates={estimates} value={choice} onChange={setChoice} disabled={pending} />
          <div className="flex flex-wrap gap-2">
            <Button loading={pending} onClick={() => void start([choice])}>
              Re-run
            </Button>
            <Button variant="secondary" disabled={pending} onClick={() => void start(models.map((model) => ({ model: model.id, effort: choice.effort })))}>
              {`Compare all ${models.length} models at this effort`}
            </Button>
          </div>
          <p className="text-sm text-muted" title={COST_HINT}>
            {compareAllEstimateText(estimates, models, choice.effort)}
          </p>
          <p className="text-sm text-muted">Never changes this answer&apos;s themes or any report.</p>
          {error ? <Notice tone="error">{error}</Notice> : null}
        </div>
      ) : (
        <p className="text-sm text-muted">{blockedReason}</p>
      )}

      {poll.error && active ? <p className="text-sm text-muted">Couldn&apos;t check on the re-runs just now; trying again.</p> : null}
      <ol aria-live="polite" className="flex flex-col gap-4">
        {statuses.map((status) => {
          const view = views.get(status.id) ?? null;
          return (
            <li key={status.id} className="flex flex-col gap-3 rounded-2xl border border-line p-4">
              <div className="flex flex-col gap-1">
                <p className="font-medium">{`${status.modelLabel} · ${EFFORT_LABELS[status.effort]}`}</p>
                <p className="text-sm text-muted">{statusText(status)}</p>
              </div>
              {status.status === "done" && view?.status === "done" ? (
                <ComparisonTable original={original} experiment={view} originalVsGrade={originalVsGrade} />
              ) : status.status === "done" ? (
                <p className="text-sm text-muted">Done. Loading what it found…</p>
              ) : null}
              {view && view.attempts.length > 0 ? (
                <details className="text-sm">
                  <summary className="flex min-h-11 cursor-pointer items-center font-medium">Show its attempts</summary>
                  <div className="flex flex-col gap-3 pb-2">
                    {view.attempts.map((attempt) => (
                      <AttemptCard key={attempt.id} attempt={attempt} limits={limits} needsDataRetention={needsDataRetention(attempt.model)} />
                    ))}
                  </div>
                </details>
              ) : null}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function statusOf(view: TestExperimentView): TestExperimentStatus {
  return {
    id: view.id,
    batchId: view.batchId,
    model: view.model,
    modelLabel: view.modelLabel,
    effort: view.effort,
    status: view.status,
    waiting: view.waiting,
    failure: view.failure,
    configProblem: view.configProblem,
    createdAt: view.createdAt,
    finishedAt: view.finishedAt,
  };
}

/** Where one re-run stands, in plain words. */
function statusText(status: TestExperimentStatus): string {
  if (status.status === "failed" && status.failure) return experimentFailureText(status.failure, status.configProblem, status.modelLabel);
  if (status.waiting) return TEST_TOOLS_WAITING_TEXT[status.waiting];
  return EXPERIMENT_STATUS_LABELS[status.status];
}

/** Another model than the one this answer used, at the same effort. */
function defaultChoice(models: readonly TestModelOption[], original: { model: string | null; effort: ModelEffortChoice["effort"] | null } | null): ModelEffortChoice {
  const other = models.find((model) => model.id !== original?.model) ?? models[0];
  return { model: other?.id ?? "", effort: original?.effort ?? "medium" };
}
