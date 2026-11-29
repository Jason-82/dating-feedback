"use client";

import { useState, type FormEvent } from "react";
import { Button, Field, Notice, TextInput } from "@/components/ui";
import { api, ApiError } from "@/lib/api-client";
import type { MagicLinkResponse, TestSignIn } from "@/lib/contracts";
import { TestPasscodeField, TestSignInResult } from "../../_components/TestSignIn";

/**
 * Email sign-in: sends a magic link and shows "check your email". The server answers the same
 * whether or not an account exists, so this always shows the same confirmation too. In the test
 * environment (`testPasscode`) it also asks for the passcode, whose answer carries the link itself.
 * `next` (a requester page, already checked by the login page) rides along, so the link lands there.
 */
export function EmailSignInForm({ minutesValid, testPasscode = false, next }: { minutesValid: number; testPasscode?: boolean; next?: string }) {
  const [email, setEmail] = useState("");
  const [passcode, setPasscode] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [sentAgain, setSentAgain] = useState(false);
  const [testSignIn, setTestSignIn] = useState<TestSignIn | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(address: string, again: boolean) {
    setPending(true);
    setError(null);
    try {
      const body = magicLinkRequestBody({ email: address, passcode: testPasscode ? passcode : "", next });
      const answer = await api<MagicLinkResponse>("/api/auth/magic-link", { body });
      setTestSignIn(answer.testSignIn ?? null);
      setSentTo(address);
      setSentAgain(again);
    } catch (err) {
      setError(messageFor(err));
    } finally {
      setPending(false);
    }
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const address = email.trim();
    if (!address.includes("@")) {
      setError(address ? INVALID_EMAIL : "Enter your email address.");
      return;
    }
    void send(address, false);
  }

  function changeEmail() {
    setSentTo(null);
    setSentAgain(false);
    setTestSignIn(null);
    setError(null);
  }

  if (sentTo !== null && testSignIn !== null) {
    return <TestSignInResult result={testSignIn} minutesValid={minutesValid} onDone={changeEmail} next={next} />;
  }

  if (sentTo !== null) {
    return (
      <div className="flex flex-col gap-4">
        <div>
          <h2 ref={focusOnMount} tabIndex={-1} className="text-lg font-semibold outline-none">
            Check your email
          </h2>
          <p className="mt-2">
            We sent a sign-in link to <span className="font-medium break-all">{sentTo}</span>. It works once, for {minutesValid}{" "}
            minutes.
          </p>
          <p className="mt-2 text-sm text-muted">
            You can open it on this device or another one. If it hasn&apos;t arrived in a couple of minutes, check your spam
            folder.
          </p>
        </div>
        <p aria-live="polite" className="text-sm text-positive">
          {sentAgain ? "We sent another link." : ""}
        </p>
        {error ? <Notice tone="error">{error}</Notice> : null}
        <div className="flex flex-col gap-2">
          <Button variant="secondary" full loading={pending} onClick={() => void send(sentTo, true)}>
            Send another link
          </Button>
          <Button variant="ghost" full disabled={pending} onClick={changeEmail}>
            Use a different email
          </Button>
        </div>
      </div>
    );
  }

  // method="post": submitted before the script runs, the form posts to this page, never putting the
  // address in a URL (history, the host's request logs). The passcode field sends nothing that way.
  return (
    <form method="post" onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
      <Field label="Email" error={error}>
        {({ id, describedBy, invalid }) => (
          <TextInput
            id={id}
            name="email"
            type="email"
            inputMode="email"
            autoComplete="email"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            required
            maxLength={254}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
          />
        )}
      </Field>
      {testPasscode ? <TestPasscodeField value={passcode} onChange={setPasscode} /> : null}
      <Button type="submit" size="lg" full loading={pending}>
        Email me a sign-in link
      </Button>
    </form>
  );
}

const INVALID_EMAIL = "Enter a valid email address, like name@example.com.";

/**
 * The sign-in request: the passcode only when one was typed, `next` only when there is a page to come
 * back to. The server checks `next` again and ignores anything else, answering the same either way.
 */
export function magicLinkRequestBody(input: { email: string; passcode: string; next?: string }): { email: string; passcode?: string; next?: string } {
  return {
    email: input.email,
    ...(input.passcode !== "" ? { passcode: input.passcode } : {}),
    ...(input.next ? { next: input.next } : {}),
  };
}

/** Moves focus to the confirmation when it replaces the form, so it is announced and nobody is left on a vanished field. */
function focusOnMount(node: HTMLElement | null) {
  node?.focus();
}

function messageFor(error: unknown): string {
  if (error instanceof ApiError) return error.code === "bad_request" ? INVALID_EMAIL : error.message;
  return "Something went wrong. Please try again.";
}
