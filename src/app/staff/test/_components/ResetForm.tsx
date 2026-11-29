"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button, Field, Notice, TextInput } from "@/components/ui";
import type { TestResetResponse } from "@/lib/contracts";
import { consoleApi } from "../../_components/console-api";
import { errorMessage } from "../../_components/format";

/** Starts the test environment over. The passcode is asked for again, as the confirmation. */
export function ResetForm() {
  const router = useRouter();
  const [passcode, setPasscode] = useState("");
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function reset(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (passcode === "") {
      setError("Enter the test passcode to confirm.");
      return;
    }
    setPending(true);
    setError(null);
    setDone(false);
    try {
      await consoleApi<TestResetResponse>("/api/staff/test/reset", { body: { passcode } });
      setPasscode("");
      setDone(true);
      router.refresh();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setPending(false);
    }
  }

  return (
    <form method="post" onSubmit={reset} noValidate className="flex flex-col gap-3">
      <Field label="Test passcode" error={error}>
        {({ id, describedBy, invalid }) => (
          <TextInput
            id={id}
            type="password"
            autoComplete="off"
            value={passcode}
            onChange={(event) => setPasscode(event.target.value)}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
          />
        )}
      </Field>
      <Button type="submit" variant="danger" loading={pending} className="self-start">
        Delete all test data
      </Button>
      {done ? <Notice tone="success">Everything is deleted and the clock is back on real time. You&apos;re still signed in here.</Notice> : null}
    </form>
  );
}
