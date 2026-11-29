"use client";

import { buttonClasses, Button, Field, Notice, TextInput } from "@/components/ui";
import type { TestSignIn } from "@/lib/contracts";

/**
 * The test environment's sign-in without email (APP_ENV=staging): the sign-in pages show the
 * passcode field only there, and with the right passcode the answer carries the link itself, shown
 * here as a button. A wrong passcode gets the normal answer, so the page then shows its usual
 * "check your email" screen.
 */

/**
 * The field has no name, so a form submitted before the page's script runs (the forms post to their
 * own page then) never sends the passcode: only the script reads it, and posts it as JSON.
 */
export function TestPasscodeField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <Field
      label="Test passcode"
      hint="Test environment only. With the right passcode the sign-in link opens here instead of by email; otherwise you get the usual screen, and the email lands in the test panel's outbox."
    >
      {({ id, describedBy }) => (
        <TextInput
          id={id}
          type="password"
          autoComplete="off"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          aria-describedby={describedBy}
        />
      )}
    </Field>
  );
}

const NO_LINK: Record<"not_staff" | "email_limit", string> = {
  not_staff: "No active staff member has this address. Addresses in STAFF_EMAILS become staff on the next deploy.",
  email_limit: "This address has asked for too many sign-in links in the last hour. Try again later.",
};

/** The link from a passcode sign-in, or why there is none. With `next`, the link goes on there once it has signed in. */
export function TestSignInResult({
  result,
  minutesValid,
  onDone,
  next,
}: {
  result: TestSignIn;
  minutesValid: number;
  onDone: () => void;
  next?: string;
}) {
  const url = result.url !== null ? ownPageUrl(result.url, next) : null;
  return (
    <div className="flex flex-col gap-4">
      {url ? (
        <>
          <Notice tone="success" title="Your sign-in link is ready">
            It works once and expires in {minutesValid} minutes.
          </Notice>
          <a href={url} className={buttonClasses({ size: "lg", full: true })}>
            Open sign-in link
          </a>
        </>
      ) : (
        <Notice tone="warning" title="No sign-in link">
          {result.url === null ? NO_LINK[result.reason] : "The link didn't come back as expected. Try again."}
        </Notice>
      )}
      <Button variant="secondary" full onClick={onDone}>
        Use a different email
      </Button>
    </div>
  );
}

/** Only a link to this app is ever offered, whatever the answer says. `next` goes in its query; the token stays in the fragment. */
function ownPageUrl(raw: string, next: string | undefined): string | null {
  try {
    const url = new URL(raw, window.location.href);
    if (next) url.searchParams.set("next", next);
    return url.origin === window.location.origin ? url.href : null;
  } catch {
    return null;
  }
}
