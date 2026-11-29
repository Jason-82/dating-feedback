"use client";

import { useState, type FormEvent } from "react";
import { Button, Field, LinkButton, Notice, Select, TextInput } from "@/components/ui";
import { api, ApiError } from "@/lib/api-client";
import type { MeResponse } from "@/lib/contracts";
import { AGE_CONFIRMATION, EXPLAINER_POINTS } from "@/lib/copy";
import { PRONOUNS, type Pronoun } from "@/lib/domain";

type FormErrors = Partial<Record<"age" | "firstName" | "pronoun" | "form", string>> & { signedOut?: boolean };

const PRONOUN_LABELS: Record<Pronoun, string> = { he: "He", she: "She", they: "They" };
/** Matches the API contract's first-name limit. */
const FIRST_NAME_MAX = 40;

const AGE_REQUIRED = "Please confirm you're 18 or older.";
const NAME_REQUIRED = "Enter your first name (up to 40 characters).";
const PRONOUN_REQUIRED = "Choose he, she or they.";

/**
 * Onboarding: the 18+ confirmation, the first name and pronoun responders see, and the browser's
 * time zone (sent automatically), then the one-screen explainer.
 */
export function OnboardingFlow({ initialFirstName, initialPronoun }: { initialFirstName: string; initialPronoun: Pronoun | null }) {
  const [step, setStep] = useState<"details" | "explainer">("details");
  const [ageConfirmed, setAgeConfirmed] = useState(false);
  const [firstName, setFirstName] = useState(initialFirstName);
  const [pronoun, setPronoun] = useState<Pronoun | "">(initialPronoun ?? "");
  const [errors, setErrors] = useState<FormErrors>({});
  const [pending, setPending] = useState(false);
  const [savedName, setSavedName] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const problems = validate(ageConfirmed, firstName, pronoun);
    setErrors(problems);
    if (Object.keys(problems).length > 0 || pronoun === "") return;

    setPending(true);
    try {
      const { user } = await api<MeResponse>("/api/account/onboarding", {
        body: { ageConfirmed: true, firstName: firstName.trim(), pronoun, timeZone: browserTimeZone() },
      });
      setSavedName(user.firstName);
      setStep("explainer");
    } catch (error) {
      setErrors(errorsFromServer(error));
    } finally {
      setPending(false);
    }
  }

  if (step === "explainer") {
    return (
      <div className="flex flex-col gap-6">
        <div>
          <p className="text-sm text-muted">Step 2 of 2</p>
          <h1 ref={focusOnMount} tabIndex={-1} className="mt-1 text-2xl font-semibold tracking-tight outline-none">
            How it works
          </h1>
          <p className="mt-1 text-muted">{savedName ? `You're all set, ${savedName}.` : "You're all set."} Here&apos;s what to expect.</p>
        </div>
        <ol className="flex flex-col gap-4">
          {EXPLAINER_POINTS.map((point, index) => (
            <li key={point} className="flex gap-3">
              <span
                aria-hidden
                className="flex size-7 shrink-0 items-center justify-center rounded-full bg-accent-soft text-sm font-semibold"
              >
                {index + 1}
              </span>
              <span>{point}</span>
            </li>
          ))}
        </ol>
        <LinkButton href="/dashboard" size="lg" full>
          Go to my dashboard
        </LinkButton>
      </div>
    );
  }

  return (
    <form method="post" onSubmit={onSubmit} noValidate className="flex flex-col gap-6">
      <div>
        <p className="text-sm text-muted">Step 1 of 2</p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight">Set up your account</h1>
        <p className="mt-1 text-muted">Two details for the people you ask for feedback.</p>
      </div>

      <div className="flex flex-col gap-1.5">
        <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border border-line bg-surface p-3">
          <input
            type="checkbox"
            name="ageConfirmed"
            checked={ageConfirmed}
            onChange={(event) => setAgeConfirmed(event.target.checked)}
            aria-invalid={errors.age ? true : undefined}
            aria-describedby={errors.age ? "age-error" : undefined}
            className="mt-0.5 size-5 shrink-0 accent-accent"
          />
          <span>
            <span className="font-medium">{AGE_CONFIRMATION}</span>
            <span className="block text-sm text-muted">This app is for adults only, on both sides.</span>
          </span>
        </label>
        {errors.age ? (
          <p id="age-error" role="alert" className="text-sm text-negative">
            {errors.age}
          </p>
        ) : null}
      </div>

      <Field label="First name" hint="The people you ask for feedback see this name." error={errors.firstName}>
        {({ id, describedBy, invalid }) => (
          <TextInput
            id={id}
            name="firstName"
            autoComplete="given-name"
            autoCapitalize="words"
            maxLength={FIRST_NAME_MAX}
            required
            value={firstName}
            onChange={(event) => setFirstName(event.target.value)}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
          />
        )}
      </Field>

      <Field label="Pronoun" hint="Used when the feedback pages mention you." error={errors.pronoun}>
        {({ id, describedBy, invalid }) => (
          <Select
            id={id}
            name="pronoun"
            required
            value={pronoun}
            onChange={(event) => setPronoun(PRONOUNS.find((p) => p === event.target.value) ?? "")}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
          >
            <option value="" disabled>
              Choose one
            </option>
            {PRONOUNS.map((value) => (
              <option key={value} value={value}>
                {PRONOUN_LABELS[value]}
              </option>
            ))}
          </Select>
        )}
      </Field>

      {errors.form ? (
        <Notice tone="error">
          {errors.form}
          {errors.signedOut ? (
            <>
              {" "}
              <a href="/login" className="font-medium underline">
                Sign in
              </a>
            </>
          ) : null}
        </Notice>
      ) : null}

      <Button type="submit" size="lg" full loading={pending}>
        Continue
      </Button>
    </form>
  );
}

function validate(ageConfirmed: boolean, firstName: string, pronoun: Pronoun | ""): FormErrors {
  const errors: FormErrors = {};
  if (!ageConfirmed) errors.age = AGE_REQUIRED;
  const name = firstName.trim();
  if (name.length === 0 || name.length > FIRST_NAME_MAX) errors.firstName = NAME_REQUIRED;
  if (pronoun === "") errors.pronoun = PRONOUN_REQUIRED;
  return errors;
}

/** The server's messages are written for people; contract failures ("Invalid request: ...") get field copy instead. */
function errorsFromServer(error: unknown): FormErrors {
  if (!(error instanceof ApiError)) return { form: "Something went wrong. Please try again." };
  if (error.status === 401) return { form: "You've been signed out. Sign in again to finish setting up.", signedOut: true };
  if (error.code !== "bad_request") return { form: error.message };
  const contractFailure = error.message.startsWith("Invalid request");
  if (/first ?name/i.test(error.message)) return { firstName: contractFailure ? NAME_REQUIRED : error.message };
  if (/pronoun|he, she or they/i.test(error.message)) return { pronoun: PRONOUN_REQUIRED };
  if (/18|ageConfirmed/.test(error.message)) return { age: AGE_REQUIRED };
  return { form: contractFailure ? "Please check your answers and try again." : error.message };
}

/** The browser's IANA time zone, so the requester's days (the 7-day wait, the stats window) are counted in it. */
function browserTimeZone(): string | undefined {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof zone === "string" && /^[A-Za-z0-9_+\-/]{1,64}$/.test(zone) ? zone : undefined;
  } catch {
    return undefined;
  }
}

/** Moves focus to the explainer's heading when it replaces the form, so it is announced. */
function focusOnMount(node: HTMLElement | null) {
  node?.focus();
}
