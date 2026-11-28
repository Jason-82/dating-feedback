"use client";

import { useState } from "react";
import { Button, Card, Notice } from "@/components/ui";
import { api, ApiError } from "@/lib/api-client";
import { forgetAllLinks } from "../../dates/_lib/link-storage";

/**
 * Sign out, and delete the account. Both forget the feedback links this browser kept for "Copy
 * link again", then load a fresh page so nothing from the signed-in pages stays in memory.
 */

export function SignOut() {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  async function signOut() {
    setPending(true);
    setFailed(false);
    try {
      await api<void>("/api/auth/logout", { method: "POST" });
      forgetAllLinks();
      window.location.replace("/login");
    } catch {
      setPending(false);
      setFailed(true);
    }
  }

  return (
    <Card className="flex flex-col gap-3">
      <h2 className="text-lg font-semibold">Sign out</h2>
      <p className="text-sm text-muted">This also clears the feedback links this browser kept for copying again.</p>
      <div className="flex flex-col items-start">
        <div aria-live="polite" className="self-stretch">
          {failed ? (
            <Notice tone="error" className="mb-3">
              Couldn&apos;t sign out. Try again.
            </Notice>
          ) : null}
        </div>
        <Button variant="secondary" loading={pending} onClick={() => void signOut()}>
          Sign out
        </Button>
      </div>
    </Card>
  );
}

export function DeleteAccount() {
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function deleteAccount() {
    if (!confirmed) return;
    setPending(true);
    setError(null);
    try {
      await api<unknown>("/api/account", { method: "DELETE", body: { confirm: true } });
      forgetAllLinks();
      window.location.replace("/");
    } catch (caught) {
      setPending(false);
      setError(caught instanceof ApiError ? caught.message : "Something went wrong. Please try again.");
    }
  }

  return (
    <Card className="flex flex-col gap-3 border-negative">
      <h2 className="text-lg font-semibold">Delete my account</h2>
      <p>
        This deletes your account and everything in it: your dates, your feedback links and your reports. It can&apos;t
        be undone. If you want a copy, download your data first.
      </p>
      <label className="flex min-h-11 cursor-pointer items-start gap-3 py-1">
        <input
          type="checkbox"
          checked={confirmed}
          onChange={(event) => setConfirmed(event.target.checked)}
          className="mt-1 size-4 shrink-0 accent-negative"
        />
        <span>I understand my account and everything in it will be deleted for good.</span>
      </label>
      <div className="flex flex-col items-start">
        <div aria-live="polite" className="self-stretch">
          {error ? (
            <Notice tone="error" className="mb-3">
              {error}
            </Notice>
          ) : null}
        </div>
        <Button variant="danger" disabled={!confirmed} loading={pending} onClick={() => void deleteAccount()}>
          Delete my account
        </Button>
      </div>
    </Card>
  );
}
