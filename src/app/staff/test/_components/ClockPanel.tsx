"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button, Field, Notice, TextInput } from "@/components/ui";
import type { TestClockJumpBody, TestClockJumpResponse, TestClockState } from "@/lib/contracts";
import { consoleApi } from "../../_components/console-api";
import { errorMessage, formatDateTime } from "../../_components/format";
import { describeOffset, describeRun, fromUtcInputValue, utcInputValue } from "./describe";

type JumpKind = TestClockJumpBody["jump"];

/**
 * The test time and the jump buttons. Time only moves forward; after each jump the server runs what
 * came due, and the page reloads to show what changed (the outbox, for one). Staff sessions follow
 * the test clock too, so a jump of more than 12 hours signs this console out.
 */
export function ClockPanel({ clock }: { clock: TestClockState }) {
  const router = useRouter();
  const [pending, setPending] = useState<JumpKind | null>(null);
  const [result, setResult] = useState<TestClockJumpResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState("");

  async function jump(body: TestClockJumpBody) {
    setPending(body.jump);
    setError(null);
    setResult(null);
    try {
      const answer = await consoleApi<TestClockJumpResponse>("/api/staff/test/clock", { body });
      setResult(answer);
      if (!answer.signedOut) router.refresh();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setPending(null);
    }
  }

  function jumpTo(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const at = fromUtcInputValue(target);
    if (!at) {
      setError("Pick a date and time.");
      return;
    }
    void jump({ jump: "to", at });
  }

  return (
    <div className="flex flex-col gap-4">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        <dt className="text-muted">Test time</dt>
        <dd className="font-medium">{formatDateTime(clock.now)}</dd>
        <dt className="text-muted">Offset</dt>
        <dd>{describeOffset(clock.offsetMs)}</dd>
        <dt className="text-muted">Next release</dt>
        <dd>{formatDateTime(clock.nextReleaseAt)}</dd>
      </dl>

      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" loading={pending === "one_day"} disabled={pending !== null} onClick={() => void jump({ jump: "one_day" })}>
          +1 day
        </Button>
        <Button variant="secondary" loading={pending === "seven_days"} disabled={pending !== null} onClick={() => void jump({ jump: "seven_days" })}>
          +7 days
        </Button>
        <Button variant="secondary" loading={pending === "next_release"} disabled={pending !== null} onClick={() => void jump({ jump: "next_release" })}>
          To the next report release
        </Button>
      </div>

      <form onSubmit={jumpTo} noValidate className="flex flex-wrap items-end gap-2">
        <div className="min-w-56 flex-1">
          <Field label="Jump to (UTC)">
            {({ id, describedBy }) => (
              <TextInput
                id={id}
                type="datetime-local"
                step={60}
                min={utcInputValue(clock.now)}
                value={target}
                onChange={(event) => setTarget(event.target.value)}
                aria-describedby={describedBy}
              />
            )}
          </Field>
        </div>
        <Button type="submit" variant="secondary" loading={pending === "to"} disabled={pending !== null}>
          Jump
        </Button>
      </form>

      <p aria-live="polite" className="sr-only">
        {pending ? "Moving the clock and running what came due…" : ""}
      </p>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {result ? (
        <Notice tone={result.signedOut ? "warning" : "success"} title={`Test time is now ${formatDateTime(result.clock.now)}`}>
          <p>{describeRun(result.ran)}</p>
          {result.signedOut ? (
            <p className="mt-1">
              The jump ended your console session (staff sessions last 12 hours of test time).{" "}
              <Link href="/staff/login" prefetch={false} className="underline">
                Sign in again
              </Link>
            </p>
          ) : null}
        </Notice>
      ) : null}
    </div>
  );
}
