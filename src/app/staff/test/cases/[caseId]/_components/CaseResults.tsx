import Link from "next/link";
import type { TestCaseDetail, TestExpectedTheme, TestExtractionLimits, TestModelOption, TestRunResultView, TestScore } from "@/lib/contracts";
import { displayLine } from "@/lib/taxonomy";
import { formatDateTime } from "../../../../_components/format";
import { AttemptCard } from "../../../_components/ai/AttemptCard";
import {
  CHANGE_LABELS,
  EFFORT_LABELS,
  KIND_WORDS,
  POLARITY_WORDS,
  RESULT_STATUS_LABELS,
  RUN_OUTCOME_LABELS,
  SAFETY_RESULT_TEXT,
  STAGE_WORDS,
  foundWordText,
  resultErrorText,
  themeText,
  wordCheckText,
} from "../../../_components/ai/plain-words";

/** "Didn't work: Talked about work a lot". */
function themeLine(theme: Pick<TestExpectedTheme, "code" | "polarity">): string {
  return `${POLARITY_WORDS[theme.polarity]}: ${themeText({ code: theme.code, line: displayLine(theme.code, theme.polarity) })}`;
}

/** How a result went, in a few words: its outcome, why it couldn't run, or how far it got. */
export function resultHeadline(result: Pick<TestRunResultView, "status" | "outcome" | "error" | "configProblem" | "modelLabel">): string {
  if (result.status === "done" && result.outcome !== null) return RUN_OUTCOME_LABELS[result.outcome];
  if (result.status === "error" && result.error !== null) {
    return `${RUN_OUTCOME_LABELS.error}: ${resultErrorText(result.error, result.configProblem, result.modelLabel)}`;
  }
  return RESULT_STATUS_LABELS[result.status];
}

/** What "off" means for a matched theme: its "when" or type differs from what the case expects. */
function offText(pair: TestScore["detail"]["matched"][number]): string[] {
  const off: string[] = [];
  if (pair.stageMismatch && pair.expected.stage) {
    off.push(`expected ${STAGE_WORDS[pair.expected.stage].toLowerCase()}, got ${pair.actual.stage ? STAGE_WORDS[pair.actual.stage].toLowerCase() : "nothing"}`);
  }
  if (pair.kindMismatch && pair.expected.kind) {
    off.push(`expected the type '${KIND_WORDS[pair.expected.kind].toLowerCase()}', got '${pair.actual.kind ? KIND_WORDS[pair.actual.kind].toLowerCase() : "none"}'`);
  }
  return off;
}

/**
 * A score in plain words: what it found, what it missed, what it added, and where the "when" or
 * type was off. A safety flag on either side means the themes weren't compared.
 */
