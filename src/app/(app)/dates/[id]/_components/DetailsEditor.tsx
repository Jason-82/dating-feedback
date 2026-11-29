"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button, Card, Field, Notice, Select, TextInput } from "@/components/ui";
import { api, ApiError } from "@/lib/api-client";
import type { DateSummary, UpdateDateBody } from "@/lib/contracts";
import { MET_VIA, MET_VIA_LABELS, type MetVia } from "@/lib/domain";
import { formatDay } from "../../_lib/format";
import { isDayBetween } from "../../_lib/outcomes";

/**
 * The date's private label, its date and how they met. The label can always change; the date and
 * how they met only until the date has a link, since the link was made for them.
 */
export function DetailsEditor({
  dateId,
  label,
  dateOfDate,
  metVia,
  hasLink,
  today,
  earliest,
  labelMax,
}: {
  dateId: string;
  label: string;
  dateOfDate: string;
  metVia: MetVia;
  hasLink: boolean;
  today: string;
  earliest: string;
  labelMax: number;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [labelInput, setLabelInput] = useState(label);
  const [dayInput, setDayInput] = useState(dateOfDate);
  const [metViaInput, setMetViaInput] = useState<MetVia>(metVia);
  const [errors, setErrors] = useState<{ label?: string; dateOfDate?: string }>({});
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [pending, setPending] = useState(false);

  function startEditing() {
    setLabelInput(label);
    setDayInput(dateOfDate);
    setMetViaInput(metVia);
    setErrors({});
    setError(null);
    setSaved(false);
    setEditing(true);
  }

  function changes(): UpdateDateBody {
    const body: UpdateDateBody = {};
    if (labelInput.trim() !== label) body.label = labelInput.trim();
    if (!hasLink && dayInput !== dateOfDate) body.dateOfDate = dayInput;
    if (!hasLink && metViaInput !== metVia) body.metVia = metViaInput;
    return body;
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const found: { label?: string; dateOfDate?: string } = {};
    const length = [...labelInput.trim()].length;
    if (length < 1 || length > labelMax) found.label = `Use 1 to ${labelMax} characters.`;
    if (!hasLink && !isDayBetween(dayInput, earliest, today)) found.dateOfDate = "Pick a day from the last 12 months, up to today.";
    setErrors(found);
    setError(null);
    if (Object.keys(found).length > 0) return;

    const body = changes();
    if (Object.keys(body).length === 0) {
      setEditing(false);
      return;
    }
    setPending(true);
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

  if (!editing) {
    return (
      <Card className="flex flex-col gap-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-medium text-muted">Details</h2>
            <p aria-live="polite" className="text-sm text-positive">
              {saved ? "Saved." : null}
            </p>
          </div>
          <Button variant="secondary" onClick={startEditing} className="shrink-0">
            Edit
          </Button>
        </div>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted">Label</dt>
          <dd className="[overflow-wrap:anywhere]">{label}</dd>
          <dt className="text-muted">Date</dt>
          <dd>{formatDay(dateOfDate, today)}</dd>
          <dt className="text-muted">How you met</dt>
          <dd>{MET_VIA_LABELS[metVia]}</dd>
        </dl>
      </Card>
    );
  }

  return (
    <Card>
      <form method="post" onSubmit={save} noValidate className="flex flex-col gap-4">
        <h2 className="text-sm font-medium text-muted">Details</h2>
        <Field label="Label" hint="Private: only you see it." error={errors.label}>
          {({ id, describedBy, invalid }) => (
            <TextInput
              id={id}
              autoComplete="off"
              required
              value={labelInput}
              onChange={(event) => setLabelInput(event.target.value)}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
            />
          )}
        </Field>
        <Field
          label="Date of the date"
          hint={hasLink ? "This can't change once the date has a feedback link." : undefined}
          error={errors.dateOfDate}
        >
          {({ id, describedBy, invalid }) => (
            <TextInput
              id={id}
              type="date"
              required
              disabled={hasLink}
              min={earliest}
              max={today}
              value={dayInput}
              onChange={(event) => setDayInput(event.target.value)}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
            />
          )}
        </Field>
        <Field label="How you met" hint={hasLink ? "This can't change once the date has a feedback link." : undefined}>
          {({ id, describedBy }) => (
            <Select
              id={id}
              disabled={hasLink}
              value={metViaInput}
              onChange={(event) => setMetViaInput(event.target.value as MetVia)}
              aria-describedby={describedBy}
            >
              {MET_VIA.map((value) => (
                <option key={value} value={value}>
                  {MET_VIA_LABELS[value]}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <div>
          <div aria-live="polite">
            {error ? (
              <Notice tone="error" className="mb-3">
                {error}
              </Notice>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" loading={pending}>
              Save
            </Button>
            <Button variant="ghost" onClick={() => setEditing(false)} disabled={pending}>
              Cancel
            </Button>
          </div>
        </div>
      </form>
    </Card>
  );
}
