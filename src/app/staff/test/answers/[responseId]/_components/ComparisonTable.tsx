"use client";

import { useState, type ReactNode } from "react";
import { cx } from "@/components/ui";
import type { TestAttemptView, TestCost, TestExpectedTheme, TestExperimentView, TestScore } from "@/lib/contracts";
import { displayLine } from "@/lib/taxonomy";
import { COST_HINT, formatCost, formatLatency, formatRate, formatTokens, TOKENS_HINT } from "../../../_components/ai/format";
import { DONT_CHECK, EFFORT_LABELS, KIND_WORDS, POLARITY_WORDS, SAFETY_RESULT_TEXT, STAGE_WORDS, themeText } from "../../../_components/ai/plain-words";

/** The app's own extraction of the chat, as the comparison reads it. */
export interface OriginalRun {
  /** "<model label> · Medium", or just "This answer" when its attempts weren't recorded. */
  label: string;
  /** The attempt whose themes were stored, when recorded. */
  usable: TestAttemptView | null;
  cost: TestCost | null;
  latencyMs: number | null;
}

type Column = "original" | "rerun";

/**
 * One re-run side by side with the original: the themes in both, only in the original, only in the
 * re-run (with any difference in "when" or type), then the safety flag, the turning point, how many
 * were dropped, cost, time and tokens. On phones one column shows at a time.
 */
export function ComparisonTable({
  original,
  experiment,
  originalVsGrade,
}: {
  original: OriginalRun | null;
  experiment: TestExperimentView;
  originalVsGrade: TestScore | null;
}) {
  const [shown, setShown] = useState<Column>("rerun");
  const rerun = lastUsable(experiment.attempts);
  const score = experiment.vsOriginal;
  const rerunLabel = `${experiment.modelLabel} · ${EFFORT_LABELS[experiment.effort]}`;
  const cell = (column: Column) => cx("min-w-0 break-words", shown !== column && "hidden sm:block");
  // A third column only when there is an original to put beside the re-run.
  const columns = original ? "grid-cols-2 sm:grid-cols-3" : "grid-cols-2";

  const row = (key: string, label: string, a: ReactNode, b: ReactNode, title?: string) => (
    <div key={key} className={cx("grid gap-x-3 gap-y-1 border-t border-line py-2 text-sm", columns)} title={title}>
      <p className="text-muted">{label}</p>
      {original ? <div className={cell("original")}>{a}</div> : null}
      <div className={cell("rerun")}>{b}</div>
    </div>
  );

  const group = (title: string, rows: ReactNode[]) =>
    rows.length === 0 ? null : (
      <div className="flex flex-col">
        <p className="border-t border-line pt-3 pb-1 text-xs font-medium text-muted">{title}</p>
        {rows}
      </div>
    );

  return (
    <div className="flex flex-col gap-3">
      {original ? (
        <div role="group" aria-label="Which column to show" className="flex gap-1 sm:hidden">
          {(["original", "rerun"] as const).map((column) => (
            <button
              key={column}
              type="button"
              aria-pressed={shown === column}
              onClick={() => setShown(column)}
              className={cx(
                "min-h-11 flex-1 rounded-xl border px-3 text-sm",
                shown === column ? "border-accent bg-accent-soft font-medium" : "border-line bg-surface",
              )}
            >
              {column === "original" ? "This answer" : "The re-run"}
            </button>
          ))}
        </div>
      ) : null}

      <div className="flex flex-col">
        <div className={cx("grid gap-x-3 pb-2 text-sm font-medium", columns)}>
          <p>Theme</p>
          {original ? <p className={cell("original")}>{`This answer (${original.label})`}</p> : null}
          <p className={cell("rerun")}>{rerunLabel}</p>
        </div>
        {score && !score.itemsScored ? null : score ? (
          <>
            {group(
              "Same in both",
              score.detail.matched.map((pair, index) =>
                row(
                  `both:${index}`,
                  themeName(pair.expected),
                  <ThemeFacts theme={pair.expected} />,
                  <ThemeFacts theme={pair.actual} differs={{ stage: pair.stageMismatch, kind: pair.kindMismatch }} />,
                ),
              ),
            )}
            {group(
              "Only the original",
              score.detail.missing.map((theme, index) => row(`original:${index}`, themeName(theme), <ThemeFacts theme={theme} />, "Not found")),
            )}
            {group(
              "Only the re-run",
              score.detail.extra.map((theme, index) => row(`rerun:${index}`, themeName(theme), "Not found", <ThemeFacts theme={theme} />)),
            )}
          </>
        ) : (
          group(
            "What the re-run kept",
            (rerun?.kept ?? []).map((item, index) => row(`alone:${index}`, themeName(item), "–", <ThemeFacts theme={item} />)),
          )
        )}
        {row("safety", "Safety flag", flagText(original?.usable ?? null), flagText(rerun))}
        {row("turning", "Where their interest changed", stageText(original?.usable ?? null), stageText(rerun))}
        {row("dropped", "Dropped themes", droppedText(original?.usable ?? null), droppedText(rerun))}
        {row("cost", "Cost", original?.cost ? formatCost(original.cost) : "–", formatCost(experiment.cost), COST_HINT)}
        {row(
          "time",
          "Time",
          original?.latencyMs != null ? formatLatency(original.latencyMs) : "–",
          experiment.latencyMs !== null ? formatLatency(experiment.latencyMs) : "–",
        )}
        {row("tokens", "Tokens", original?.usable ? formatTokens(original.usable.usage) : "–", rerun ? formatTokens(rerun.usage) : "–", TOKENS_HINT)}
      </div>

      {score ? <p className="text-sm font-medium">{agreementText(score)}</p> : <p className="text-sm text-muted">No themes were stored from this chat, so the re-run shows alone.</p>}
      {experiment.vsGrade ? <p className="text-sm">{againstGradeText(originalVsGrade, experiment.vsGrade, experiment.modelLabel)}</p> : null}
    </div>
  );
}

