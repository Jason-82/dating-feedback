"use client";

import { useState, type FormEvent } from "react";
import { Button, Field, Notice, TextInput } from "@/components/ui";
import { api, ApiError } from "@/lib/api-client";
import type { MagicLinkResponse, TestSignIn } from "@/lib/contracts";
import { TestPasscodeField, TestSignInResult } from "../../_components/TestSignIn";
import { errorMessage } from "./format";

/**
 * Asks for a sign-in link. The "check your email" state reads the same whether or not the address
 * is a staff address: the server answers the same either way, and so does this screen. In the test
 * environment (`testPasscode`) it also asks for the passcode, whose answer carries the link itself;
 * that link then goes on to `next` (a console page) once it has signed in.
 */
export function LoginForm({ minutesValid, testPasscode = false, next }: { minutesValid: number; testPasscode?: boolean; next?: string }) {
  const [email, setEmail] = useState("");
  const [passcode, setPasscode] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [testSignIn, setTestSignIn] = useState<TestSignIn | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const address = email.trim();
    if (!address) {
      setError("Enter your staff email address.");
      return;
    }
    setPending(true);
    setError(null);
    try {
      const body = testPasscode && passcode !== "" ? { email: address, passcode } : { email: address };
      const answer = await api<MagicLinkResponse>("/api/auth/staff/magic-link", { body });
      setTestSignIn(answer.testSignIn ?? null);
      setSentTo(address);
    } catch (caught) {
      setError(caught instanceof ApiError && caught.code === "bad_request" ? "Enter a valid email address." : errorMessage(caught));
    } finally {
      setPending(false);
    }
  }

  function startOver() {
    setSentTo(null);
    setTestSignIn(null);
  }

  if (sentTo && testSignIn) {
    return <TestSignInResult result={testSignIn} minutesValid={minutesValid} onDone={startOver} next={next} />;
  }

  if (sentTo) {
    return (
      <div className="flex flex-col gap-4">
        <Notice tone="success" title="Check your email">
          If {sentTo} is a staff address, a sign-in link is on its way. It works once and expires in {minutesValid} minutes.
        </Notice>
        <Button variant="secondary" onClick={startOver}>
          Use a different email
        </Button>
      </div>
    );
  }

  // method="post": submitted before the script runs, the form posts to this page, never putting the
  // address in a URL (history, the host's request logs). The passcode field sends nothing that way.
  return (
    <form method="post" onSubmit={submit} noValidate className="flex flex-col gap-4">
      <Field label="Staff email" error={error}>
        {({ id, describedBy, invalid }) => (
          <TextInput
            id={id}
            name="email"
            type="email"
            autoComplete="email"
            inputMode="email"
            required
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
