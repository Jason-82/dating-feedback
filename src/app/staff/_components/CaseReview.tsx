"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLayoutEffect, useState, type FormEvent } from "react";
import { Button, Card, Field, Notice, Select, TextArea } from "@/components/ui";
import type { ChatMessage } from "@/lib/contracts";
import type { ResolvedSafetyReport, SafetyReportView } from "@/server/moderation";
import { consoleApi } from "./console-api";
import { errorMessage, formatDateTime } from "./format";
import { describeResolution, RESOLUTION_TEXT, type Resolution } from "./labels";

/** StaffReasonBody's limits, checked here too so the form can say what's wrong before sending. */
const REASON_MIN = 3;
const REASON_MAX = 500;
/** ResolveSafetyBody's note limit. */
const NOTE_MAX = 1000;

/**
 * Reading and closing one safety case. The details and chat copy are fetched only after staff give
 * a reason (the server logs the read first) and live only in this component's state: never in the
 * page HTML, never in storage.
 */
export function CaseReview({ caseId, isOpen }: { caseId: string; isOpen: boolean }) {
  const router = useRouter();
  const [view, setView] = useState<SafetyReportView | null>(null);
  const [closed, setClosed] = useState<ResolvedSafetyReport | null>(null);

  // Drop decrypted content as soon as this view is hidden or left, so it can't reappear later
  // from a preserved page.
  useLayoutEffect(() => () => setView(null), []);

  function onClosed(result: ResolvedSafetyReport) {
    setView(null);
    setClosed(result);
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-6">
      {closed ? (
        <Notice tone="success" title="Case closed">
          Its details and chat copy were deleted. Outcome: {describeResolution(closed.resolution).label}.
        </Notice>
      ) : null}

      <Card className="flex flex-col gap-4">
        <h2 className="text-lg font-semibold">Case details</h2>
        {view ? (
          // An open case's summary above already links to the account; a closed one has only this view.
          <CaseContent view={view} showAccountLink={!isOpen} onHide={() => setView(null)} />
        ) : (
          <ViewDetailsForm caseId={caseId} onViewed={setView} />
        )}
      </Card>

      {isOpen && !closed ? (
        <Card className="flex flex-col gap-4">
          <h2 className="text-lg font-semibold">Close the case</h2>
          <CloseCaseForm caseId={caseId} onClosed={onClosed} />
        </Card>
      ) : null}
    </div>
  );
}

function ViewDetailsForm({ caseId, onViewed }: { caseId: string; onViewed: (view: SafetyReportView) => void }) {
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (reason.trim().length < REASON_MIN) {
      setError("Say why you're opening this case. A few words is enough.");
      return;
    }
    setPending(true);
    setError(null);
    try {
      const { report } = await consoleApi<{ report: SafetyReportView }>(`/api/admin/safety/${caseId}/view`, { body: { reason } });
      setReason("");
      onViewed(report);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setPending(false);
    }
  }

  return (
    <form method="post" onSubmit={submit} noValidate className="flex flex-col gap-3">
      <Field label="Why are you opening this case?" hint="Required. Every read is logged with your reason." error={error}>
        {({ id, describedBy, invalid }) => (
          <TextArea
            id={id}
            name="reason"
            required
            maxLength={REASON_MAX}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
          />
        )}
      </Field>
      <Button type="submit" loading={pending} className="self-start">
        View details
      </Button>
    </form>
  );
}

