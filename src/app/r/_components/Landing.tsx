"use client";

import { useRef, useState } from "react";
import { Button, Card, Notice } from "@/components/ui";
import type { ResponderState } from "@/lib/contracts";
import {
  AGE_CONFIRMATION,
  CHOICE_CHAT,
  CHOICE_QUICK,
  CLOSE_STOP,
  CLOSE_WRONG_PERSON,
  consentBullets,
  DATA_NOTE,
  landingHeadline,
  stopConfirmation,
  wrongPersonConfirmation,
} from "@/lib/copy";
import { Frame, SafetyEntry, ScreenHeading, Spinner, useLocalDay } from "./flow";
import type { CloseReason } from "./transport";

type LiveState = Extract<ResponderState, { state: "live" }>;
export type LandingBusy = "quick" | "chat" | "under_18" | null;

const AGE_REQUIRED = "Please confirm you're 18 or older first.";

/**
 * Landing, consent and choice (spec: Responder: landing). A device that already confirmed 18+ on
 * this link comes back to the same page with the box ticked.
 */
export function Landing({
  link,
  consented,
  busy,
  error,
  onQuick,
  onChat,
  onUnder18,
  onClose,
}: {
  link: LiveState;
  consented: boolean;
  busy: LandingBusy;
  error: string | null;
  onQuick: () => void;
  onChat: () => void;
  onUnder18: () => void;
  onClose: (reason: CloseReason) => Promise<string | null>;
}) {
  const [ageConfirmed, setAgeConfirmed] = useState(consented);
  const [ageMissing, setAgeMissing] = useState(false);
  const [askingUnder18, setAskingUnder18] = useState(false);
  const ageBox = useRef<HTMLInputElement>(null);
  const deadline = useLocalDay(link.expiresAt);
  const adult = consented || ageConfirmed;

  function choose(start: () => void) {
    if (!adult) {
      setAgeMissing(true);
      ageBox.current?.focus();
      return;
    }
    start();
  }

  return (
    <Frame>
      <ScreenHeading>{landingHeadline(link.firstName, link.dateLabel, link.context)}</ScreenHeading>
      <ul className="mt-5 space-y-3">
        {consentBullets(link.firstName).map((bullet) => (
          <li key={bullet} className="flex gap-3">
            <span aria-hidden className="mt-2 size-1.5 shrink-0 rounded-full bg-accent" />
            <span>{bullet}</span>
          </li>
        ))}
      </ul>
      <p className="mt-4 text-sm text-muted">{DATA_NOTE}</p>
      <p className="mt-2 text-sm text-muted">This link works until {deadline}.</p>

      <label className="mt-6 flex min-h-12 cursor-pointer items-center gap-3 rounded-xl border border-line bg-surface px-3 py-2 has-[:disabled]:cursor-default">
        <input
          ref={ageBox}
          type="checkbox"
          checked={adult}
          disabled={consented}
          onChange={(event) => {
            setAgeConfirmed(event.target.checked);
            if (event.target.checked) setAgeMissing(false);
          }}
          aria-describedby={ageMissing ? "age-required" : undefined}
          className="size-5 shrink-0 accent-accent"
        />
        <span className="font-medium">{AGE_CONFIRMATION}</span>
      </label>
      {ageMissing ? (
        <p id="age-required" className="mt-2 text-sm text-negative" role="alert">
          {AGE_REQUIRED}
        </p>
      ) : null}

      <div className="mt-4 grid gap-3">
        <ChoiceCard {...CHOICE_QUICK} loading={busy === "quick"} disabled={busy !== null} onClick={() => choose(onQuick)} />
        <ChoiceCard {...CHOICE_CHAT} loading={busy === "chat"} disabled={busy !== null} onClick={() => choose(onChat)} />
      </div>
      {error ? (
        <Notice tone="error" className="mt-4">
          {error}
        </Notice>
      ) : null}

      {askingUnder18 ? (
        <Card className="mt-4">
          <p>This is for adults only. Are you under 18?</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button loading={busy === "under_18"} disabled={busy !== null} onClick={onUnder18}>
              Yes, I&apos;m under 18
            </Button>
            <Button variant="secondary" onClick={() => setAskingUnder18(false)}>
              Cancel
            </Button>
          </div>
        </Card>
      ) : (
        <button
          type="button"
          onClick={() => setAskingUnder18(true)}
          className="mt-3 min-h-11 rounded-lg text-sm text-muted underline underline-offset-4"
        >
          I&apos;m under 18
        </button>
      )}

      <LinkActions firstName={link.firstName} onClose={onClose} />
    </Frame>
  );
}

function ChoiceCard({
  title,
  subtitle,
  loading,
  disabled,
  onClick,
}: {
  title: string;
  subtitle: string;
  loading: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-busy={loading || undefined}
      className="flex min-h-16 w-full items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-4 py-3 text-left transition-colors hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-60"
    >
      <span>
        <span className="block font-semibold text-accent">{title}</span>
        <span className="block text-sm text-muted">{subtitle}</span>
      </span>
      {loading ? (
        <Spinner />
      ) : (
        <svg aria-hidden viewBox="0 0 20 20" className="size-5 shrink-0 text-muted" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M7 4l6 6-6 6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
    </button>
  );
}

/**
 * The safety link, "This wasn't me" and "Don't contact me about this", each close with its
 * confirmation. Shown on the landing and the thank-you screens; both closes work before or after
 * the 18+ step.
 */
export function LinkActions({ firstName, onClose }: { firstName: string; onClose: (reason: CloseReason) => Promise<string | null> }) {
  const [confirming, setConfirming] = useState<CloseReason | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm(reason: CloseReason) {
    setSending(true);
    setError(null);
    const failure = await onClose(reason);
    setSending(false);
    if (failure) setError(failure);
  }

  return (
    <section aria-label="More options" className="mt-10 border-t border-line pt-6">
      <SafetyEntry />
      <div className="mt-5 flex flex-col items-start gap-1">
        {confirming === null ? (
          <>
            <Button variant="ghost" className="-ml-4 underline underline-offset-4" onClick={() => setConfirming("wrong_person")}>
              {CLOSE_WRONG_PERSON}
            </Button>
            <Button variant="ghost" className="-ml-4 underline underline-offset-4" onClick={() => setConfirming("stop")}>
              {CLOSE_STOP}
            </Button>
          </>
        ) : (
          <Card className="w-full">
            <p>{confirming === "stop" ? stopConfirmation(firstName) : wrongPersonConfirmation(firstName)}</p>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button loading={sending} onClick={() => confirm(confirming)}>
                {confirming === "stop" ? CLOSE_STOP : CLOSE_WRONG_PERSON}
              </Button>
              <Button
                variant="secondary"
                disabled={sending}
                onClick={() => {
                  setConfirming(null);
                  setError(null);
                }}
              >
                Cancel
              </Button>
            </div>
            {error ? (
              <Notice tone="error" className="mt-3">
                {error}
              </Notice>
            ) : null}
          </Card>
        )}
      </div>
    </section>
  );
}