export function ScoreDetail({ score }: { score: TestScore }) {
  const { matched, missing, extra } = score.detail;
  return (
    <div className="flex flex-col gap-2 text-sm">
      {score.safety.expected || score.safety.actual ? <p>{SAFETY_RESULT_TEXT[score.safety.result]}</p> : null}
      {score.itemsScored ? null : <p className="text-muted">The themes weren&apos;t compared: nothing is kept when the AI flags a safety concern.</p>}
      {matched.length > 0 ? (
        <div>
          <p className="font-medium">Found</p>
          <ul className="flex flex-col gap-1">
            {matched.map((pair, index) => (
              <li key={`found:${index}`}>
                {`✓ ${themeLine(pair.expected)}`}
                {pair.ownLabel ? <span className="text-muted">{` (the AI's own words: ${themeText({ code: pair.actual.code, line: null })})`}</span> : null}
                {offText(pair).map((off) => (
                  <span key={off} className="block text-muted">{`Off: ${off}`}</span>
                ))}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {missing.length > 0 ? (
        <div>
          <p className="font-medium">Missing</p>
          <ul className="flex flex-col gap-1">
            {missing.map((theme, index) => (
              <li key={`missing:${index}`}>{themeLine(theme)}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {extra.length > 0 ? (
        <div>
          <p className="font-medium">Extra</p>
          <ul className="flex flex-col gap-1">
            {extra.map((theme, index) => (
              <li key={`extra:${index}`}>{themeLine(theme)}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {score.itemsScored && matched.length + missing.length + extra.length === 0 ? <p className="text-muted">No themes expected, and none found.</p> : null}
    </div>
  );
}

/** Whether the names, places and quotes a written chat lists turned up in the AI's summaries, and which. */
export function FoundWords({ result }: { result: Pick<TestRunResultView, "wordCheck" | "foundWords"> }) {
  if (!result.wordCheck) return null;
  const words = result.foundWords ?? [];
  return (
    <div className="text-sm">
      <p>{wordCheckText(result.wordCheck)}</p>
      {words.length > 0 ? (
        <ul className="list-disc pl-5">
          {words.map((word) => (
            <li key={word.phrase}>{foundWordText(word)}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** Whether a model needs data retention at the provider (a 400 then says so), from the server's options. */
export function retentionOf(models: readonly TestModelOption[]): (model: string) => boolean {
  return (model) => models.find((option) => option.id === model)?.needsDataRetention ?? false;
}

/**
 * A case's results, newest first: how each went, on which model and effort, how it changed since
 * the run before, and on expanding, the score in detail and every attempt with what the AI sent
 * back. Then a saved answer's own run when it was saved, scored against what the case expects.
 */
export function CaseResults({
  results,
  original,
  limits,
  models,
}: {
  results: readonly TestRunResultView[];
  /** Left out for a written chat, which never had a run of its own. */
  original?: TestCaseDetail["original"];
  limits: TestExtractionLimits;
  models: readonly TestModelOption[];
}) {
  const needsRetention = retentionOf(models);
  return (
    <div className="flex flex-col gap-6">
      {results.length === 0 ? <p className="text-sm text-muted">This case hasn&apos;t been run yet.</p> : null}
      <ul className="flex flex-col gap-3">
        {results.map((result) => (
          <li key={result.id} className="flex flex-col gap-2 rounded-2xl border border-line bg-surface p-4">
            <div className="flex flex-col gap-1">
              <p className="font-medium">{resultHeadline(result)}</p>
              <p className="text-sm text-muted">
                {`${result.modelLabel} · ${EFFORT_LABELS[result.effort]} · ${result.finishedAt ? formatDateTime(result.finishedAt) : "not finished"}`}
                {result.change ? ` · ${CHANGE_LABELS[result.change]}` : ""}
              </p>
              <Link href={`/staff/test/runs/${result.runId}`} prefetch={false} className="inline-flex min-h-11 items-center self-start text-sm text-accent underline-offset-4 hover:underline">
                Open the run
              </Link>
              <FoundWords result={result} />
            </div>
            {result.score || result.attempts.length > 0 ? (
              <details className="rounded-xl border border-line">
                <summary className="flex min-h-11 cursor-pointer items-center px-3 text-sm font-medium">Show what it found and how</summary>
                <div className="flex flex-col gap-3 px-3 pb-3">
                  {result.score ? <ScoreDetail score={result.score} /> : null}
                  {result.attempts.map((attempt) => (
                    <AttemptCard key={attempt.id} attempt={attempt} limits={limits} needsDataRetention={needsRetention(attempt.model)} />
                  ))}
                </div>
              </details>
            ) : null}
          </li>
        ))}
      </ul>

      {original === undefined ? null : (
        <section aria-labelledby="case-original" className="flex flex-col gap-3">
          <h3 id="case-original" className="font-semibold">
            The answer&apos;s own run
          </h3>
          {original === null ? (
            <p className="text-sm text-muted">Not recorded: the chat was coded before the testing tools existed, or not at all.</p>
          ) : (
            <>
              {original.score ? (
                <>
                  <p className="text-sm">{`Against what this case expects: ${RUN_OUTCOME_LABELS[original.score.outcome]}.`}</p>
                  <ScoreDetail score={original.score} />
                </>
              ) : (
                <p className="text-sm text-muted">It had no usable reply, so there is nothing to score.</p>
              )}
              {original.attempts.map((attempt) => (
                <AttemptCard key={attempt.id} attempt={attempt} limits={limits} needsDataRetention={needsRetention(attempt.model)} />
              ))}
            </>
          )}
        </section>
      )}
    </div>
  );
}
