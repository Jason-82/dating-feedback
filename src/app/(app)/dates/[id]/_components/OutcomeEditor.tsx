"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button, Card, Field, Notice, TextInput } from "@/components/ui";
import { api, ApiError } from "@/lib/api-client";
import type { DateSummary, UpdateDateBody } from "@/lib/contracts";
import { NO_REPLY_WAIT_DAYS, type DateOutcome, type DisplayOutcome } from "@/lib/domain";
import { outcomeText } from "../../_components/badges";
import { ChoiceList, type Choice } from "../../_components/ChoiceList";
import { formatDay } from "../../_lib/format";
import { isDayBetween, outcomeChoices, outcomeOptions } from "../../_lib/outcomes";

/**
 * How the ask went (spec: Outcome rules). Yes, no, "No reply yet" and "I didn't ask" can be picked
 * at any time; the two endings only while the outcome is yes or already an ending. There's no way to
 * clear an outcome. "No reply yet" asks for the day they asked, which moves the 7-day point. A link
 * already made never changes.
 */
export function OutcomeEditor({
  dateId,
  outcome,
  displayOutcome,
  askedOn,
  dateOfDate,
  today,
  hasLink,
}: {
  dateId: string;
  outcome: DateOutcome | null;
  displayOutcome: DisplayOutcome | null;
  askedOn: string | null;
  dateOfDate: string;
  today: string;
  hasLink: boolean;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(outcome === null);
  const [selected, setSelected] = useState<DateOutcome | null>(outcome);
  const [askedOnInput, setAskedOnInput] = useState(askedOn ?? today);
  const [askedOnError, setAskedOnError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [pending, setPending] = useState(false);

  const changed = selected !== null && (selected !== outcome || (selected === "waiting" && askedOnInput !== askedOn));

  function startEditing() {
    setSelected(outcome);
    setAskedOnInput(askedOn ?? today);
    setAskedOnError(null);
    setError(null);
    setSaved(false);
    setEditing(true);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || !changed) return;
    if (selected === "waiting" && !isDayBetween(askedOnInput, dateOfDate, today)) {
      setAskedOnError("Pick a day between the date and today.");
      return;
    }
    setAskedOnError(null);
    setError(null);
    setPending(true);
    const body: UpdateDateBody = selected === "waiting" ? { outcome: selected, askedOn: askedOnInput } : { outcome: selected };
    try {
      await api<{ date: DateSummary }>(`/api/dates/${dateId}`, { method: "PATCH", body });
      setEditing(false);
      setSaved(true);
      router.refresh();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Something went wrong. Please try again.");
      if (caught instanceof ApiError && caught.code === "conflict") router.refresh();
    } finally {
      setPending(false);
    }
  }

  const choices: Choice<DateOutcome>[] = outcomeChoices(outcomeOptions(outcome), !hasLink).map((choice) =>
    choice.value === "waiting"
      ? {
          ...choice,
          detail: (
            <Field
              label="Day you asked"
              hint={`The link is offered ${NO_REPLY_WAIT_DAYS} days after this day.`}
              error={askedOnError}
            >
              {({ id, describedBy, invalid }) => (
                <TextInput
                  id={id}
                  type="date"
                  required
                  min={dateOfDate}
                  max={today}
                  value={askedOnInput}
                  onChange={(event) => setAskedOnInput(event.target.value)}
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                />
              )}
            </Field>
          ),
        }
      : choice,
  );

  return (
    <Card className="flex flex-col gap-4">
      {editing ? (
        <form method="post" onSubmit={save} noValidate className="flex flex-col gap-4">
          <ChoiceList
            name="outcome"
            legend="How did the ask go?"
            description={
              hasLink
                ? "Changing this doesn't change the link you already made."
                : outcome === null
                  ? "Ask for a second date yourself, the normal way, then log how it went."
                  : undefined
            }
            choices={choices}
            value={selected}
            onChange={setSelected}
          />
          <div>
            <div aria-live="polite">
              {error ? (
                <Notice tone="error" className="mb-3">
                  {error}
                </Notice>
              ) : null}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" loading={pending} disabled={!changed}>
                Save
              </Button>
              {outcome !== null ? (
                <Button variant="ghost" onClick={() => setEditing(false)} disabled={pending}>
                  Cancel
                </Button>
              ) : null}
            </div>
          </div>
        </form>
      ) : (
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-medium text-muted">How did the ask go?</h2>
            <p className="mt-1 text-lg font-medium">{outcomeText(displayOutcome)}</p>
            {outcome === "waiting" && askedOn ? (
              <p className="text-sm text-muted">You asked on {formatDay(askedOn, today)}.</p>
            ) : null}
            <p aria-live="polite" className="text-sm text-positive">
              {saved ? "Saved." : null}
            </p>
          </div>
          <Button variant="secondary" onClick={startEditing} className="shrink-0">
            Change
          </Button>
        </div>
      )}
    </Card>
  );
}
