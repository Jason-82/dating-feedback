"use client";

import { Button } from "@/components/ui";
import { TEST_TOOLS } from "@/lib/domain";
import { displayLine } from "@/lib/taxonomy";
import { ThemePicker } from "../../../_components/ai/ThemePicker";
import { DONT_CHECK, KIND_WORDS, POLARITY_WORDS, STAGE_WORDS, themeText } from "../../../_components/ai/plain-words";
import { useGrade } from "./GradeProvider";

/** "Did the AI miss anything?": themes from the list it should have found, each removable. */
export function MissedItems() {
  const grade = useGrade();
  const { missed } = grade.draft;
  return (
    <div className="flex flex-col gap-3">
      <p className="font-medium">Did the AI miss anything?</p>
      {missed.length > 0 ? (
        <ul className="flex flex-col gap-2">
          {missed.map((theme) => (
            <li key={`${theme.code}|${theme.polarity}`} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-surface-2 px-3 py-2 text-sm">
              <div>
                <p className="font-medium">{`${POLARITY_WORDS[theme.polarity]}: ${themeText({ code: theme.code, line: displayLine(theme.code, theme.polarity) })}`}</p>
                <p className="text-muted">
                  {`Type: ${theme.kind ? KIND_WORDS[theme.kind] : DONT_CHECK} · When: ${theme.stage ? STAGE_WORDS[theme.stage] : DONT_CHECK}`}
                </p>
              </div>
              {grade.editable ? (
                <Button variant="ghost" onClick={() => grade.removeMissed(theme)}>
                  Remove
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted">Nothing added yet.</p>
      )}
      {grade.editable && missed.length < TEST_TOOLS.maxMissedItems ? (
        <ThemePicker value={null} onChange={grade.addMissed} allowDontCheck label="+ Add a theme it missed" title="A theme it missed" />
      ) : null}
    </div>
  );
}
