"use client";

import { useRouter } from "next/navigation";
import { useState, useSyncExternalStore, type FormEvent } from "react";
import { Button, Card, Field, Notice, Select, TextInput } from "@/components/ui";
import { api, ApiError } from "@/lib/api-client";
import type { MeResponse } from "@/lib/contracts";
import { NO_REPLY_WAIT_DAYS, PRONOUNS, type Pronoun } from "@/lib/domain";

const PRONOUN_LABELS: Record<Pronoun, string> = { he: "He", she: "She", they: "They" };

const noSubscription = () => () => {};

/** This device's IANA time zone; null during the server render and hydration. */
function useDeviceTimeZone(): string | null {
  return useSyncExternalStore(
    noSubscription,
    () => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
      } catch {
        return null;
      }
    },
    () => null,
  );
}

function zoneLabel(zone: string): string {
  return zone.replaceAll("_", " ");
}

/**
 * First name and pronoun (the only things about the requester a responder sees) and the time zone
 * their days are counted in. The time zone defaults to this device's when none was ever set.
 */
export function ProfileForm({
  email,
  firstName,
  pronoun,
  timeZone,
  zones,
  firstNameMax,
}: {
  email: string;
  firstName: string;
  pronoun: Pronoun | null;
  timeZone: string;
  zones: string[];
  firstNameMax: number;
}) {
  const router = useRouter();
  const deviceZone = useDeviceTimeZone();
  const [nameInput, setNameInput] = useState(firstName);
  const [pronounInput, setPronounInput] = useState<Pronoun | "">(pronoun ?? "");
  const [chosenZone, setChosenZone] = useState<string | null>(null);
  const [errors, setErrors] = useState<{ firstName?: string; pronoun?: string }>({});
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [pending, setPending] = useState(false);

  // "UTC" is the stored default before a browser zone was ever saved: suggest this device's instead.
  const neverSet = timeZone === "UTC" && deviceZone !== null && deviceZone !== "UTC";
  const zone = chosenZone ?? (neverSet && deviceZone ? deviceZone : timeZone);
  const options = [...new Set([...zones, timeZone, ...(deviceZone ? [deviceZone] : [])])].sort();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const found: { firstName?: string; pronoun?: string } = {};
    const length = [...nameInput.trim()].length;
    if (length < 1 || length > firstNameMax) found.firstName = `Use 1 to ${firstNameMax} characters.`;
    if (pronounInput === "") found.pronoun = "Choose a pronoun.";
    setErrors(found);
    setError(null);
    setSaved(false);
    if (Object.keys(found).length > 0 || pronounInput === "") return;

    setPending(true);
    try {
      await api<MeResponse>("/api/account", {
        method: "PATCH",
        body: { firstName: nameInput.trim(), pronoun: pronounInput, timeZone: zone },
      });
      setChosenZone(zone);
      setSaved(true);
      router.refresh();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Something went wrong. Please try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Card>
      <form method="post" onSubmit={submit} noValidate className="flex flex-col gap-5">
        <div>
          <h2 className="text-lg font-semibold">Your details</h2>
          <p className="mt-1 text-sm text-muted [overflow-wrap:anywhere]">Signed in as {email}</p>
        </div>
        <Field label="First name" hint="The people you send a link to see this name." error={errors.firstName}>
          {({ id, describedBy, invalid }) => (
            <TextInput
              id={id}
              name="firstName"
              autoComplete="given-name"
              required
              value={nameInput}
              onChange={(event) => setNameInput(event.target.value)}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
            />
          )}
        </Field>
        <Field label="Pronoun" hint="The pronoun they see for you." error={errors.pronoun}>
          {({ id, describedBy, invalid }) => (
            <Select
              id={id}
              name="pronoun"
              required
              value={pronounInput}
              onChange={(event) => setPronounInput(event.target.value as Pronoun | "")}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
            >
              {pronounInput === "" ? (
                <option value="" disabled>
                  Choose one
                </option>
              ) : null}
              {PRONOUNS.map((value) => (
                <option key={value} value={value}>
                  {PRONOUN_LABELS[value]}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field
          label="Time zone"
          hint={
            <>
              Your days, like the {NO_REPLY_WAIT_DAYS}-day wait before a link, are counted in this time zone.
              {neverSet && chosenZone === null ? " This is the one your device uses." : null}
            </>
          }
        >
          {({ id, describedBy }) => (
            <div className="flex flex-col gap-2">
              <Select id={id} name="timeZone" value={zone} onChange={(event) => setChosenZone(event.target.value)} aria-describedby={describedBy}>
                {options.map((value) => (
                  <option key={value} value={value}>
                    {zoneLabel(value)}
                  </option>
                ))}
              </Select>
              {deviceZone && deviceZone !== zone ? (
                <Button variant="ghost" className="self-start" onClick={() => setChosenZone(deviceZone)}>
                  Use this device&apos;s time zone ({zoneLabel(deviceZone)})
                </Button>
              ) : null}
            </div>
          )}
        </Field>
        <div className="flex flex-col items-start">
          <div aria-live="polite" className="self-stretch">
            {error ? (
              <Notice tone="error" className="mb-3">
                {error}
              </Notice>
            ) : null}
            {saved ? (
              <Notice tone="success" className="mb-3">
                Saved.
              </Notice>
            ) : null}
          </div>
          <Button type="submit" loading={pending}>
            Save
          </Button>
        </div>
      </form>
    </Card>
  );
}
