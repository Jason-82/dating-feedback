"use client";

import type { ReactNode } from "react";
import { Button, Notice, buttonClasses } from "@/components/ui";
import {
  CLOSED_PAGE_TEXT,
  EXPIRED_PAGE_TEXT,
  INTERVIEW_SAFETY_MESSAGE,
  INTERVIEW_SELF_HARM_MESSAGE,
  QUICK_THANKS_INTERVIEW_OFFER,
  REPORT_SAFETY,
  THANK_YOU,
  UNDER_18_MESSAGE,
} from "@/lib/copy";
import { Frame, SafetyEntry, SafetyHeaderLink, ScreenHeading, useFlow } from "./flow";
import { AppName } from "./Shell";
import { LinkActions } from "./Landing";
import { SafetyForm } from "./SafetyForm";
import type { CloseReason, ResponderTransport } from "./transport";

/** After the quick option: thanks, and the offer to go on to the chat (spec: Responder: quick option, step 4). */
export function QuickThanks({
  firstName,
  starting,
  error,
  onStartChat,
  onNoThanks,
  onClose,
}: {
  firstName: string;
  starting: boolean;
  error: string | null;
  onStartChat: () => void;
  onNoThanks: () => void;
  onClose: (reason: CloseReason) => Promise<string | null>;
}) {
  return (
    <Frame>
      <ScreenHeading>{THANK_YOU}</ScreenHeading>
      <p className="mt-3">{QUICK_THANKS_INTERVIEW_OFFER}</p>
      <div className="mt-6 grid gap-3">
        <Button size="lg" full loading={starting} onClick={onStartChat}>
          Start chat
        </Button>
        <Button variant="secondary" size="lg" full disabled={starting} onClick={onNoThanks}>
          No thanks
        </Button>
      </div>
      {error ? (
        <Notice tone="error" className="mt-4">
          {error}
        </Notice>
      ) : null}
      <LinkActions firstName={firstName} onClose={onClose} />
    </Frame>
  );
}

/** The final thank-you: nothing else to do. */
export function Done({ firstName, onClose }: { firstName: string; onClose: (reason: CloseReason) => Promise<string | null> }) {
  return (
    <Frame>
      <ScreenHeading>{THANK_YOU}</ScreenHeading>
      <p className="mt-3 text-muted">You can close this page.</p>
      <LinkActions firstName={firstName} onClose={onClose} />
    </Frame>
  );
}

/** Spec: Edge cases > Under 18. The message and the safety link, nothing else. */
export function Under18() {
  return (
    <MessageScreen>
      <Linkified text={UNDER_18_MESSAGE} />
    </MessageScreen>
  );
}

/** Spec: Edge cases > Expired link, and the closed page (stopped, wrong person, deleted, suspended). */
export function Inactive({ kind }: { kind: "expired" | "closed" }) {
  return <MessageScreen>{kind === "expired" ? EXPIRED_PAGE_TEXT : CLOSED_PAGE_TEXT}</MessageScreen>;
}

/**
 * Too many calls on the link from this device's network in the last minute. "Try again" is a plain
 * link, so it works without JavaScript; the safety form has its own budget, so it works here too.
 */
export function Busy({ message, retryHref }: { message: string; retryHref: string }) {
  return (
    <Frame>
      <ScreenHeading size="step">{message}</ScreenHeading>
      <a
        href={retryHref}
        className="mt-6 inline-flex min-h-11 items-center rounded-xl border border-line bg-surface px-4 text-sm font-medium hover:bg-surface-2"
      >
        Try again
      </a>
      <SafetyEntry className="mt-10 border-t border-line pt-6" />
    </Frame>
  );
}

/**
 * Loading the link failed unexpectedly (/r/{token}/error.tsx). It says nothing about the link, and the
 * safety form stays one tap away, since its own route may still work.
 */
export function LoadError({ onRetry }: { onRetry: () => void }) {
  return (
    <Frame>
      <ScreenHeading size="step">Something went wrong.</ScreenHeading>
      <p className="mt-2 text-muted">Please try again in a moment.</p>
      <Button className="mt-6" onClick={onRetry}>
        Try again
      </Button>
      <SafetyEntry className="mt-10 border-t border-line pt-6" />
    </Frame>
  );
}

function MessageScreen({ children }: { children: ReactNode }) {
  return (
    <Frame>
      <ScreenHeading size="message">{children}</ScreenHeading>
      <SafetyEntry className="mt-10 border-t border-line pt-6" />
    </Frame>
  );
}

/** A self-harm statement ends the chat: the 988 line, up front and one tap away. */
export function SelfHarm() {
  const { appName } = useFlow();
  return (
    <Frame
      header={
        <>
          <AppName name={appName} />
          <SafetyHeaderLink />
        </>
      }
    >
      <ScreenHeading>Call or text 988</ScreenHeading>
      <p className="mt-1 text-muted">Suicide &amp; Crisis Lifeline</p>
      <div className="mt-6 grid grid-cols-2 gap-3">
        <a href="tel:988" className={buttonClasses({ size: "lg", full: true })}>
          Call 988
        </a>
        <a href="sms:988" className={buttonClasses({ variant: "secondary", size: "lg", full: true })}>
          Text 988
        </a>
      </div>
      <p className="mt-6">{INTERVIEW_SELF_HARM_MESSAGE}</p>
    </Frame>
  );
}

/** A safety disclosure ends the chat: the fixed message, then the safety form right here. */
export function SafetyEnd({ transport, onFailure }: { transport: ResponderTransport; onFailure: (error: unknown) => string | null }) {
  return (
    <Frame>
      <ScreenHeading>{REPORT_SAFETY}</ScreenHeading>
      <Notice className="mt-4">{INTERVIEW_SAFETY_MESSAGE}</Notice>
      <div className="mt-6">
        <SafetyForm transport={transport} onFailure={onFailure} />
      </div>
    </Frame>
  );
}

const PHONE_NUMBER = /(\b1-\d{3}-\d{3}-\d{4}\b)/;

/** Plain text with any US phone number in it made tappable (the under-18 message names Childhelp's line). */
function Linkified({ text }: { text: string }) {
  return (
    <>
      {text.split(PHONE_NUMBER).map((part, index) =>
        PHONE_NUMBER.test(part) ? (
          <a key={index} href={`tel:${part.replace(/-/g, "")}`} className="text-accent underline underline-offset-4">
            {part}
          </a>
        ) : (
          part
        ),
      )}
    </>
  );
}
