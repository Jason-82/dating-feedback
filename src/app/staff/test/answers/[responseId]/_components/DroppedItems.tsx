"use client";

import { Button } from "@/components/ui";
import type { TestDroppedItemView, TestExpectedTheme, TestExtractionLimits } from "@/lib/contracts";
import { KINDS, POLARITIES, STAGES, type Kind, type Polarity, type Stage } from "@/lib/domain";
import { displayLine } from "@/lib/taxonomy";
import { ThemePicker } from "../../../_components/ai/ThemePicker";
import { droppedThemeTitle, dropReasonText, POLARITY_WORDS } from "../../../_components/ai/plain-words";
import { useGrade } from "./GradeProvider";

/**
 * The themes the AI wrote that the server's rules dropped, as the model wrote them, each with the
 * rule that dropped it. "It should have been kept" adds it to what the AI missed: straight away for a
 * theme from the list on a side it has a line for, otherwise through the picker.
 */
export function DroppedItems({
  dropped,
  limits,
}: {
  /** From the reply the app used; null when that isn't recorded. */
  dropped: readonly TestDroppedItemView[] | null;
  limits: Pick<TestExtractionLimits, "minConfidence" | "maxItems">;
}) {
  if (dropped === null) return <p className="text-sm text-muted">Not recorded (this chat was read before the testing tools existed).</p>;
  if (dropped.length === 0) return <p className="text-sm text-muted">Nothing was dropped.</p>;
  return (
    <ul className="flex flex-col gap-3">
      {dropped.map((item) => (
        <DroppedTheme key={item.index} item={item} limits={limits} />
      ))}
    </ul>
  );
}

function DroppedTheme({ item, limits }: { item: TestDroppedItemView; limits: Pick<TestExtractionLimits, "minConfidence" | "maxItems"> }) {
  const grade = useGrade();
  const side = isPolarity(item.wrote.polarity) ? POLARITY_WORDS[item.wrote.polarity] : item.wrote.polarity;
  const keepable = keepableTheme(item);
  return (
    <li className="flex flex-col gap-2 rounded-2xl border border-line p-4 text-sm">
      <p className="font-medium">{droppedThemeTitle(item)}</p>
      <p className="break-words text-muted">{`Item ${item.index + 1} · ${side} · as written: ${item.wrote.code}`}</p>
      <p>{dropReasonText(item, limits)}</p>
      {item.wrote.paraphrase ? <p className="whitespace-pre-wrap break-words text-muted">{`Its summary, as written: ${item.wrote.paraphrase}`}</p> : null}
      {grade.editable ? (
        keepable && grade.isMissed(keepable) ? (
          <div className="flex flex-wrap items-center gap-2">
            <p>Added to what it missed.</p>
            <Button variant="ghost" onClick={() => grade.removeMissed(keepable)}>
              Undo
            </Button>
          </div>
        ) : keepable ? (
          <Button variant="secondary" className="self-start" onClick={() => grade.addMissed(keepable)}>
            It should have been kept
          </Button>
        ) : (
          <ThemePicker value={null} onChange={grade.addMissed} allowDontCheck label="It should have been kept as…" title="It should have been kept as…" />
        )
      ) : null}
    </li>
  );
}

/**
 * The code a dropped theme names. A rule that comes before the code's check (the AI wasn't sure
 * enough, say) leaves it unnormalized, so the code as written is tried as it is.
 */
function codeOf(item: TestDroppedItemView): string {
  return item.normalizedCode ?? item.wrote.code;
}

/** The taxonomy's line for the dropped theme's side, or null. */
function lineOf(item: TestDroppedItemView): string | null {
  return item.line ?? (isPolarity(item.wrote.polarity) ? displayLine(codeOf(item), item.wrote.polarity) : null);
}

/**
 * The dropped theme as one the AI missed, when it names a theme from the list with a line on its
 * side; its type and "when" only where the AI wrote valid ones (else they're left unchecked).
 */
function keepableTheme(item: TestDroppedItemView): TestExpectedTheme | null {
  if (lineOf(item) === null || !isPolarity(item.wrote.polarity)) return null;
  return {
    code: codeOf(item),
    polarity: item.wrote.polarity,
    kind: (KINDS as readonly string[]).includes(item.wrote.kind) ? (item.wrote.kind as Kind) : null,
    stage: (STAGES as readonly string[]).includes(item.wrote.stage) ? (item.wrote.stage as Stage) : null,
  };
}

function isPolarity(value: string): value is Polarity {
  return (POLARITIES as readonly string[]).includes(value);
}
