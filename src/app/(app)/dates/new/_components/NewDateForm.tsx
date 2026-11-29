"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button, Field, Notice, Select, TextInput } from "@/components/ui";
import { api, ApiError } from "@/lib/api-client";
import type { CreateDateBody, DateSummary } from "@/lib/contracts";
import { MET_VIA, MET_VIA_LABELS, type MetVia } from "@/lib/domain";
import { ChoiceList, type Choice } from "../../_components/ChoiceList";
import { isDayBetween, outcomeChoices } from "../../_lib/outcomes";

type Ask = "yes" | "no" | "waiting" | "not_asked" | "not_yet";
type FieldName = "label" | "dateOfDate" | "metVia" | "askedOn";

/**
 * Log a date: a private label, the date of the date, how they met, and optionally how the ask went.
 * The server checks every rule again; the checks here only save a round trip.
 */
export function NewDateForm({ today, earliest, labelMax }: { today: string; earliest: string; labelMax: number }) {
  const router = useRouter();
  const [label, setLabel] = useState("");
  const [dateOfDate, setDateOfDate] = useState(today);
  const [metVia, setMetVia] = useState<MetVia | "">("");
  const [ask, setAsk] = useState<Ask>("not_yet");
  const [askedOn, setAskedOn] = useState(today);
  const [errors, setErrors] = useState<Partial<Record<FieldName, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  function check(): Partial<Record<FieldName, string>> {
    const found: Partial<Record<FieldName, string>> = {};
    const length = [...label.trim()].length;
    if (length < 1 || length > labelMax) found.label = `Use 1 to ${labelMax} characters.`;
    if (!isDayBetween(dateOfDate, earliest, today)) found.dateOfDate = "Pick a day from the last 12 months, up to today.";
    if (metVia === "") found.metVia = "Choose how you met.";
    if (ask === "waiting" && !isDayBetween(askedOn, dateOfDate, today)) {
      found.askedOn = "Pick a day between the date and today.";
    }
    return found;
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const found = check();
    setErrors(found);
    setFormError(null);
    if (Object.keys(found).length > 0 || metVia === "") return;

    const body: CreateDateBody = {
      label: label.trim(),
      dateOfDate,
      metVia,
      ...(ask === "not_yet" ? {} : { outcome: ask }),
      ...(ask === "waiting" ? { askedOn } : {}),
    };
    setPending(true);
    try {
      const { date } = await api<{ date: DateSummary }>("/api/dates", { body });
      router.push(`/dates/${date.id}`);
    } catch (error) {
      setPending(false);
      setFormError(error instanceof ApiError ? error.message : "Something went wrong. Please try again.");
    }
  }

  const notYet: Choice<Ask> = { value: "not_yet", label: "Not yet", hint: "Come back and log it once you've asked." };
  const askChoices: Choice<Ask>[] = [...outcomeChoices<Ask>(["yes", "no", "waiting", "not_asked"], true), notYet].map((choice) =>
    choice.value === "waiting"
      ? {
          ...choice,
          detail: (
            <Field label="Day you asked" error={errors.askedOn}>
              {({ id, describedBy, invalid }) => (
                <TextInput
                  id={id}
                  type="date"
                  required
                  min={dateOfDate || earliest}
                  max={today}
                  value={askedOn}
                  onChange={(event) => setAskedOn(event.target.value)}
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
    <form method="post" onSubmit={submit} noValidate className="flex flex-col gap-5">
      <Field label="Label" hint="Private: only you see it. For example, “Sam, Nov 21”." error={errors.label}>
        {({ id, describedBy, invalid }) => (
          <TextInput
            id={id}
            name="label"
            autoComplete="off"
            required
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
          />
        )}
      </Field>

      <Field label="Date of the date" error={errors.dateOfDate}>
        {({ id, describedBy, invalid }) => (
          <TextInput
            id={id}
            name="dateOfDate"
            type="date"
            required
            min={earliest}
            max={today}
            value={dateOfDate}
            onChange={(event) => setDateOfDate(event.target.value)}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
          />
        )}
      </Field>

      <Field label="How you met" error={errors.metVia}>
        {({ id, describedBy, invalid }) => (
          <Select
            id={id}
            name="metVia"
            required
            value={metVia}
            onChange={(event) => setMetVia(event.target.value as MetVia | "")}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
          >
            <option value="" disabled>
              Choose one
            </option>
            {MET_VIA.map((value) => (
              <option key={value} value={value}>
                {MET_VIA_LABELS[value]}
              </option>
            ))}
          </Select>
        )}
      </Field>

      <ChoiceList
        name="ask"
        legend="How did the ask go?"
        description="Optional. Ask for a second date yourself, the normal way, then log how it went."
        choices={askChoices}
        value={ask}
        onChange={setAsk}
      />

      <div>
        <div aria-live="polite">
          {formError ? (
            <Notice tone="error" className="mb-3">
              {formError}
            </Notice>
          ) : null}
        </div>
        <Button type="submit" size="lg" full loading={pending}>
          Log date
        </Button>
      </div>
    </form>
  );
}
