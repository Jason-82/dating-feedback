"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button, Card, Notice, cx } from "@/components/ui";
import { api, ApiError } from "@/lib/api-client";

type Feedback = { rating: number; newInfo: boolean };

const RATINGS = [1, 2, 3, 4, 5] as const;

/**
 * The report's two questions (spec: Requester: results): a 1-to-5 rating and "Did this tell you
 * something new?". Shows the saved answers, which can be changed.
 */
export function RatingForm({ reportId, feedback }: { reportId: string; feedback: Feedback | null }) {
  const router = useRouter();
  const [saved, setSaved] = useState<Feedback | null>(feedback);
  const [editing, setEditing] = useState(feedback === null);
  const [rating, setRating] = useState<number | null>(feedback?.rating ?? null);
  const [newInfo, setNewInfo] = useState<boolean | null>(feedback?.newInfo ?? null);
  const [error, setError] = useState<string | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (rating === null || newInfo === null) {
      setError("Answer both questions, then save.");
      return;
    }
    setPending(true);
    setError(null);
    try {
      const result = await api<{ report: { feedback: Feedback | null } }>(`/api/reports/${reportId}/rating`, {
        body: { rating, newInfo },
      });
      setSaved(result.report.feedback ?? { rating, newInfo });
      setEditing(false);
      setJustSaved(true);
      router.refresh();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Something went wrong. Please try again.");
    } finally {
      setPending(false);
    }
  }

  if (!editing && saved) {
    return (
      <Card className="flex flex-col gap-3">
        <h2 className="text-lg font-semibold">Your rating</h2>
        <p aria-live="polite">
          {justSaved ? "Saved, thank you. " : null}
          You rated this report {saved.rating} out of 5 and said it {saved.newInfo ? "told you something new" : "didn't tell you anything new"}.
        </p>
        <Button
          variant="secondary"
          className="self-start"
          onClick={() => {
            setRating(saved.rating);
            setNewInfo(saved.newInfo);
            setJustSaved(false);
            setEditing(true);
          }}
        >
          Change my answers
        </Button>
      </Card>
    );
  }

  return (
    <Card>
      <form method="post" onSubmit={submit} noValidate className="flex flex-col gap-5">
        <h2 className="text-lg font-semibold">Rate this report</h2>
        <fieldset className="flex flex-col gap-2" aria-describedby="rating-scale">
          <legend className="mb-1 text-sm font-medium">How useful was it?</legend>
          <p id="rating-scale" className="-mt-1 text-sm text-muted">
            1 is not useful, 5 is very useful.
          </p>
          <div className="flex gap-2">
            {RATINGS.map((value) => (
              <PillRadio key={value} name="rating" checked={rating === value} onChange={() => setRating(value)} label={String(value)} />
            ))}
          </div>
        </fieldset>
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-sm font-medium">Did this tell you something new?</legend>
          <div className="flex gap-2">
            <PillRadio name="newInfo" checked={newInfo === true} onChange={() => setNewInfo(true)} label="Yes" />
            <PillRadio name="newInfo" checked={newInfo === false} onChange={() => setNewInfo(false)} label="No" />
          </div>
        </fieldset>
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
            {saved ? (
              <Button variant="ghost" disabled={pending} onClick={() => setEditing(false)}>
                Cancel
              </Button>
            ) : null}
          </div>
        </div>
      </form>
    </Card>
  );
}

/** A native radio drawn as a 44px pill, so it stays keyboard- and screen-reader-friendly. */
function PillRadio({ name, checked, onChange, label }: { name: string; checked: boolean; onChange: () => void; label: string }) {
  return (
    <label
      className={cx(
        "relative inline-flex min-h-11 min-w-11 flex-1 cursor-pointer items-center justify-center rounded-xl border px-3 text-base font-medium transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[var(--focus)]",
        checked ? "border-accent bg-accent text-accent-foreground" : "border-line bg-surface hover:bg-surface-2",
      )}
    >
      <input type="radio" name={name} checked={checked} onChange={onChange} className="sr-only" />
      {label}
    </label>
  );
}