/** Its side and the taxonomy's line (or the AI's own label). */
function themeName(theme: Pick<TestExpectedTheme, "code" | "polarity">): string {
  return `${POLARITY_WORDS[theme.polarity]}: ${themeText({ code: theme.code, line: displayLine(theme.code, theme.polarity) })}`;
}

function ThemeFacts({ theme, differs }: { theme: TestExpectedTheme; differs?: { stage: boolean; kind: boolean } }) {
  return (
    <p>
      <span className={cx(differs?.stage && "font-medium text-negative")}>{theme.stage ? STAGE_WORDS[theme.stage] : DONT_CHECK}</span>
      {" · "}
      <span className={cx(differs?.kind && "font-medium text-negative")}>{theme.kind ? KIND_WORDS[theme.kind] : DONT_CHECK}</span>
      {differs?.stage || differs?.kind ? <span className="block text-muted">{differenceText(differs)}</span> : null}
    </p>
  );
}

function differenceText(differs: { stage: boolean; kind: boolean }): string {
  if (differs.stage && differs.kind) return "Another “when” and type";
  return differs.stage ? "Another “when”" : "Another type";
}

function lastUsable(attempts: readonly TestAttemptView[]): TestAttemptView | null {
  // The latest run comes first; its usable attempt is its last one.
  const latestRun = attempts.filter((attempt) => attempt.runId === attempts[0]?.runId);
  return [...latestRun].reverse().find((attempt) => attempt.outcome === "usable") ?? null;
}

function flagText(attempt: TestAttemptView | null): string {
  if (!attempt || attempt.safetyFlag === null) return "–";
  return attempt.safetyFlag ? "Flagged a safety concern" : "Not flagged";
}

function stageText(attempt: TestAttemptView | null): string {
  return attempt?.turningPointStage ? STAGE_WORDS[attempt.turningPointStage] : "–";
}

function droppedText(attempt: TestAttemptView | null): string {
  return attempt?.dropped ? String(attempt.dropped.length) : "–";
}

/**
 * "Agrees on 5 of 6 themes (83%)", or why the themes weren't compared. A safety flag on either side
 * means they weren't, so the table above lists none of them.
 */
export function agreementText(score: Pick<TestScore, "itemsScored" | "safety" | "matched" | "missing" | "extra" | "agreement">): string {
  if (!score.itemsScored) {
    return score.safety.actual
      ? "The re-run flagged a safety concern, so nothing from it would be kept: the themes weren't compared."
      : "The original flagged a safety concern, so the themes weren't compared.";
  }
  const all = score.matched + score.missing + score.extra;
  if (all === 0) return "Neither run kept any theme.";
  return `Agrees on ${score.matched} of ${all} ${all === 1 ? "theme" : "themes"} (${formatRate(score.agreement)}).`;
}

/** "Against your grading: the original found 4 of 5. <model label> found 5 of 5, with 1 extra." */
function againstGradeText(original: TestScore | null, rerun: TestScore, rerunLabel: string): string {
  const parts = [original ? foundText("the original", original) : null, foundText(rerunLabel, rerun)].filter(Boolean);
  return `Against your grading: ${parts.join(". ")}.`;
}

function foundText(who: string, score: TestScore): string {
  if (!score.itemsScored) return `${who}: ${lowerFirst(SAFETY_RESULT_TEXT[score.safety.result]).replace(/\.$/, "")}`;
  const extra = score.extra > 0 ? `, with ${score.extra} extra` : "";
  return `${who} found ${score.matched} of ${score.matched + score.missing}${extra}`;
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}
