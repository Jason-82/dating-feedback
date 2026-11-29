"use client";

import { useId, useState } from "react";
import { Button, Field, Notice, TextArea } from "@/components/ui";
import { REPORT_SAFETY } from "@/lib/copy";
import { SAFETY_CATEGORIES, SAFETY_CATEGORY_LABELS, type SafetyCategory } from "@/lib/domain";
import { Frame, ScreenHeading, safetyNote, useFlow } from "./flow";
import type { ResponderTransport } from "./transport";

const MAX_DETAILS = 2000;
const DETAILS_COUNTER_FROM = MAX_DETAILS - 200;

/**
 * "Report a safety concern" (spec: Safety handling). Goes to moderation only and never changes
 * anything the requester sees. Works on every screen, including expired and closed links, with
 * no 18+ step first.
 */
export function SafetyForm({
  transport,
  onFailure,
  onBack,
}: {
  transport: ResponderTransport;
  onFailure: (error: unknown) => string | null;
  /** Back to the screen the form was opened from; omitted where the form is the screen itself. */
  onBack?: () => void;
}) {
  const { firstName } = useFlow();
  const id = useId();
  const [category, setCategory] = useState<SafetyCategory | null>(null);
  const [details, setDetails] = useState("");
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (!category) {
      setError("Choose the option that fits best.");
      return;
    }
    setSending(true);
    setError(null);
    try {
      const note = details.trim();
      await transport.reportSafety(note ? { category, details: note } : { category });
      setSent(true);
    } catch (failure) {
      setError(onFailure(failure));
    } finally {
      setSending(false);
    }
  }

  if (sent) {
    return (
      <div aria-live="polite">
        <p className="text-lg font-semibold">Thank you for telling us.</p>
        <p className="mt-2">Our safety team will review it. {firstName ? `${firstName} won't see it.` : "The person you went out with won't see it."}</p>
        {onBack ? (
          <Button variant="secondary" className="mt-6" onClick={onBack}>
            Back
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <form
      method="post"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div role="radiogroup" aria-labelledby={`${id}-what`} aria-describedby={error ? `${id}-error` : undefined}>
        <p id={`${id}-what`} className="font-medium">
          What happened?
        </p>
        <div className="mt-3 grid gap-2">
          {SAFETY_CATEGORIES.map((value) => (
            <label
              key={value}
              className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border border-line bg-surface px-3 py-2 text-sm has-[:checked]:border-accent has-[:checked]:bg-accent-soft"
            >
              <input
                type="radio"
                name={`${id}-category`}
                value={value}
                checked={category === value}
                onChange={() => {
                  setCategory(value);
                  setError(null);
                }}
                className="size-4 shrink-0 accent-accent"
              />
              {SAFETY_CATEGORY_LABELS[value]}
            </label>
          ))}
        </div>
      </div>

      <div className="mt-6">
        <Field
          label="Anything you'd like to add (optional)"
          hint={details.length >= DETAILS_COUNTER_FROM ? `${MAX_DETAILS - details.length} characters left` : undefined}
        >
          {({ id: fieldId, describedBy }) => (
            <TextArea
              id={fieldId}
              aria-describedby={describedBy}
              maxLength={MAX_DETAILS}
              value={details}
              onChange={(event) => setDetails(event.target.value)}
            />
          )}
        </Field>
      </div>

      {error ? (
        <div id={`${id}-error`} className="mt-4">
          <Notice tone="error">{error}</Notice>
        </div>
      ) : null}
      <div className="mt-6 flex flex-wrap gap-3">
        <Button type="submit" size="lg" loading={sending}>
          Send to our safety team
        </Button>
        {onBack ? (
          <Button variant="secondary" size="lg" disabled={sending} onClick={onBack}>
            Cancel
          </Button>
        ) : null}
      </div>
      <p className="mt-6 text-sm text-muted">
        If you&apos;re in danger right now, call{" "}
        <a href="tel:911" className="font-medium text-accent underline underline-offset-4">
          911
        </a>
        .
      </p>
    </form>
  );
}

/** The form as its own screen, opened from the safety link on any other screen. */
export function SafetyScreen({
  transport,
  onFailure,
  onBack,
}: {
  transport: ResponderTransport;
  onFailure: (error: unknown) => string | null;
  onBack: () => void;
}) {
  const { firstName } = useFlow();
  return (
    <Frame
      header={
        <button type="button" onClick={onBack} className="-ml-2 min-h-11 rounded-lg px-2 text-sm text-muted hover:text-foreground">
          ← Back
        </button>
      }
    >
      <ScreenHeading>{REPORT_SAFETY}</ScreenHeading>
      <p className="mt-2 text-muted">{safetyNote(firstName)}</p>
      <div className="mt-6">
        <SafetyForm transport={transport} onFailure={onFailure} onBack={onBack} />
      </div>
    </Frame>
  );
}
