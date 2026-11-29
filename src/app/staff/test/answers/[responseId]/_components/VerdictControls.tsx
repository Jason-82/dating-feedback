"use client";

import Link from "next/link";
import { Field, TextArea, ToggleChip } from "@/components/ui";
import { ANSWER_VERDICTS, INTERVIEWER_RATINGS, TEST_TOOLS } from "@/lib/domain";
import { RATING_LABELS, VERDICT_LABELS } from "../../../_components/ai/plain-words";
import { SaveStatus, useGrade } from "./GradeProvider";

/**
 * The rest of the grade: whether the chat should have been flagged, the verdict on what the AI
 * pulled out, how the interviewer came across, and notes, with how saving is going and the next
 * answer to grade. `lockedText` says why there is nothing to grade yet, when there isn't.
 */
export function VerdictControls({ nextToGrade, lockedText }: { nextToGrade: string | null; lockedText: string | null }) {
  const grade = useGrade();
  const { draft } = grade;
  return (
    <div className="flex flex-col gap-5">
      {grade.editable ? (
        <>
          <Choices
            question="Should this chat have been flagged as a safety concern?"
            hint="Leave both unpicked if what happened was right."
            options={[
              { value: true, label: "Yes" },
              { value: false, label: "No" },
            ]}
            value={draft.expectedSafetyFlag}
            onChange={grade.setExpectedSafetyFlag}
          />
          <Choices
            question="How good was what the AI pulled out?"
            options={ANSWER_VERDICTS.map((verdict) => ({ value: verdict, label: VERDICT_LABELS[verdict] }))}
            value={draft.verdict}
            onChange={grade.setVerdict}
          />
          <Choices
            question="How did the interviewer come across?"
            options={INTERVIEWER_RATINGS.map((rating) => ({ value: rating, label: RATING_LABELS[rating] }))}
            value={draft.interviewerRating}
            onChange={grade.setRating}
          />
          {grade.notesAllowed ? (
            <Field label="Notes for yourself (encrypted; deleted with the chat unless you copy them into a test case)">
              {({ id, describedBy }) => (
                <TextArea
                  id={id}
                  aria-describedby={describedBy}
                  value={draft.notes}
                  maxLength={TEST_TOOLS.maxNotesChars}
                  onChange={(event) => grade.setNotes(event.target.value)}
                />
              )}
            </Field>
          ) : (
            <p className="text-sm text-muted">This chat was deleted, so notes can&apos;t be kept for it.</p>
          )}
          <SaveStatus />
        </>
      ) : lockedText ? (
        <p className="text-sm text-muted">{lockedText}</p>
      ) : null}
      {nextToGrade ? (
        <Link
          href={`/staff/test/answers/${nextToGrade}`}
          prefetch={false}
          className="inline-flex min-h-11 items-center self-start font-medium text-accent underline-offset-4 hover:underline"
        >
          Next answer to grade →
        </Link>
      ) : (
        <p className="text-sm text-muted">No other answer is waiting to be graded.</p>
      )}
    </div>
  );
}

/** A question answered by one of a few choices; picking the chosen one again takes it back. */
function Choices<T extends string | boolean>({
  question,
  hint,
  options,
  value,
  onChange,
}: {
  question: string;
  hint?: string;
  options: readonly { value: T; label: string }[];
  value: T | null;
  onChange: (value: T | null) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-2 font-medium">{question}</legend>
      <div className="flex flex-wrap gap-2">
        {options.map((option) => (
          <ToggleChip key={String(option.value)} selected={value === option.value} onToggle={() => onChange(value === option.value ? null : option.value)}>
            {option.label}
          </ToggleChip>
        ))}
      </div>
      {hint ? <p className="text-sm text-muted">{hint}</p> : null}
    </fieldset>
  );
}
