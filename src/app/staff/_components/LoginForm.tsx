"use client";

import { useState, type FormEvent } from "react";
import { Button, Field, Notice, TextInput } from "@/components/ui";
import { api, ApiError } from "@/lib/api-client";
import { errorMessage } from "./format";

/**
 * Asks for a sign-in link. The "check your email" state reads the same whether or not the address
 * is a staff address: the server answers the same either way, and so does this screen.
 */
export function LoginForm({ minutesValid }: { minutesValid: number }) {
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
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
      await api("/api/auth/staff/magic-link", { body: { email: address } });
      setSentTo(address);
    } catch (caught) {
      setError(caught instanceof ApiError && caught.code === "bad_request" ? "Enter a valid email address." : errorMessage(caught));
    } finally {
      setPending(false);
    }
  }

  if (sentTo) {
    return (
      <div className="flex flex-col gap-4">
        <Notice tone="success" title="Check your email">
          If {sentTo} is a staff address, a sign-in link is on its way. It works once and expires in {minutesValid} minutes.
        </Notice>
        <Button variant="secondary" onClick={() => setSentTo(null)}>
          Use a different email
        </Button>
      </div>
    );
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4">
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
      <Button type="submit" size="lg" full loading={pending}>
        Email me a sign-in link
      </Button>
    </form>
  );
}