function CaseContent({ view, showAccountLink, onHide }: { view: SafetyReportView; showAccountLink: boolean; onHide: () => void }) {
  return (
    <div className="flex flex-col gap-4">
      {showAccountLink && view.userId ? (
        <Link
          href={`/staff/users/${view.userId}`}
          prefetch={false}
          className="inline-flex min-h-11 items-center self-start text-sm font-medium text-accent underline-offset-4 hover:underline"
        >
          Open the requester&apos;s account
        </Link>
      ) : null}
      {view.contentDeleted ? (
        <Notice title="Content deleted">
          This case&apos;s details and chat copy were deleted
          {view.contentDeletedAt ? ` on ${formatDateTime(view.contentDeletedAt)}` : ""}.
        </Notice>
      ) : (
        <>
          <section className="flex flex-col gap-2">
            <h3 className="font-medium">What the responder wrote</h3>
            {view.details ? (
              <p className="whitespace-pre-wrap break-words rounded-xl bg-surface-2 px-3 py-2">{view.details}</p>
            ) : (
              <p className="text-muted">No written details.</p>
            )}
          </section>
          <section className="flex flex-col gap-2">
            <h3 className="font-medium">Chat copy</h3>
            {view.transcript ? <Transcript messages={view.transcript} /> : <p className="text-muted">No chat copy for this case.</p>}
          </section>
        </>
      )}
      {view.status === "closed" && view.resolution ? <ClosedNote resolution={view.resolution} resolvedAt={view.resolvedAt} /> : null}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted">This read was logged with your reason.</p>
        <Button variant="secondary" onClick={onHide}>
          Hide details
        </Button>
      </div>
    </div>
  );
}

function Transcript({ messages }: { messages: ChatMessage[] }) {
  return (
    <ol className="flex flex-col gap-2">
      {messages.map((message, index) => (
        <li
          // A frozen copy: its order never changes.
          key={index}
          className={message.role === "responder" ? "rounded-xl bg-surface-2 px-3 py-2" : "rounded-xl border border-line px-3 py-2"}
        >
          <p className="text-xs font-medium text-muted">{message.role === "responder" ? "Responder" : "Interviewer"}</p>
          <p className="whitespace-pre-wrap break-words">{message.text}</p>
        </li>
      ))}
    </ol>
  );
}

function ClosedNote({ resolution, resolvedAt }: { resolution: string; resolvedAt: string | null }) {
  const { label, note } = describeResolution(resolution);
  return (
    <div className="rounded-xl border border-line px-3 py-2 text-sm">
      <p>
        Closed{resolvedAt ? ` ${formatDateTime(resolvedAt)}` : ""}: {label}
      </p>
      {note ? <p className="mt-1 whitespace-pre-wrap break-words text-muted">Note: {note}</p> : null}
    </div>
  );
}

function CloseCaseForm({ caseId, onClosed }: { caseId: string; onClosed: (result: ResolvedSafetyReport) => void }) {
  const [resolution, setResolution] = useState<Resolution>("no_action");
  const [note, setNote] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function askToConfirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setConfirming(true);
  }

  async function close() {
    setPending(true);
    setError(null);
    try {
      const body = note.trim() ? { resolution, note } : { resolution };
      const { report } = await consoleApi<{ report: ResolvedSafetyReport }>(`/api/admin/safety/${caseId}/close`, { body });
      onClosed(report);
    } catch (caught) {
      setError(errorMessage(caught));
      setConfirming(false);
      setPending(false);
    }
  }

  return (
    <form method="post" onSubmit={askToConfirm} noValidate className="flex flex-col gap-4">
      <p className="text-sm text-muted">
        Closing deletes the case&apos;s details and chat copy. It doesn&apos;t change the account: warn, suspend or ban from the
        account page.
      </p>
      <Field label="Outcome">
        {({ id }) => (
          <Select id={id} name="resolution" value={resolution} onChange={(event) => setResolution(event.target.value as Resolution)}>
            {(Object.keys(RESOLUTION_TEXT) as Resolution[]).map((value) => (
              <option key={value} value={value}>
                {RESOLUTION_TEXT[value]}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <Field label="Note (optional)" hint="Kept with the case after its content is deleted, so don't copy in what the responder wrote.">
        {({ id, describedBy }) => (
          <TextArea id={id} name="note" maxLength={NOTE_MAX} value={note} onChange={(event) => setNote(event.target.value)} aria-describedby={describedBy} />
        )}
      </Field>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {confirming ? (
        <Notice tone="warning" title="Close this case?">
          <p>Its details and chat copy are deleted for good. This can&apos;t be undone.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button variant="danger" loading={pending} onClick={close}>
              Close and delete content
            </Button>
            <Button variant="secondary" disabled={pending} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        </Notice>
      ) : (
        <Button type="submit" variant="secondary" className="self-start">
          Close case
        </Button>
      )}
    </form>
  );
}
