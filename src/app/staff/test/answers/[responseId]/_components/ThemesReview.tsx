"use client";

import { Button, ToggleChip } from "@/components/ui";
import type { TestExpectedTheme, TestExtractionLimits, TestStoredItem, TestThemeCorrection } from "@/lib/contracts";
import { GRADE_MARKS, RETENTION, type GradeMark } from "@/lib/domain";
import { ThemePicker } from "../../../_components/ai/ThemePicker";
import {
  confidenceText,
  DONT_CHECK,
  KIND_WORDS,
  legendLines,
  MARK_LABELS,
  POLARITY_WORDS,
  SPECIFICITY_WORDS,
  STAGE_WORDS,
  themeText,
} from "../../../_components/ai/plain-words";
import { useGrade } from "./GradeProvider";

/**
 * The themes the app stored from the chat, each with what it says and how sure the AI was, and the
 * founder's mark: Correct, Partly or Wrong. Partly or Wrong asks what it should have been (a theme
 * from the list; its type and "when" can be left unchecked). The summary is the AI's own words,
 * internal only: it never reaches a report.
 */
export function ThemesReview({ stored, limits }: { stored: readonly TestStoredItem[]; limits: Pick<TestExtractionLimits, "minConfidence"> }) {
  const grade = useGrade();
  if (stored.length === 0) return <p className="text-sm text-muted">No themes were stored from this chat.</p>;
  return (
    <div className="flex flex-col gap-3">
      <ul className="flex flex-col gap-3">
        {stored.map((item) => (
          <StoredTheme key={item.themeItemId} item={item} editable={grade.editable} />
        ))}
      </ul>
      <details className="text-sm">
        <summary className="flex min-h-11 cursor-pointer items-center font-medium">What these mean</summary>
        <dl className="flex flex-col gap-2 pb-2">
          {legendLines(limits).map(({ term, meaning }) => (
            <div key={term}>
              <dt className="font-medium">{term}</dt>
              <dd className="text-muted">{meaning}</dd>
            </div>
          ))}
        </dl>
      </details>
    </div>
  );
}

function StoredTheme({ item, editable }: { item: TestStoredItem; editable: boolean }) {
  const grade = useGrade();
  const mark = grade.markOf(item.themeItemId);
  return (
    <li className="flex flex-col gap-2 rounded-2xl border border-line bg-surface p-4">
      <p className="font-medium">{themeText(item)}</p>
      <p className="text-sm text-muted">
        {POLARITY_WORDS[item.polarity]} · {KIND_WORDS[item.kind]} · {STAGE_WORDS[item.stage]} · {specificityText(item.specificity)} ·{" "}
        {confidenceText(item.confidence)}
      </p>
      {item.paraphrase !== null ? (
        <p className="whitespace-pre-wrap break-words text-sm">{`The AI's summary (internal only): ${item.paraphrase}`}</p>
      ) : (
        <p className="text-sm text-muted">{item.paraphraseDeleted ? `Its summary was deleted after ${RETENTION.paraphraseDays} days, as every summary is.` : "No summary was kept."}</p>
      )}
      {editable ? (
        <div className="flex flex-col gap-2">
          <div role="group" aria-label="Your mark" className="flex flex-wrap gap-2">
            {GRADE_MARKS.map((option) => (
              <ToggleChip key={option} selected={mark?.mark === option} onToggle={() => grade.setMark(item.themeItemId, mark?.mark === option ? null : option)}>
                {MARK_LABELS[option]}
              </ToggleChip>
            ))}
          </div>
          {mark && mark.mark !== "correct" ? <Correction item={item} mark={mark.mark} shouldBe={mark.shouldBe} /> : null}
        </div>
      ) : null}
    </li>
  );
}

/** "It should have been…": the right theme, picked from the list. */
function Correction({ item, mark, shouldBe }: { item: TestStoredItem; mark: Exclude<GradeMark, "correct">; shouldBe: TestThemeCorrection | null }) {
  const grade = useGrade();
  const value: TestExpectedTheme | null = shouldBe
    ? { code: shouldBe.code ?? item.code, polarity: shouldBe.polarity ?? item.polarity, kind: shouldBe.kind ?? null, stage: shouldBe.stage ?? null }
    : null;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm text-muted">
        {mark === "partly"
          ? `What should it have been? A type or "when" left on "${DONT_CHECK}" keeps the one stored.`
          : "What should it have been? Leave it unpicked if nothing in the list fits."}
      </p>
      <div className="flex flex-wrap gap-2">
        <ThemePicker
          value={value}
          onChange={(theme) => grade.setCorrection(item.themeItemId, correctionOf(theme))}
          allowDontCheck
          label="It should have been…"
          title="It should have been…"
        />
        {shouldBe ? (
          <Button variant="ghost" onClick={() => grade.setCorrection(item.themeItemId, null)}>
            Clear
          </Button>
        ) : null}
      </div>
      {shouldBe ? <p className="text-sm text-muted">{correctionDetailText(item, mark, shouldBe)}</p> : null}
    </div>
  );
}

/**
 * The type and "when" a correction expects, which the picker's button doesn't name: "Type: Fit ·
 * When: First impression". One left unchecked keeps the stored one on a Partly mark, and isn't
 * checked at all on a Wrong one.
 */
export function correctionDetailText(
  item: Pick<TestStoredItem, "kind" | "stage">,
  mark: Exclude<GradeMark, "correct">,
  shouldBe: Pick<TestThemeCorrection, "kind" | "stage">,
): string {
  const kind = shouldBe.kind ? KIND_WORDS[shouldBe.kind] : mark === "partly" ? `${KIND_WORDS[item.kind]} (as stored)` : DONT_CHECK;
  const stage = shouldBe.stage ? STAGE_WORDS[shouldBe.stage] : mark === "partly" ? `${STAGE_WORDS[item.stage]} (as stored)` : DONT_CHECK;
  return `Type: ${kind} · When: ${stage}`;
}

/** A picked theme as a correction: its code and side, and its type and "when" when they're checked. */
function correctionOf(theme: TestExpectedTheme): TestThemeCorrection {
  return { code: theme.code, polarity: theme.polarity, ...(theme.kind ? { kind: theme.kind } : {}), ...(theme.stage ? { stage: theme.stage } : {}) };
}

function specificityText(specificity: number): string {
  return specificity === 0 || specificity === 1 || specificity === 2 ? SPECIFICITY_WORDS[specificity] : String(specificity);
}
