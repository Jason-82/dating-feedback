"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useSyncExternalStore } from "react";
import { Button, Notice } from "@/components/ui";
import { api } from "@/lib/api-client";
import { errorMessage } from "./format";
import { consoleReturnPath } from "./return-path";

/**
 * Finishes sign-in from the emailed link. The token is in the URL fragment (#t=...), which never
 * reaches a server, and it is sent only when the staff member taps "Sign in", so an email scanner
 * that opens the link can't use it up.
 */

function subscribeToHash(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

/** null on the server and during hydration: the fragment exists only in the browser. */
function useLocationHash(): string | null {
  return useSyncExternalStore(
    subscribeToHash,
    () => window.location.hash,
    () => null,
  );
}

function tokenFrom(hash: string): string | null {
  return new URLSearchParams(hash.replace(/^#/, "")).get("t") || null;
}

/** Only ever a console path, whatever the response or the link says: the page the link asked for, else the server's. */
function consolePath(next: unknown): string {
  const requested = consoleReturnPath(new URLSearchParams(window.location.search).get("next"));
  return requested ?? consoleReturnPath(next) ?? "/staff";
}

export function VerifySignIn() {
  const router = useRouter();
  const hash = useLocationHash();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (hash === null) {
    return <p className="text-muted">Checking your sign-in link…</p>;
  }

  const token = tokenFrom(hash);
  if (!token) {
    return (
      <Notice tone="warning" title="This sign-in link is incomplete">
        Open the newest link from your email, or{" "}
        <Link href="/staff/login" className="underline">
          ask for a new one
        </Link>
        .
      </Notice>
    );
  }

  async function signIn() {
    setPending(true);
    setError(null);
    try {
      const result = await api<{ ok: true; next: string }>("/api/auth/staff/verify", { body: { token } });
      // replace, so the link with its token leaves the browser history.
      router.replace(consolePath(result.next));
    } catch (caught) {
      setError(errorMessage(caught));
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <p>Tap the button to finish signing in to the moderation console.</p>
      {error ? (
        <Notice tone="error" title="Couldn't sign you in">
          {error}{" "}
          <Link href="/staff/login" className="underline">
            Get a new link
          </Link>
        </Notice>
      ) : null}
      <Button size="lg" full loading={pending} onClick={signIn}>
        Sign in
      </Button>
    </div>
  );
}
