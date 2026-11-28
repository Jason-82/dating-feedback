"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Button, Card, Notice } from "@/components/ui";
import { api, ApiError } from "@/lib/api-client";
import { forgetLink } from "../../_lib/link-storage";

/**
 * Deleting a date, with a confirm step (spec: Edge cases > Requester deletes a date): the label and
 * outcome go and the link closes, but answers already sent stay anonymous and pooled, so reports
 * don't change and no link slot frees up.
 */
export function DeleteDate({ dateId, hasLink }: { dateId: string; hasLink: boolean }) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (confirming) headingRef.current?.focus();
  }, [confirming]);

  async function remove() {
    setPending(true);
    setError(null);
    try {
      await api<void>(`/api/dates/${dateId}`, { method: "DELETE" });
      forgetLink(dateId);
      router.replace("/dashboard");
    } catch (caught) {
      setPending(false);
      if (caught instanceof ApiError && caught.code === "not_found") {
        router.replace("/dashboard");
        return;
      }
      setError(caught instanceof ApiError ? caught.message : "Something went wrong. Please try again.");
    }
  }

  if (!confirming) {
    return (
      <div>
        <Button variant="ghost" className="text-negative" onClick={() => setConfirming(true)}>
          Delete this date
        </Button>
      </div>
    );
  }

  return (
    <Card className="flex flex-col gap-3 border-negative">
      <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold outline-none">
        Delete this date?
      </h2>
      <p>
        {hasLink
          ? "Its label and how it went are deleted, and its feedback link closes. "
          : "Its label and how it went are deleted. "}
        Answers already sent stay anonymous and pooled, so your reports don&apos;t change.
        {hasLink ? " Deleting it doesn't free up a feedback link." : null}
      </p>
      <div>
        <div aria-live="polite">
          {error ? (
            <Notice tone="error" className="mb-3">
              {error}
            </Notice>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="danger" loading={pending} onClick={() => void remove()}>
            Delete date
          </Button>
          <Button variant="secondary" disabled={pending} onClick={() => setConfirming(false)}>
            Keep it
          </Button>
        </div>
      </div>
    </Card>
  );
}
