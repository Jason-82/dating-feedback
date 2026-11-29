"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button, Field, Notice, Select, TextArea } from "@/components/ui";
import { ApiError } from "@/lib/api-client";
import { consoleApi } from "./console-api";
import type { ModerationAction, UserStatus } from "@/lib/domain";
import type { ModerationActionResult } from "@/server/moderation";
import { countOf, errorMessage, formatDateTime } from "./format";
import { ACTION_TEXT } from "./labels";

/** ModerationActionBody's reason limits, checked here too so the form can say what's wrong first. */
const REASON_MIN = 3;
const REASON_MAX = 500;

/** What each status allows (the server enforces the same rules and answers 409 otherwise). */
const ACTIONS_FOR: Record<UserStatus, ModerationAction[]> = {
  active: ["warn", "suspend", "ban"],
  suspended: ["warn", "unsuspend", "ban"],
  banned: [],
};

/** These take effect at once and close links, so they get a second tap. */
const NEEDS_CONFIRMATION: readonly ModerationAction[] = ["suspend", "ban"];

export function UserActionForm({ userId, status }: { userId: string; status: UserStatus }) {
  const router = useRouter();
  const available = ACTIONS_FOR[status];
  const [action, setAction] = useState<ModerationAction | "">("");
  const [reason, setReason] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<ModerationActionResult | null>(null);

  const chosen = action !== "" && available.includes(action) ? action : null;

  if (available.length === 0) {
    // Right after a ban the page refreshes into this state; the result stays on screen.
    return (
      <div className="flex flex-col gap-3">
        {done ? <Notice tone="success">{resultSummary(done)}</Notice> : null}
        <p className="text-muted">This account is banned. There are no further actions.</p>
      </div>
    );
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setDone(null);
    const problem = !chosen ? "Choose an action." : reason.trim().length < REASON_MIN ? "Give a reason. A few words is enough." : null;
    setError(problem);
    if (problem || !chosen) return;
    if (NEEDS_CONFIRMATION.includes(chosen)) setConfirming(true);
    else void apply(chosen);
  }

  async function apply(selected: ModerationAction) {
    setPending(true);
    try {
      const { result } = await consoleApi<{ result: ModerationActionResult }>(`/api/admin/users/${userId}/actions`, {
        body: { action: selected, reason },
      });
      setDone(result);
      setAction("");
      setReason("");
      router.refresh();
    } catch (caught) {
      setError(errorMessage(caught));
      // The account changed under us (another staff member acted): show its current state.
      if (caught instanceof ApiError && caught.status === 409) router.refresh();
    } finally {
      setConfirming(false);
      setPending(false);
    }
  }

  return (
    <form method="post" onSubmit={submit} noValidate className="flex flex-col gap-4">
      {done ? <Notice tone="success">{resultSummary(done)}</Notice> : null}
      <Field label="Action" hint={chosen ? ACTION_TEXT[chosen].explain : undefined}>
        {({ id, describedBy }) => (
          <Select
            id={id}
            name="action"
            value={chosen ?? ""}
            disabled={confirming}
            onChange={(event) => setAction(event.target.value as ModerationAction | "")}
            aria-describedby={describedBy}
          >
            <option value="">Choose an action</option>
            {available.map((value) => (
              <option key={value} value={value}>
                {ACTION_TEXT[value].verb}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <Field label="Reason" hint="Required. Kept in the moderation record; the email to the requester never includes it.">
        {({ id, describedBy }) => (
          <TextArea
            id={id}
            name="reason"
            required
            maxLength={REASON_MAX}
            value={reason}
            disabled={confirming}
            onChange={(event) => setReason(event.target.value)}
            aria-describedby={describedBy}
          />
        )}
      </Field>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {confirming && chosen ? (
        <Notice tone="warning" title={chosen === "ban" ? "Ban this account?" : "Suspend this account now?"}>
          <p>{ACTION_TEXT[chosen].explain}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button variant="danger" loading={pending} onClick={() => void apply(chosen)}>
              {chosen === "ban" ? "Yes, ban" : "Yes, suspend"}
            </Button>
            <Button variant="secondary" disabled={pending} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        </Notice>
      ) : (
        <Button type="submit" loading={pending} className="self-start">
          {chosen ? ACTION_TEXT[chosen].verb : "Apply"}
        </Button>
      )}
    </form>
  );
}

function resultSummary(result: ModerationActionResult): string {
  const parts = [ACTION_TEXT[result.action].done];
  if (result.linksWithdrawn > 0) parts.push(`${countOf(result.linksWithdrawn, "live link")} closed.`);
  if (result.sessionsRevoked > 0) parts.push(`Signed out of ${countOf(result.sessionsRevoked, "session")}.`);
  parts.push(noticeText(result));
  return parts.join(" ");
}

function noticeText(result: ModerationActionResult): string {
  switch (result.notice) {
    case "sent":
      return "The notice email was sent.";
    case "scheduled":
      return result.noticeAt ? `The warning email goes out ${formatDateTime(result.noticeAt)}.` : "The warning email is scheduled.";
    case "failed":
      return "The notice email couldn't be sent; the action still stands.";
  }
}
