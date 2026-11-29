import type { TestAttemptView, TestExtractionLimits, TestModelOption } from "@/lib/contracts";
import { AttemptCard } from "../../../_components/ai/AttemptCard";
import { EFFORT_LABELS } from "../../../_components/ai/plain-words";

/**
 * "How the AI got there": every run of the app's own extraction for this chat, newest first, with
 * each attempt in full (what it sent back, what it kept and dropped and why). `extractionVersion` is
 * the code's current version: a run on the current prompt is named with it, an earlier one by its
 * fingerprint alone.
 */
export function AttemptsSection({
  attempts,
  limits,
  models,
  extractionVersion,
}: {
  /** The latest run first, each run's attempts in order. */
  attempts: readonly TestAttemptView[];
  limits: TestExtractionLimits;
  models: readonly TestModelOption[];
  extractionVersion: string;
}) {
  const runs = runsOf(attempts);
  const needsDataRetention = (model: string) => models.find((option) => option.id === model)?.needsDataRetention ?? false;
  return (
    <ol className="flex flex-col gap-6">
      {runs.map((run, position) => {
        const first = run[0]!;
        return (
          <li key={first.runId} className="flex flex-col gap-3">
            <p className="text-sm font-medium">
              {`${position === 0 ? "Latest run" : "Earlier run"}: ${first.modelLabel} · ${EFFORT_LABELS[first.effort]} · `}
              {first.promptIsCurrent
                ? `prompt ${extractionVersion} (${first.promptFingerprint}) · current prompt`
                : `an earlier prompt (${first.promptFingerprint})`}
            </p>
            {run.map((attempt) => (
              <AttemptCard key={attempt.id} attempt={attempt} limits={limits} needsDataRetention={needsDataRetention(attempt.model)} />
            ))}
          </li>
        );
      })}
    </ol>
  );
}

/** Consecutive attempts of one run together, in the order given. */
function runsOf(attempts: readonly TestAttemptView[]): TestAttemptView[][] {
  const runs: TestAttemptView[][] = [];
  for (const attempt of attempts) {
    const last = runs.at(-1);
    if (last && last[0]!.runId === attempt.runId) last.push(attempt);
    else runs.push([attempt]);
  }
  return runs;
}
